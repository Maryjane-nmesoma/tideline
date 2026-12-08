import { decodeCctpEvent, type CctpEvent } from "@/lib/cctp-events";
import { collectEvents, connectRpc, SOROBAN_RPCS, type PageFetcher, type RpcWindow } from "@/lib/soroban-events";

/* Every CCTP message that touches Stellar, read from the Stellar MessageTransmitter's events.

   Burns out of Stellar emit message_sent and mints into Stellar emit message_received, both on this one contract,
   so one scan covers both directions. Volume is high (about 800 events a day in December 2026), so the scan is
   cached in memory: the first request reads the whole window, later ones only read the ledgers that closed since.
   Public RPC keeps about 7 days, which bounds how far back the feed can go. */

export const STELLAR_MESSAGE_TRANSMITTER = "CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV";

/** Ledgers close every 5 to 6 seconds. Using the low end reads slightly more than the window, never less. */
const MIN_LEDGER_SECONDS = 5;
/** Reuse a scan this fresh without asking RPC at all. */
const FRESH_MS = 15_000;
const SCAN_BUDGET_MS = 40_000;
const MAX_PAGES = 80;

export type CctpScan = {
  /** Newest first */
  events: CctpEvent[];
  /** Every ledger up to latestLedger was read. False when the budget ran out, so newer events may be missing. */
  complete: boolean;
  reachedLedger: number;
  latestLedger: number;
  /** Unix seconds: start of the window asked for, clamped to what RPC keeps */
  fromTs: number;
  /** Unix seconds of the newest ledger RPC reported */
  toTs: number;
};

type Connection = { window: RpcWindow; fetchPage: (contractIds: string[]) => PageFetcher };
/** connect(n) skips the first n providers, so a failed scan can move on to the next one. */
type Deps = { connect: (skip: number) => Promise<Connection>; now: () => number; providers: number };
type State = { fromLedger: number; reachedLedger: number; events: CctpEvent[]; checkedAt: number; window: RpcWindow };

const defaultDeps: Deps = {
  connect: (skip) => connectRpc(SOROBAN_RPCS.slice(skip)),
  now: Date.now,
  providers: SOROBAN_RPCS.length,
};

export function createCctpScanner(deps: Deps = defaultDeps) {
  let state: State | null = null;
  let inflight: Promise<State> | null = null;

  /** Scan with the first provider that answers; a provider whose first page fails is skipped. */
  async function refresh(wantFromLedger: (w: RpcWindow) => number): Promise<State> {
    let lastError: unknown;
    for (let skip = 0; skip < deps.providers; skip++) {
      try {
        return await refreshWith(await deps.connect(skip), wantFromLedger);
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("No Stellar RPC could be scanned");
  }

  async function refreshWith(conn: Connection, wantFromLedger: (w: RpcWindow) => number): Promise<State> {
    const { window: w, fetchPage } = conn;
    const wantFrom = Math.max(w.oldestLedger, wantFromLedger(w));
    // Extend the cached scan forward when it already covers the start of the window; otherwise read it all.
    const reuse = state && state.fromLedger <= wantFrom && state.reachedLedger >= w.oldestLedger;
    const kept = reuse ? state!.events.filter((e) => e.ledger >= w.oldestLedger) : [];
    const fromLedger = reuse ? Math.max(state!.fromLedger, w.oldestLedger) : wantFrom;
    const start = reuse ? state!.reachedLedger + 1 : wantFrom;

    let reachedLedger = reuse ? state!.reachedLedger : wantFrom - 1;
    const fresh: CctpEvent[] = [];
    if (start <= w.latestLedger) {
      const res = await collectEvents(start, fetchPage([STELLAR_MESSAGE_TRANSMITTER]), {
        maxPages: MAX_PAGES,
        deadline: deps.now() + SCAN_BUDGET_MS,
        now: deps.now,
      });
      reachedLedger = res.reachedLedger;
      for (const ev of res.events) {
        const decoded = decodeCctpEvent(ev);
        if (decoded) fresh.push(decoded);
      }
    }
    const seen = new Set(kept.map((e) => e.id));
    const events = [...kept, ...fresh.filter((e) => !seen.has(e.id))];
    return { fromLedger, reachedLedger, events, checkedAt: deps.now(), window: w };
  }

  /** CCTP events from the last `hours`, newest first. */
  async function scan(hours: number): Promise<CctpScan> {
    const nowSec = Math.floor(deps.now() / 1000);
    const fromTs = nowSec - Math.round(hours * 3600);
    const wantFrom = (w: RpcWindow) => w.latestLedger - Math.ceil((hours * 3600) / MIN_LEDGER_SECONDS);
    const covers = (s: State) => s.fromLedger <= Math.max(s.window.oldestLedger, wantFrom(s.window));

    if (!(state && deps.now() - state.checkedAt < FRESH_MS && covers(state))) {
      // One scan at a time per instance: concurrent requests share it.
      inflight ??= refresh(wantFrom).finally(() => (inflight = null));
      state = await inflight;
      // A shared scan started for a shorter window does not cover this one, so read the rest.
      if (!covers(state)) state = await refresh(wantFrom);
    }

    const s = state;
    const events = s.events
      .filter((e) => e.ts >= fromTs)
      .sort((a, b) => b.ledger - a.ledger || (a.id < b.id ? 1 : -1));
    return {
      events,
      complete: s.reachedLedger >= s.window.latestLedger,
      reachedLedger: s.reachedLedger,
      latestLedger: s.window.latestLedger,
      fromTs: Math.max(fromTs, s.window.oldestTs),
      toTs: s.window.latestTs,
    };
  }

  return { scan };
}

const shared = createCctpScanner();

/** The shared scanner for this server instance. */
export const scanCctp = (hours: number) => shared.scan(hours);
