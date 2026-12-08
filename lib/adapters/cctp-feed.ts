import { STELLAR_CCTP_DOMAIN } from "@/lib/config";
import { cctpId, fetchCctpById, normalizeIrisMessage, normalizeStellarMint } from "@/lib/adapters/circle";
import { domainAddress, type CctpEvent } from "@/lib/cctp-events";
import { scanCctp, type CctpScan } from "@/lib/cctp-scan";
import { hexToStrkey } from "@/lib/stellar";
import type { Transfer } from "@/lib/types";
import type { IrisMessage } from "@/lib/upstream";

/* The browsable CCTP feed.

   The list itself comes from the Stellar MessageTransmitter scan (lib/cctp-scan.ts), so it is complete and costs no
   Circle calls. Each row is then built with the same normalizer the detail page uses:
   - A mint into Stellar is proven by its own event, so the row is built from the event alone.
   - A burn out of Stellar needs Circle's attestation and a mint check on the destination, so only the rows on the
     requested page are looked up, a few at a time, and the results are cached. */

export const FEED_MAX_HOURS = 24 * 7;
/** Each burn costs about one Iris call; Circle blocks clients above 35 requests a second. */
const RESOLVE_CONCURRENCY = 6;
/** A finished transfer does not change; an open one is looked up again after this. */
const OPEN_ROW_TTL_MS = 30_000;
const DONE_ROW_TTL_MS = 30 * 60_000;
const ROW_CACHE_MAX = 3000;

export type FeedDirection = "all" | "inbound" | "outbound";

export type CctpFeedQuery = {
  hours: number;
  direction: FeedDirection;
  /** CCTP domain of the other chain, or null for all */
  chain: number | null;
  /** Rows per page, at most 50. 0 returns only the window summary. */
  limit: number;
  /** The last event id of the previous page */
  nextToken?: string;
};

export type CctpFeedPage = {
  transfers: Transfer[];
  nextToken: string | null;
  /** Rows on this page that Circle could not be asked about. They are left out, not guessed. */
  unresolved: number;
  window: {
    fromTs: number;
    toTs: number;
    /** False when the scan ran out of time, so the newest ledgers may be missing */
    complete: boolean;
    total: number;
    inbound: number;
    outbound: number;
    /** Transfers per counterpart chain in the window, for the chain filter */
    chains: { domain: number; count: number }[];
  };
};

const counterpart = (e: CctpEvent) => (e.kind === "sent" ? e.dstDomain : e.srcDomain);

/** The Iris message a mint event describes, so it can go through the shared normalizer. */
function messageFromMint(e: CctpEvent): IrisMessage {
  // The mint recipient on Stellar is a contract. The normalizer prefers the forwarder's final recipient when present.
  const recipient = e.mintRecipient ? hexToStrkey(e.mintRecipient, "contract") : null;
  return {
    status: "complete",
    cctpVersion: 2,
    eventNonce: e.nonce,
    decodedMessage: {
      sourceDomain: e.srcDomain,
      destinationDomain: STELLAR_CCTP_DOMAIN,
      nonce: e.nonce,
      finalityThresholdExecuted: e.finalityExecuted ?? undefined,
      messageBody: e.messageBody ?? undefined,
      decodedMessageBody: {
        amount: e.amount ?? undefined,
        messageSender: domainAddress(e.srcDomain, e.messageSender) ?? undefined,
        mintRecipient: recipient ?? undefined,
        maxFee: e.maxFee ?? undefined,
        feeExecuted: e.feeExecuted ?? undefined,
        hookData: e.hookData ?? undefined,
      },
    },
  };
}

export function mintRow(e: CctpEvent): Transfer {
  return normalizeStellarMint(messageFromMint(e), e.srcDomain, {
    state: "minted",
    txHash: e.txHash,
    timestamp: e.ts,
    note: "A message_received event on the Stellar MessageTransmitter carries this message.",
  });
}

