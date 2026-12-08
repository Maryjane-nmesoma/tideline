import { ENDPOINTS } from "@/lib/config";
import { bytesToHex, hexToBytes, keccak256 } from "@/lib/keccak";
import { findProgramAddress } from "@/lib/solana";
import { connectRpc, eventName, scanEvents, valueCarries, type RpcEvent, type RpcWindow } from "@/lib/soroban-events";
import { findLedgerAtTime, type LedgerPoint } from "@/lib/stellar-time";

/* Verifying a CCTP mint. Circle's Iris API only says a burn was attested; it never says the mint happened,
   so we ask the destination chain directly. */

export type MintCheck = {
  state: "minted" | "pending" | "unknown";
  txHash?: string;
  /** Unix seconds */
  timestamp?: number;
  /** Human readable explanation of how this was decided */
  note: string;
};

const V2_TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64"; // same address on every EVM chain
const V1_TRANSMITTER: Record<number, string> = {
  0: "0x0a992d191DEeC32aFe36203Ad87D7d289a738F81",
  1: "0x8186359aF5F57FbB40c6b14A588d2A59C0C29880",
  2: "0x4D41f22c5a0e5c74090899E5a8Fb597a8842b3e8",
  3: "0xC30362313FBBA5cf9163F0bb16a0e01f01A896ca",
  6: "0xAD09780d193884d503182aD4588450C416D6F9D4",
  7: "0xF3be9355363857F3e001be68856A2f96b4C39Ba9",
};

export const EVM_RPC: Record<number, string> = {
  0: "https://ethereum-rpc.publicnode.com",
  1: "https://avalanche-c-chain-rpc.publicnode.com",
  2: "https://optimism-rpc.publicnode.com",
  3: "https://arbitrum-one-rpc.publicnode.com",
  6: "https://base-rpc.publicnode.com",
  7: "https://polygon-bor-rpc.publicnode.com",
  10: "https://mainnet.unichain.org",
  11: "https://rpc.linea.build",
  12: "https://rpc.codex.xyz",
  13: "https://rpc.soniclabs.com",
  14: "https://worldchain-mainnet.g.alchemy.com/public",
  15: "https://rpc.monad.xyz",
  17: "https://bsc-rpc.publicnode.com",
  19: "https://rpc.hyperliquid.xyz/evm",
  21: "https://rpc-gel.inkonchain.com",
  33: "https://rpc.plasma.to",
  37: "https://rpc.xlayer.tech",
};

const SOLANA_RPCS = ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"];
const SOLANA_MESSAGE_TRANSMITTER_V2 = "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC";
const STELLAR_MESSAGE_TRANSMITTER = "CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV";
const TIMEOUT = 8000;

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    return fn();
  }
}

