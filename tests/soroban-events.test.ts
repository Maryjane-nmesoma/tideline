import { describe, expect, it } from "vitest";
import {
  collectEvents,
  cursorLedger,
  eventName,
  OLDEST_LEDGER_MARGIN,
  usableWindow,
  scanEvents,
  valueCarries,
  type EventsPage,
  type RpcEvent,
} from "@/lib/soroban-events";
import fixture from "./fixtures/stellar-transmitter-events.json";
import { fakeRpc } from "./helpers/fake-rpc";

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

describe("collectEvents", () => {
  it("reads every event up to the newest ledger, oldest first", async () => {
    const rpc = fakeRpc([at(1005), at(1150), at(1290)], 1300, 100);
    const res = await collectEvents(1000, rpc.fetchPage, opts);
    expect(res.kind).toBe("exhausted");
    expect(res.reachedLedger).toBe(1300);
    expect(res.events.map((e) => e.ledger)).toEqual([1005, 1150, 1290]);
  });

  it("keeps what it read and says where it stopped when the budget runs out", async () => {
    const rpc = fakeRpc([at(1005), at(1150), at(1290)], 5000, 100);
    const res = await collectEvents(1000, rpc.fetchPage, { ...opts, maxPages: 2 });
    expect(res).toMatchObject({ kind: "stopped", reachedLedger: 1199 });
    expect(res.events.map((e) => e.ledger)).toEqual([1005, 1150]);
  });

  it("keeps what it read when a later page fails, and throws when the first one does", async () => {
    const rpc = fakeRpc([at(1005), at(1150)], 5000, 100);
    let calls = 0;
    const flaky = async (q: Parameters<typeof rpc.fetchPage>[0]) => {
      if (++calls === 3) throw new Error("timeout");
      return rpc.fetchPage(q);
    };
    const res = await collectEvents(1000, flaky, opts);
    expect(res).toMatchObject({ kind: "stopped", reachedLedger: 1199 });
    expect(res.events.map((e) => e.ledger)).toEqual([1005, 1150]);

    const down = async (): Promise<EventsPage> => {
      throw new Error("down");
    };
    await expect(collectEvents(1000, down, opts)).rejects.toThrow("down");
  });
});
