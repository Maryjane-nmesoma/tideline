import { CCTP_DOMAINS, STELLAR_CCTP_DOMAIN } from "@/lib/config";
import { base58Encode } from "@/lib/solana";
import { eventName, type RpcEvent } from "@/lib/soroban-events";

/* Decoding the Stellar CCTP MessageTransmitter's events.

   The contract emits one event per CCTP message in each direction:
   - message_sent: a burn on Stellar. The value is { message: bytes }, the full CCTP V2 message. Its nonce is still
     zero, because Circle assigns V2 nonces when it attests.
   - message_received: a mint on Stellar. The topics are [name, caller, nonce, finality_threshold_executed] and the
     value is { message_body, sender, source_domain }.

   Both carry the CCTP burn message body, so amount, sender and fees can be read without asking Circle. */

export type CctpEventKind = "sent" | "received";

export type CctpEvent = {
  kind: CctpEventKind;
  /** RPC event id, "<TOID>-<index>" */
  id: string;
  ledger: number;
  /** Unix seconds the Stellar ledger closed */
  ts: number;
  /** Stellar transaction hash: the burn for sent, the mint for received */
  txHash: string;
  srcDomain: number;
  dstDomain: number;
  /** 0x bytes32. Zero on sent events, the attested nonce on received events. */
  nonce: string;
  /** USDC base units (6 decimals) as a decimal string */
  amount: string | null;
  /** 0x bytes32 of the account that burned */
  messageSender: string | null;
  /** 0x bytes32 of the mint recipient on the destination */
  mintRecipient: string | null;
  maxFee: string | null;
  feeExecuted: string | null;
  finalityExecuted: number | null;
  hookData: string | null;
  /** The full message body in hex, needed to match a mint to its burn */
  messageBody: string | null;
};

/* ---------- Minimal ScVal reader ---------- */

const SCV_U32 = 3;
const SCV_BYTES = 13;
const SCV_STRING = 14;
const SCV_SYMBOL = 15;
const SCV_VEC = 16;
const SCV_MAP = 17;

type ScValue = number | string | Uint8Array | ScValue[] | Map<string, ScValue>;