async function rpc<T>(url: string, method: string, params: unknown[] | Record<string, unknown>): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(TIMEOUT),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${new URL(url).host} responded ${res.status}`);
  const json = (await res.json()) as { result?: T; error?: { message: string } };
  if (json.error) throw new Error(json.error.message);
  return json.result as T;
}

async function checkEvm(
  dstDomain: number,
  srcDomain: number,
  eventNonce: string,
  version: number
): Promise<MintCheck> {
  const url = EVM_RPC[dstDomain];
  if (!url) return { state: "unknown", note: "No public RPC is configured for this destination chain." };

  let to: string;
  let key: string;
  if (version === 2) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(eventNonce)) return { state: "unknown", note: "Unexpected nonce format." };
    to = V2_TRANSMITTER;
    key = eventNonce.slice(2);
  } else {
    const v1 = V1_TRANSMITTER[dstDomain];
    if (!v1 || !/^\d+$/.test(eventNonce)) {
      return { state: "unknown", note: "CCTP V1 mint checks are only supported on the original six chains." };
    }
    const buf = new Uint8Array(12);
    const view = new DataView(buf.buffer);
    view.setUint32(0, srcDomain);
    view.setBigUint64(4, BigInt(eventNonce));
    to = v1;
    key = bytesToHex(keccak256(buf));
  }

  const out = await rpc<string>(url, "eth_call", [{ to, data: `0xfeb61724${key}` }, "latest"]);
  if (out === "0x") return { state: "unknown", note: "The destination RPC returned no data." };
  const used = BigInt(out) === BigInt(1);
  return used
    ? { state: "minted", note: "The destination MessageTransmitter marks this nonce as used." }
    : { state: "pending", note: "The destination MessageTransmitter has not used this nonce yet." };
}

async function checkSolana(eventNonce: string, version: number): Promise<MintCheck> {
  if (version !== 2 || !/^0x[0-9a-fA-F]{64}$/.test(eventNonce)) {
    return { state: "unknown", note: "Only CCTP V2 mints can be checked on Solana." };
  }
  const pda = findProgramAddress(
    [new TextEncoder().encode("used_nonce"), hexToBytes(eventNonce)],
    SOLANA_MESSAGE_TRANSMITTER_V2
  );
  let lastError: unknown;
  for (const url of SOLANA_RPCS) {
    try {
      const acct = await rpc<{ value: { owner: string } | null }>(url, "getAccountInfo", [pda, { encoding: "base64" }]);
      if (!acct.value) return { state: "pending", note: "The used-nonce account does not exist on Solana yet." };
      const sigs = await rpc<{ signature: string; blockTime: number | null; err: unknown }[]>(
        url,
        "getSignaturesForAddress",
        [pda, { limit: 3 }]
      ).catch(() => []);
      const mint = sigs.filter((s) => !s.err).at(-1);
      return {
        state: "minted",
        txHash: mint?.signature,
        timestamp: mint?.blockTime ?? undefined,
        note: "The used-nonce account exists on Solana, so the message was received.",
      };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Solana RPC unavailable");
}

/** Total time one Stellar mint check may spend before it gives up and says so. */
const STELLAR_BUDGET_MS = 25_000;
/** RPC scans roughly 13 hours of ledgers per page, so this covers its whole 7 day window. */
const MAX_EVENT_PAGES = 16;

async function horizonJson<T>(path: string, revalidate: number): Promise<T> {
  const res = await fetch(`${ENDPOINTS.horizon}${path}`, {
    signal: AbortSignal.timeout(TIMEOUT),
    next: { revalidate },
  });
  if (!res.ok) throw new Error(`Horizon responded ${res.status}`);
  return (await res.json()) as T;
}

async function ledgerCloseTime(seq: number): Promise<number> {
  // A closed ledger never changes, so this can be cached for a long time.
  const l = await horizonJson<{ closed_at: string }>(`/ledgers/${seq}`, 86_400);
  return Math.floor(Date.parse(l.closed_at) / 1000);
}

const isoDate = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const days = (w: RpcWindow) => Math.max(1, Math.round((w.latestTs - w.oldestTs) / 86_400));

/**
 * Stellar does not expose nonces in its events, but the received message body is the same burn message
 * Circle returns, so match message_received events on that.
 *
 * Events come from public Stellar RPC, which keeps about 7 days. With the burn time known, find that ledger and
 * read forward from it: a mint can only come after its burn, so reaching the newest ledger without a match proves
 * the mint has not happened. A burn older than the RPC window can still be matched if its mint falls inside the
 * window, but a miss then proves nothing, so it is reported as unknown.
 */
async function checkStellar(messageBody: string | null, sourceTs?: number): Promise<MintCheck> {
  if (!messageBody || !/^0x[0-9a-fA-F]+$/.test(messageBody)) {
    return { state: "unknown", note: "No message body to match against Stellar events." };
  }
  const needle = messageBody.slice(2).toLowerCase();
  const deadline = Date.now() + STELLAR_BUDGET_MS;

  const rpc = await connectRpc();
  const w = rpc.window;
  const known = sourceTs !== undefined;
  const beforeWindow = known && sourceTs < w.oldestTs;

  let start = w.oldestLedger;
  if (known && !beforeWindow) {
    const latest: LedgerPoint = { seq: w.latestLedger, ts: w.latestTs };
    const ledger = await findLedgerAtTime(sourceTs, latest, (seq) => withRetry(() => ledgerCloseTime(seq))).catch(
      () => w.oldestLedger
    );
    start = Math.min(w.latestLedger, Math.max(w.oldestLedger, ledger));
  }

  const match = (ev: RpcEvent) => eventName(ev) === "message_received" && valueCarries(ev, needle);
  const res = await scanEvents(match, start, rpc.fetchPage([STELLAR_MESSAGE_TRANSMITTER]), {
    maxPages: MAX_EVENT_PAGES,
    deadline,
  });

  if (res.kind === "found") {
    return {
      state: "minted",
      txHash: res.event.txHash,
      timestamp: Math.floor(Date.parse(res.event.ledgerClosedAt) / 1000),
      note: "A message_received event on the Stellar MessageTransmitter carries this message.",
    };
  }
  if (res.kind === "stopped") {
    return {
      state: "unknown",
      note: `Searched Stellar events up to ledger ${res.reachedLedger} without finding the mint, so it could not be confirmed.`,
    };
  }
  if (known && !beforeWindow) {
    return { state: "pending", note: "No matching message_received event on Stellar since the burn." };
  }
  if (beforeWindow) {
    return {
      state: "unknown",
      note: `The burn is older than the ${days(w)} days of events public Stellar RPC keeps (from ${isoDate(w.oldestTs)}), and no mint was found inside that window, so it could not be confirmed.`,
    };
  }
  return {
    state: "unknown",
    note: `Not found in the last ${days(w)} days of Stellar events, so the mint could not be confirmed.`,
  };
}

export async function checkMint(args: {
  srcDomain: number;
  dstDomain: number;
  eventNonce: string;
  version: number;
  messageBody: string | null;
  sourceTs?: number;
}): Promise<MintCheck> {
  try {
    if (args.dstDomain === 5) return await checkSolana(args.eventNonce, args.version);
    if (args.dstDomain === 27) return await checkStellar(args.messageBody, args.sourceTs);
    if (EVM_RPC[args.dstDomain]) {
      return await checkEvm(args.dstDomain, args.srcDomain, args.eventNonce, args.version);
    }
    return { state: "unknown", note: "Mint checks are not available for this destination chain." };
  } catch (e) {
    return {
      state: "unknown",
      note: `The destination could not be queried (${e instanceof Error ? e.message : "error"}).`,
    };
  }
}

/* ---------- Source transaction facts ---------- */

export type SourceFacts = {
  timestamp?: number;
  sender?: string;
  rows: { label: string; value: string; mono?: boolean; copy?: boolean }[];
};

export async function fetchSourceFacts(srcDomain: number, txHash: string): Promise<SourceFacts> {
  return withRetry(() => fetchSourceFactsOnce(srcDomain, txHash)).catch(() => ({ rows: [] }));
}

async function fetchSourceFactsOnce(srcDomain: number, txHash: string): Promise<SourceFacts> {
  try {
    if (srcDomain === 27) {
      const res = await fetch(`${ENDPOINTS.horizon}/transactions/${txHash}`, {
        signal: AbortSignal.timeout(TIMEOUT),
        cache: "no-store",
      });
      if (res.status === 404) return { rows: [] };
      if (!res.ok) throw new Error(`Horizon responded ${res.status}`);
      const t = (await res.json()) as {
        created_at: string;
        ledger: number;
        source_account: string;
        fee_charged: string;
        operation_count: number;
        successful: boolean;
        memo?: string;
      };
      return {
        timestamp: Math.floor(Date.parse(t.created_at) / 1000),
        sender: t.source_account,
        rows: [
          { label: "Result", value: t.successful ? "Successful" : "Failed" },
          { label: "Ledger", value: String(t.ledger) },
          { label: "Fee paid", value: `${(Number(t.fee_charged) / 1e7).toFixed(7)} XLM` },
          { label: "Operations", value: String(t.operation_count) },
          ...(t.memo ? [{ label: "Memo", value: t.memo }] : []),
          { label: "Source account", value: t.source_account, mono: true, copy: true },
        ],
      };
    }
    const evm = EVM_RPC[srcDomain];
    if (evm) {
      const tx = await rpc<{ from: string; to: string; blockNumber: string } | null>(evm, "eth_getTransactionByHash", [txHash]);
      if (!tx) return { rows: [] };
      const block = await rpc<{ timestamp: string }>(evm, "eth_getBlockByNumber", [tx.blockNumber, false]);
      return {
        timestamp: Number(BigInt(block.timestamp)),
        sender: tx.from,
        rows: [
          { label: "Block", value: String(Number(BigInt(tx.blockNumber))) },
          { label: "From", value: tx.from, mono: true, copy: true },
          { label: "To", value: tx.to, mono: true, copy: true },
        ],
      };
    }
    if (srcDomain === 5) {
      for (const url of SOLANA_RPCS) {
        try {
          const tx = await rpc<{ blockTime: number | null; slot: number; meta: { fee: number } | null } | null>(
            url,
            "getTransaction",
            [txHash, { maxSupportedTransactionVersion: 0, encoding: "json" }]
          );
          if (!tx) return { rows: [] };
          return {
            timestamp: tx.blockTime ?? undefined,
            rows: [
              { label: "Slot", value: String(tx.slot) },
              ...(tx.meta ? [{ label: "Fee paid", value: `${(tx.meta.fee / 1e9).toFixed(9)} SOL` }] : []),
            ],
          };
        } catch {
          // try the next RPC
        }
      }
    }
  } catch (e) {
    throw e;
  }
  return { rows: [] };
}

