import { cursorLedger, type EventsPage, type PageQuery, type RpcEvent } from "@/lib/soroban-events";

/** A fake RPC: events spread over ledgers, served `span` ledgers per page like the real node. */
export function fakeRpc(events: RpcEvent[], latestLedger: number, span: number) {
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
