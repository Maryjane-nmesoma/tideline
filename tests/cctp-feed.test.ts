import { describe, expect, it } from "vitest";
import { createCctpFeed, mintRow } from "@/lib/adapters/cctp-feed";
import { parseCctpNonceId } from "@/lib/adapters/circle";
import { decodeCctpEvent, type CctpEvent } from "@/lib/cctp-events";
import type { CctpScan } from "@/lib/cctp-scan";
import type { RpcEvent } from "@/lib/soroban-events";
import type { Transfer } from "@/lib/types";
import fixture from "./fixtures/stellar-transmitter-events.json";

const mint = decodeCctpEvent(fixture.message_received_polygon as RpcEvent)!;
const burn = decodeCctpEvent(fixture.message_sent_base as RpcEvent)!;

/** Copies of the fixture events at given ledgers, newest first like the scan returns them. */
function events(spec: [number, "sent" | "received", string?][]): CctpEvent[] {
  return spec
    .map(([ledger, kind, tx]) => {
      const base = kind === "sent" ? burn : mint;
      const id = `${(BigInt(ledger) << BigInt(32)).toString().padStart(19, "0")}-0000000001`;
      return { ...base, ledger, id, txHash: tx ?? `${ledger}`.padStart(64, "a") };
    })
    .sort((a, b) => b.ledger - a.ledger);
}

function feed(evs: CctpEvent[], lookup: (id: string) => Promise<Transfer | null>) {
  const calls: string[] = [];
  const scan = async (): Promise<CctpScan> => ({
    events: evs,
    complete: true,
    reachedLedger: 9999,
    latestLedger: 9999,
    fromTs: 0,
    toTs: 1,
  });
  return {
    calls,
    feed: createCctpFeed({
      scan,
      lookup: async (id) => {
        calls.push(id);
        return lookup(id);
      },
      now: () => 0,
    }),
  };
}

const q = { hours: 24, direction: "all" as const, chain: null, limit: 25 };
const resolved = (id: string): Transfer => ({ ...mintRow(mint), id, status: "completed", direction: "outbound" });

describe("mint rows (into Stellar)", () => {
  const t = mintRow(mint);

  it("are completed from the event alone, with the Stellar mint as the destination transaction", () => {
    expect(t.status).toBe("completed");
    expect(t.protocol).toBe("cctp");
    expect(t.direction).toBe("inbound");
    expect(t.src.name).toBe("Polygon");
    expect(t.dst.name).toBe("Stellar");
    expect(t.dstTxHash).toBe("0372a9485580d0aa81c059cbfea7578b04057e18ec156318d0bd45c1582ca353");
    expect(t.wireAmount).toBe("19.88");
  });

  it("carry a nonce id the detail page can look up, and no invented source transaction", () => {
    expect(parseCctpNonceId(t.id)).toEqual({
      srcDomain: 7,
      nonce: "0xbeeed951c3c81c3dca2091508a94140caf1c041695bf1a2497ebbee6e244e71f",
    });
    expect(t.srcTxHash).toBe("");
    expect(t.meta[0].label).toBe("Source transaction");
  });

  it("show the sender and the forwarder's final recipient", () => {
    expect(t.sender).toBe("0x018efbf0a39a89adc353a172e28b1ec49276650d");
    expect(t.receiver).toBe("GAMNA2Q6NTZSUBLMEXLTIXYORE7OXJJBMEGIX7T2OXDAKIA7CCKN4RJV");
  });
});

describe("createCctpFeed", () => {
  it("builds mint rows without asking Circle, and looks up burns", async () => {
    const f = feed(events([[30, "sent"], [20, "received"], [10, "received"]]), async (id) => resolved(id));
    const page = await f.feed.page(q);
    expect(page.transfers).toHaveLength(3);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatch(/^cctp:27:a+30:0$/);
    expect(page.window).toMatchObject({ total: 3, inbound: 2, outbound: 1 });
  });

  it("shows a burn Circle has not indexed yet as waiting for attestation", async () => {
    const f = feed(events([[30, "sent"]]), async () => null);
    const [t] = (await f.feed.page(q)).transfers;
    expect(t.status).toBe("attesting");
    expect(t.srcTxHash).toMatch(/30$/);
    expect(t.dst.name).toBe("Base");
    expect(t.wireAmount).toBe("19.475168");
  });

  it("leaves out and counts rows Circle could not be asked about", async () => {
    const f = feed(events([[30, "sent"], [20, "received"]]), async () => {
      throw new Error("Iris down");
    });
    const page = await f.feed.page(q);
    expect(page.unresolved).toBe(1);
    expect(page.transfers.map((t) => t.direction)).toEqual(["inbound"]);
  });

  it("filters by direction and counterpart chain", async () => {
    const f = feed(events([[30, "sent"], [20, "received"]]), async (id) => resolved(id));
    expect((await f.feed.page({ ...q, direction: "inbound" })).transfers).toHaveLength(1);
    expect((await f.feed.page({ ...q, chain: 6 })).transfers.map((t) => t.id)[0]).toMatch(/^cctp:27:/);
    expect((await f.feed.page({ ...q, chain: 7 })).transfers.map((t) => t.direction)).toEqual(["inbound"]);
    expect((await f.feed.page({ ...q, chain: 1 })).transfers).toHaveLength(0);
    const chains = (await f.feed.page(q)).window.chains;
    expect(chains).toEqual(expect.arrayContaining([{ domain: 6, count: 1 }, { domain: 7, count: 1 }]));
  });

  it("pages with a token that stays put as new events arrive", async () => {
    const evs = events([[50, "received"], [40, "received"], [30, "received"]]);
    const f = feed(evs, async (id) => resolved(id));
    const first = await f.feed.page({ ...q, limit: 2 });
    expect(first.transfers).toHaveLength(2);
    expect(first.nextToken).not.toBeNull();
    evs.unshift(...events([[60, "received"]]));
    const second = await f.feed.page({ ...q, limit: 2, nextToken: first.nextToken! });
    expect(second.transfers).toHaveLength(1);
    expect(second.nextToken).toBeNull();
  });

  it("caches a finished burn so paging back does not ask Circle again", async () => {
    const f = feed(events([[30, "sent"]]), async (id) => resolved(id));
    await f.feed.page(q);
    await f.feed.page(q);
    expect(f.calls).toHaveLength(1);
  });

  it("numbers several burns in one transaction in event order", async () => {
    const f = feed(events([[30, "sent", "f".repeat(64)], [31, "sent", "f".repeat(64)]]), async (id) => resolved(id));
    await f.feed.page(q);
    expect(f.calls.sort()).toEqual([`cctp:27:${"f".repeat(64)}:0`, `cctp:27:${"f".repeat(64)}:1`]);
  });

  it("returns only the window summary for limit 0, without asking Circle", async () => {
    const f = feed(events([[30, "sent"], [20, "received"]]), async (id) => resolved(id));
    const page = await f.feed.page({ ...q, limit: 0 });
    expect(page.transfers).toHaveLength(0);
    expect(page.nextToken).toBeNull();
    expect(page.window.total).toBe(2);
    expect(f.calls).toHaveLength(0);
  });
});