class Reader {
  private pos = 0;
  constructor(private readonly b: Buffer) {}
  u32() {
    const v = this.b.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  opaque() {
    const len = this.u32();
    const out = this.b.subarray(this.pos, this.pos + len);
    if (out.length !== len) throw new Error("truncated XDR");
    this.pos += len + ((4 - (len % 4)) % 4);
    return out;
  }
}

/** Reads the ScVal kinds these events use. Anything else throws, so a contract change is noticed, not misread. */
function readScVal(r: Reader): ScValue {
  const type = r.u32();
  switch (type) {
    case SCV_U32:
      return r.u32();
    case SCV_BYTES:
      return new Uint8Array(r.opaque());
    case SCV_STRING:
    case SCV_SYMBOL:
      return r.opaque().toString("utf8");
    case SCV_VEC: {
      if (r.u32() === 0) return [];
      const n = r.u32();
      return Array.from({ length: n }, () => readScVal(r));
    }
    case SCV_MAP: {
      const m = new Map<string, ScValue>();
      if (r.u32() === 0) return m;
      const n = r.u32();
      for (let i = 0; i < n; i++) {
        const k = readScVal(r);
        m.set(String(k), readScVal(r));
      }
      return m;
    }
    default:
      throw new Error(`unsupported ScVal type ${type}`);
  }
}

export function decodeScVal(base64: string): ScValue {
  return readScVal(new Reader(Buffer.from(base64, "base64")));
}

/* ---------- CCTP V2 message layout ---------- */

const hex = (b: Uint8Array) => "0x" + Buffer.from(b).toString("hex");
const uint = (b: Uint8Array) => (b.length ? BigInt(hex(b)).toString() : "0");

/** Fields of a CCTP V2 burn message body. Offsets from Circle's BurnMessageV2. */
export function decodeBurnBody(body: Uint8Array) {
  if (body.length < 228) return null;
  return {
    burnToken: hex(body.subarray(4, 36)),
    mintRecipient: hex(body.subarray(36, 68)),
    amount: uint(body.subarray(68, 100)),
    messageSender: hex(body.subarray(100, 132)),
    maxFee: uint(body.subarray(132, 164)),
    feeExecuted: uint(body.subarray(164, 196)),
    hookData: body.length > 228 ? hex(body.subarray(228)) : null,
  };
}

/** Header of a CCTP V2 message. Offsets from Circle's MessageV2. */
export function decodeMessageHeader(msg: Uint8Array) {
  if (msg.length < 148) return null;
  const b = Buffer.from(msg);
  return {
    version: b.readUInt32BE(0),
    srcDomain: b.readUInt32BE(4),
    dstDomain: b.readUInt32BE(8),
    nonce: hex(msg.subarray(12, 44)),
    finalityExecuted: b.readUInt32BE(144),
    body: msg.subarray(148),
  };
}

/* ---------- Events ---------- */

export function decodeCctpEvent(ev: RpcEvent): CctpEvent | null {
  const name = eventName(ev);
  if (name !== "message_sent" && name !== "message_received") return null;
  let value: ScValue;
  try {
    value = decodeScVal(ev.value);
  } catch {
    return null;
  }
  if (!(value instanceof Map)) return null;
  const base = {
    id: ev.id,
    ledger: ev.ledger,
    ts: Math.floor(Date.parse(ev.ledgerClosedAt) / 1000),
    txHash: ev.txHash,
  };

  if (name === "message_sent") {
    const message = value.get("message");
    if (!(message instanceof Uint8Array)) return null;
    const head = decodeMessageHeader(message);
    if (!head || head.srcDomain !== STELLAR_CCTP_DOMAIN) return null;
    const body = decodeBurnBody(head.body);
    return {
      ...base,
      kind: "sent",
      srcDomain: head.srcDomain,
      dstDomain: head.dstDomain,
      nonce: head.nonce,
      amount: body?.amount ?? null,
      messageSender: body?.messageSender ?? null,
      mintRecipient: body?.mintRecipient ?? null,
      maxFee: body?.maxFee ?? null,
      feeExecuted: body?.feeExecuted ?? null,
      finalityExecuted: null,
      hookData: body?.hookData ?? null,
      messageBody: hex(head.body),
    };
  }

  const bodyBytes = value.get("message_body");
  const src = value.get("source_domain");
  if (!(bodyBytes instanceof Uint8Array) || typeof src !== "number") return null;
  let nonce: string | null = null;
  let finality: number | null = null;
  try {
    const n = ev.topic[2] ? decodeScVal(ev.topic[2]) : null;
    if (n instanceof Uint8Array) nonce = hex(n);
    const f = ev.topic[3] ? decodeScVal(ev.topic[3]) : null;
    if (typeof f === "number") finality = f;
  } catch {
    // Topics are optional detail; the value alone identifies the transfer.
  }
  if (!nonce) return null;
  const body = decodeBurnBody(bodyBytes);
  return {
    ...base,
    kind: "received",
    srcDomain: src,
    dstDomain: STELLAR_CCTP_DOMAIN,
    nonce,
    amount: body?.amount ?? null,
    messageSender: body?.messageSender ?? null,
    mintRecipient: body?.mintRecipient ?? null,
    maxFee: body?.maxFee ?? null,
    feeExecuted: body?.feeExecuted ?? null,
    finalityExecuted: finality,
    hookData: body?.hookData ?? null,
    messageBody: hex(bodyBytes),
  };
}

/**
 * A bytes32 address as its own chain writes it: 0x + 20 bytes on EVM chains, base58 on Solana, the raw bytes32
 * elsewhere (a Stellar bytes32 does not say whether it is an account or a contract).
 */
export function domainAddress(domain: number, bytes32: string | null): string | null {
  if (!bytes32 || !/^0x[0-9a-f]{64}$/i.test(bytes32)) return null;
  const kind = CCTP_DOMAINS.find((d) => d.domain === domain)?.kind;
  if (kind === "evm") return "0x" + bytes32.slice(-40).toLowerCase();
  if (kind === "solana") return base58Encode(Buffer.from(bytes32.slice(2), "hex"));
  return bytes32.toLowerCase();
}

/**
 * The Stellar CctpForwarder takes the final recipient in hook data: a 32 byte length, then the address as text.
 * Returns that G... or C... address when the hook data has this shape.
 */
export function forwarderRecipient(hookData: string | null): string | null {
  if (!hookData || hookData.length < 2 + 64) return null;
  const b = Buffer.from(hookData.slice(2), "hex");
  const len = Number(BigInt("0x" + b.subarray(0, 32).toString("hex")));
  if (len !== 56 || b.length < 32 + len) return null;
  const addr = b.subarray(32, 32 + len).toString("ascii");
  return /^[GC][A-Z2-7]{55}$/.test(addr) ? addr : null;
}
