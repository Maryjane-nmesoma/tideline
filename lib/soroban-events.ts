import { ledgerFromToid, toidFromEventId } from "@/lib/stellar";

/* Reading Soroban contract events from public Stellar RPC.

   Stellar RPC keeps about 7 days of ledgers (120,960 on the public mainnet providers) and scans a bounded
   ledger range per getEvents call, returning a cursor to continue from. The scan below follows that cursor
   until it finds a match, reaches the newest ledger, or runs out of budget, and says which of the three
   happened so callers never mistake "stopped early" for "not there". */

export const SOROBAN_RPCS = [
  "https://mainnet.sorobanrpc.com",
  "https://soroban-rpc.mainnet.stellar.gateway.fm",
  "https://rpc.lightsail.network",
];

const TIMEOUT = 10_000;

/**
 * getHealth reports an oldestLedger that getEvents already refuses ("startLedger must be within the ledger range"),
 * because the node prunes as it goes. Starting this many ledgers (about two minutes) later keeps the first page
 * inside the range.
 */
export const OLDEST_LEDGER_MARGIN = 20;
/** Seconds per ledger used only to shift oldestTs by the margin above. */
const APPROX_LEDGER_SECONDS = 6;

export type RpcEvent = {
  id: string;
  ledger: number;
  /** ISO time */
  ledgerClosedAt: string;
  txHash: string;
  contractId?: string;
  /** base64 ScVal XDR per topic */
  topic: string[];
  /** base64 ScVal XDR */
  value: string;
};

export type EventsPage = { events: RpcEvent[]; cursor: string; latestLedger: number };

export type RpcWindow = {
  oldestLedger: number;
  latestLedger: number;
  /** Unix seconds */
  oldestTs: number;
  /** Unix seconds */
  latestTs: number;
};

export type PageQuery = { startLedger: number } | { cursor: string };
export type PageFetcher = (q: PageQuery) => Promise<EventsPage>;

export type ScanResult =
  | { kind: "found"; event: RpcEvent }
  /** Every ledger up to the newest was searched without a match. */
  | { kind: "exhausted"; reachedLedger: number }
  /** The page or time budget ran out first. Nothing can be concluded about later ledgers. */
  | { kind: "stopped"; reachedLedger: number };

/** Ledger a getEvents cursor points at. Cursors look like event ids: "<TOID>-<index>". */
export function cursorLedger(cursor: string): number | null {
  const toid = toidFromEventId(cursor);
  return toid === null ? null : ledgerFromToid(toid);
}

type ScanOpts = { maxPages: number; deadline: number; now?: () => number };

/**
 * Follow getEvents pages from startLedger. `visit` sees each page's events and may return one to stop early.
 * Ends when it stops early, reaches the newest ledger, runs out of pages or time, or a later page fails.
 */
async function walkEvents(
  startLedger: number,
  fetchPage: PageFetcher,
  opts: ScanOpts,
  visit: (events: RpcEvent[]) => RpcEvent | undefined
): Promise<ScanResult> {
  const now = opts.now ?? Date.now;
  let query: PageQuery = { startLedger };
  let reached = startLedger - 1;
  for (let page = 0; page < opts.maxPages && now() < opts.deadline; page++) {
    let res: EventsPage;
    try {
      res = await fetchPage(query);
    } catch (e) {
      // Nothing read yet: let the caller report the outage. Otherwise keep what was read and say where it stopped.
      if (page === 0) throw e;
      return { kind: "stopped", reachedLedger: reached };
    }
    const hit = visit(res.events);
    if (hit) return { kind: "found", event: hit };
    for (const ev of res.events) reached = Math.max(reached, ev.ledger);
    const at = cursorLedger(res.cursor);
    if (at !== null) reached = Math.max(reached, at);
    if (reached >= res.latestLedger) return { kind: "exhausted", reachedLedger: res.latestLedger };
    // A cursor that does not move would loop forever. Treat it as the end of what this RPC can give.
    if ("cursor" in query && query.cursor === res.cursor) return { kind: "stopped", reachedLedger: reached };
    query = { cursor: res.cursor };
  }
  return { kind: "stopped", reachedLedger: reached };
}