/** A burn Circle has not indexed yet: shown from the event as waiting for attestation. */
export function unindexedBurnRow(e: CctpEvent, index: number): Transfer {
  const msg: IrisMessage = {
    status: "pending_confirmations",
    cctpVersion: 2,
    decodedMessage: {
      sourceDomain: STELLAR_CCTP_DOMAIN,
      destinationDomain: e.dstDomain,
      messageBody: e.messageBody ?? undefined,
      decodedMessageBody: {
        amount: e.amount ?? undefined,
        mintRecipient: domainAddress(e.dstDomain, e.mintRecipient) ?? undefined,
        maxFee: e.maxFee ?? undefined,
        hookData: e.hookData ?? undefined,
      },
    },
  };
  return normalizeIrisMessage(msg, STELLAR_CCTP_DOMAIN, e.txHash, index, {
    facts: { rows: [], timestamp: e.ts },
    mint: null,
  });
}

type Deps = {
  scan: (hours: number) => Promise<CctpScan>;
  lookup: (id: string) => Promise<Transfer | null>;
  now: () => number;
};

export function createCctpFeed(deps: Deps = { scan: scanCctp, lookup: fetchCctpById, now: Date.now }) {
  const rows = new Map<string, { t: Transfer; until: number }>();

  async function burnRow(e: CctpEvent, index: number): Promise<Transfer> {
    const id = cctpId(STELLAR_CCTP_DOMAIN, e.txHash, index);
    const hit = rows.get(id);
    if (hit && hit.until > deps.now()) return hit.t;
    const t = (await deps.lookup(id)) ?? unindexedBurnRow(e, index);
    const done = t.status === "completed" || t.status === "failed";
    if (rows.size >= ROW_CACHE_MAX) rows.delete(rows.keys().next().value!);
    rows.set(id, { t, until: deps.now() + (done ? DONE_ROW_TTL_MS : OPEN_ROW_TTL_MS) });
    return t;
  }

  async function page(q: CctpFeedQuery): Promise<CctpFeedPage> {
    const hours = Math.min(FEED_MAX_HOURS, Math.max(1, q.hours));
    // limit 0 returns only the window summary, with no Circle calls.
    const limit = Math.min(50, Math.max(0, q.limit));
    const scan = await deps.scan(hours);

    const chains = new Map<number, number>();
    for (const e of scan.events) chains.set(counterpart(e), (chains.get(counterpart(e)) ?? 0) + 1);

    const matches = scan.events.filter(
      (e) =>
        (q.direction === "all" || (q.direction === "inbound") === (e.kind === "received")) &&
        (q.chain === null || counterpart(e) === q.chain) &&
        // Event ids sort in ledger order, so the token is a stable place to continue from even as new events arrive.
        (!q.nextToken || e.id < q.nextToken)
    );
    const slice = matches.slice(0, limit);

    // A transaction can burn more than once; Iris lists its messages in event order.
    const indexOf = (e: CctpEvent) =>
      scan.events.filter((x) => x.kind === "sent" && x.txHash === e.txHash && x.id < e.id).length;

    let unresolved = 0;
    const out: (Transfer | null)[] = new Array(slice.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < slice.length) {
        const i = next++;
        const e = slice[i];
        try {
          out[i] = e.kind === "received" ? mintRow(e) : await burnRow(e, indexOf(e));
        } catch {
          unresolved++;
        }
      }
    };
    await Promise.all(Array.from({ length: RESOLVE_CONCURRENCY }, worker));

    const inbound = scan.events.filter((e) => e.kind === "received").length;
    return {
      transfers: out.filter((t): t is Transfer => t !== null),
      nextToken: limit > 0 && matches.length > limit ? slice[slice.length - 1].id : null,
      unresolved,
      window: {
        fromTs: scan.fromTs,
        toTs: scan.toTs,
        complete: scan.complete,
        total: scan.events.length,
        inbound,
        outbound: scan.events.length - inbound,
        chains: [...chains.entries()]
          .map(([domain, count]) => ({ domain, count }))
          .sort((a, b) => b.count - a.count),
      },
    };
  }

  return { page };
}

const shared = createCctpFeed();

export const fetchCctpFeed = (q: CctpFeedQuery) => shared.page(q);
