import { describe, expect, it } from "vitest";
import {
  cursorLedger,
  eventName,
  OLDEST_LEDGER_MARGIN,
  usableWindow,
  scanEvents,
  valueCarries,
  type EventsPage,
  type PageQuery,
  type RpcEvent,
} from "@/lib/soroban-events";
import fixture from "./fixtures/stellar-transmitter-events.json";

// Real events from the Stellar CCTP MessageTransmitter, recorded from mainnet RPC getEvents.
const received = fixture.message_received as RpcEvent;
const sent = fixture.message_sent as RpcEvent;

describe("eventName", () => {
  it("reads the symbol in the first topic", () => {
    expect(eventName(received)).toBe("message_received");
    expect(eventName(sent)).toBe("message_sent");
  });

  it("returns null for a missing or non-symbol topic", () => {
    expect(eventName({ ...received, topic: [] })).toBeNull();
    // SCV_U32 (discriminant 3), not a symbol
    expect(eventName({ ...received, topic: [Buffer.from("0000000300000007", "hex").toString("base64")] })).toBeNull();
  });
});

describe("valueCarries", () => {
  it("matches a slice of the message body inside the event value", () => {
    const hex = Buffer.from(received.value, "base64").toString("hex");
    expect(valueCarries(received, hex.slice(120, 280))).toBe(true);
    expect(valueCarries(received, "de".repeat(80))).toBe(false);
  });
});

describe("usableWindow", () => {
  it("starts past the oldest ledger getHealth reports, which getEvents already refuses", () => {
    const w = usableWindow({
      oldestLedger: 65_772_940,
      latestLedger: 65_893_899,
      oldestLedgerCloseTime: "1796144650",
      latestLedgerCloseTime: "1796754581",
    });
    expect(w.oldestLedger).toBe(65_772_940 + OLDEST_LEDGER_MARGIN);
    expect(w.latestLedger).toBe(65_893_899);
    expect(w.oldestTs).toBeGreaterThan(1796144650);
    expect(w.latestTs).toBe(1796754581);
  });

  it("never starts past the newest ledger", () => {
    const w = usableWindow({ oldestLedger: 100, latestLedger: 105 });
    expect(w.oldestLedger).toBe(105);
  });
});

describe("cursorLedger", () => {
  it("reads the ledger from an RPC cursor", () => {
    expect(cursorLedger(received.id)).toBe(received.ledger);
    // A page-boundary cursor as RPC returns it
    expect(cursorLedger("0282356733496524799-4294967295")).toBe(65741299);
  });

  it("rejects malformed cursors", () => {
    expect(cursorLedger("abc")).toBeNull();
  });
});

/** A fake RPC: events spread over ledgers, served `span` ledgers per page like the real node. */
function fakeRpc(events: RpcEvent[], latestLedger: number, span: number) {
  const queries: PageQuery[] = [];
  const fetchPage = async (q: PageQuery): Promise<EventsPage> => {
    queries.push(q);
    const from = "startLedger" in q ? q.startLedger : cursorLedger(q.cursor)! + 1;
    const to = Math.min(latestLedger, from + span - 1);
    const page = events.filter((e) => e.ledger >= from && e.ledger <= to);
    // Like RPC, the cursor marks the end of the scanned range.
    const cursor = `${(BigInt(to) << BigInt(32)).toString().padStart(19, "0")}-4294967295`;
    return { events: page, cursor, latestLedger };
  };
  return { fetchPage, queries };
}

const at = (ledger: number, value = received.value): RpcEvent => ({ ...received, ledger, id: `${ledger}`, value });
const opts = { maxPages: 10, deadline: Number.MAX_SAFE_INTEGER };

describe("scanEvents", () => {
  const needle = Buffer.from(received.value, "base64").toString("hex").slice(120, 280);
  const other = sent.value;

  it("finds a match on a later page and stops there", async () => {
    const rpc = fakeRpc([at(1005, other), at(1250, received.value), at(1400, other)], 2000, 100);
    const res = await scanEvents((e) => valueCarries(e, needle), 1000, rpc.fetchPage, opts);
    expect(res.kind).toBe("found");
    expect(res.kind === "found" && res.event.ledger).toBe(1250);
    expect(rpc.queries).toHaveLength(3);
    expect(rpc.queries[0]).toEqual({ startLedger: 1000 });
  });

  it("is exhausted only after reaching the newest ledger", async () => {
    const rpc = fakeRpc([at(1005, other)], 1350, 100);
    const res = await scanEvents((e) => valueCarries(e, needle), 1000, rpc.fetchPage, opts);
    expect(res).toEqual({ kind: "exhausted", reachedLedger: 1350 });
    expect(rpc.queries).toHaveLength(4);
  });

  it("reports stopped, not exhausted, when the page budget runs out", async () => {
    const rpc = fakeRpc([], 5000, 100);
    const res = await scanEvents(() => false, 1000, rpc.fetchPage, { ...opts, maxPages: 3 });
    expect(res).toEqual({ kind: "stopped", reachedLedger: 1299 });
  });

  it("reports stopped when the time budget runs out", async () => {
    let t = 0;
    const rpc = fakeRpc([], 5000, 100);
    const res = await scanEvents(() => false, 1000, rpc.fetchPage, {
      maxPages: 100,
      deadline: 2,
      now: () => t++,
    });
    expect(res.kind).toBe("stopped");
    expect(rpc.queries).toHaveLength(2);
  });

  it("stops instead of looping when the cursor does not advance", async () => {
    const stuck = async (): Promise<EventsPage> => ({ events: [], cursor: "0004294967296000-1", latestLedger: 9000 });
    const res = await scanEvents(() => false, 1000, stuck, opts);
    expect(res.kind).toBe("stopped");
  });
});
