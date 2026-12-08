import { describe, expect, it } from "vitest";
import { createCctpScanner } from "@/lib/cctp-scan";
import type { RpcEvent, RpcWindow } from "@/lib/soroban-events";
import fixture from "./fixtures/stellar-transmitter-events.json";
import { fakeRpc } from "./helpers/fake-rpc";

/* A fake chain: ledger L closes at T0 + (L - L0) * 5 seconds, and the clock decides the newest ledger. */
const L0 = 1000;
const T0 = 1_800_000_000;
const tsOf = (ledger: number) => T0 + (ledger - L0) * 5;

function eventAt(ledger: number, kind: "sent" | "received"): RpcEvent {
  const src = (kind === "sent" ? fixture.message_sent_base : fixture.message_received_polygon) as RpcEvent;
  return {
    ...src,
    ledger,
    id: `${(BigInt(ledger) << BigInt(32)).toString().padStart(19, "0")}-0000000001`,
    ledgerClosedAt: new Date(tsOf(ledger) * 1000).toISOString(),
  };
}

function world(events: RpcEvent[], opts: { oldest?: number; span?: number; failing?: number } = {}) {
  let latest = L0 + 200;
  let clock = tsOf(latest) * 1000;
  let pages = 0;
  let connects = 0;
  const connect = async (skip: number) => {
    connects++;
    const broken = skip < (opts.failing ?? 0);
    const window: RpcWindow = {
      oldestLedger: opts.oldest ?? L0,
      latestLedger: latest,
      oldestTs: tsOf(opts.oldest ?? L0),
      latestTs: tsOf(latest),
    };
    const rpc = fakeRpc(events, latest, opts.span ?? 50);
    return {
      window,
      fetchPage: () => async (q: Parameters<typeof rpc.fetchPage>[0]) => {
        pages++;
        if (broken) throw new Error("timeout");
        return rpc.fetchPage(q);
      },
    };
  };
  return {
    scanner: createCctpScanner({ connect, now: () => clock, providers: 3 }),
    advance(ledgers: number) {
      latest += ledgers;
      clock = tsOf(latest) * 1000;
    },
    stats: () => ({ pages, connects }),
  };
}

const minutes = (m: number) => m / 60;

describe("createCctpScanner", () => {
  it("returns the window's events newest first, both directions", async () => {
    const w = world([eventAt(1010, "sent"), eventAt(1150, "received"), eventAt(1190, "sent")]);
    // 10 minutes = 120 ledgers back from 1200, so 1010 is outside the window.
    const res = await w.scanner.scan(minutes(10));
    expect(res.events.map((e) => [e.ledger, e.kind])).toEqual([
      [1190, "sent"],
      [1150, "received"],
    ]);
    expect(res.complete).toBe(true);
    expect(res.latestLedger).toBe(1200);
  });

  it("serves a fresh scan from memory without asking RPC again", async () => {
    const w = world([eventAt(1150, "sent")]);
    await w.scanner.scan(minutes(10));
    const before = w.stats();
    await w.scanner.scan(minutes(10));
    expect(w.stats()).toEqual(before);
  });

  it("reads only the ledgers that closed since the last scan", async () => {
    const w = world([eventAt(1150, "sent"), eventAt(1230, "received")], { span: 1000 });
    const first = await w.scanner.scan(minutes(10));
    expect(first.events).toHaveLength(1);
    w.advance(40);
    const pagesBefore = w.stats().pages;
    const second = await w.scanner.scan(minutes(10));
    expect(second.events.map((e) => e.ledger)).toEqual([1230, 1150]);
    expect(w.stats().pages - pagesBefore).toBe(1);
  });

  it("reads further back when a wider window is asked for", async () => {
    // 5 minutes reaches back to ledger 1140; 20 minutes reaches the oldest kept ledger.
    const w = world([eventAt(1010, "sent"), eventAt(1100, "received")]);
    expect((await w.scanner.scan(minutes(5))).events).toHaveLength(0);
    const wide = await w.scanner.scan(minutes(20));
    expect(wide.events.map((e) => e.ledger)).toEqual([1100, 1010]);
  });

  it("never asks for ledgers RPC no longer keeps, and says where the window really starts", async () => {
    const w = world([eventAt(1150, "sent")], { oldest: 1100 });
    const res = await w.scanner.scan(24);
    expect(res.events).toHaveLength(1);
    expect(res.fromTs).toBe(tsOf(1100));
  });

  it("marks the scan incomplete when the page budget runs out", async () => {
    const w = world([], { span: 1 });
    const res = await w.scanner.scan(minutes(16));
    expect(res.complete).toBe(false);
    expect(res.reachedLedger).toBeLessThan(res.latestLedger);
  });

  it("moves on to the next RPC provider when one fails its first page", async () => {
    const w = world([eventAt(1150, "sent")], { failing: 2 });
    const res = await w.scanner.scan(minutes(10));
    expect(res.events).toHaveLength(1);
    expect(w.stats().connects).toBe(3);
  });

  it("fails when every provider fails", async () => {
    const w = world([eventAt(1150, "sent")], { failing: 3 });
    await expect(w.scanner.scan(minutes(10))).rejects.toThrow("timeout");
  });
});