/** Find the first event, from startLedger on, that matches. */
export function scanEvents(
  match: (ev: RpcEvent) => boolean,
  startLedger: number,
  fetchPage: PageFetcher,
  opts: ScanOpts
): Promise<ScanResult> {
  return walkEvents(startLedger, fetchPage, opts, (events) => events.find(match));
}

export type CollectResult = {
  events: RpcEvent[];
  /** exhausted: every ledger up to the newest was read. stopped: the budget ran out at reachedLedger. */
  kind: "exhausted" | "stopped";
  reachedLedger: number;
};

/** Read every event from startLedger on, oldest first, within the page and time budget. */
export async function collectEvents(
  startLedger: number,
  fetchPage: PageFetcher,
  opts: ScanOpts
): Promise<CollectResult> {
  const events: RpcEvent[] = [];
  const res = await walkEvents(startLedger, fetchPage, opts, (page) => {
    events.push(...page);
    return undefined;
  });
  if (res.kind === "found") throw new Error("collectEvents: walk cannot end on a match");
  return { events, kind: res.kind, reachedLedger: res.reachedLedger };
}

/** True when the event's value XDR contains the given hex bytes. */
export function valueCarries(ev: RpcEvent, hexNeedle: string): boolean {
  return Buffer.from(ev.value, "base64").toString("hex").includes(hexNeedle);
}

/** Symbol name of the event's first topic, such as "message_received". */
export function eventName(ev: RpcEvent): string | null {
  if (!ev.topic[0]) return null;
  const b = Buffer.from(ev.topic[0], "base64");
  // ScVal discriminant SCV_SYMBOL = 15, then a u32 length, then the bytes.
  if (b.length < 8 || b.readUInt32BE(0) !== 15) return null;
  const len = b.readUInt32BE(4);
  return b.subarray(8, 8 + len).toString("utf8");
}

async function call<T>(url: string, method: string, params?: Record<string, unknown>): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    signal: AbortSignal.timeout(TIMEOUT),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${new URL(url).host} responded ${res.status}`);
  const json = (await res.json()) as { result?: T; error?: { message: string } };
  if (json.error) throw new Error(`${new URL(url).host}: ${json.error.message}`);
  return json.result as T;
}

/** The ledger range a scan can safely start in, from a getHealth result. */
export function usableWindow(h: {
  oldestLedger: number;
  latestLedger: number;
  oldestLedgerCloseTime?: string;
  latestLedgerCloseTime?: string;
}): RpcWindow {
  const latestTs = Number(h.latestLedgerCloseTime ?? 0);
  const oldestLedger = Math.min(h.latestLedger, h.oldestLedger + OLDEST_LEDGER_MARGIN);
  const shifted = Number(h.oldestLedgerCloseTime ?? 0) + (oldestLedger - h.oldestLedger) * APPROX_LEDGER_SECONDS;
  const oldestTs = Math.min(latestTs, shifted);
  return { oldestLedger, latestLedger: h.latestLedger, oldestTs, latestTs };
}

/**
 * One RPC for a whole scan, chosen by asking each in turn for its health. Pages must come from the same RPC
 * because cursors are only meaningful to the node that issued them.
 */
export async function connectRpc(
  urls: string[] = SOROBAN_RPCS
): Promise<{ url: string; window: RpcWindow; fetchPage: (contractIds: string[]) => PageFetcher }> {
  const errors: string[] = [];
  for (const url of urls) {
    try {
      const h = await call<{
        status: string;
        oldestLedger: number;
        latestLedger: number;
        oldestLedgerCloseTime?: string;
        latestLedgerCloseTime?: string;
      }>(url, "getHealth");
      if (h.status !== "healthy") throw new Error(`${new URL(url).host} is ${h.status}`);
      const window = usableWindow(h);
      const fetchPage = (contractIds: string[]): PageFetcher => (q) =>
        call<EventsPage>(url, "getEvents", {
          ...("startLedger" in q ? { startLedger: q.startLedger } : {}),
          filters: [{ type: "contract", contractIds }],
          pagination: { limit: 1000, ...("cursor" in q ? { cursor: q.cursor } : {}) },
        });
      return { url, window, fetchPage };
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  throw new Error(`No Stellar RPC reachable (${errors.join("; ")})`);
}
