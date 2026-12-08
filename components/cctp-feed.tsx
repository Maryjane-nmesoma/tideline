"use client";

import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import { UniversalLoader } from "@/components/ui/universal-loader";
import { TransferTable } from "@/components/transfer-table";
import { EmptyState, ErrorState, Panel } from "@/components/states";
import { useCctpFeed, type CctpFeedFilters } from "@/hooks/use-api";
import { formatDateTime } from "@/lib/format";

const DEFAULT_FILTERS: CctpFeedFilters = { hours: 24, direction: "all", chain: null };

/** Every CCTP transfer into or out of Stellar, read from the Stellar MessageTransmitter's events. */
export function CctpFeed() {
  const filters = DEFAULT_FILTERS;
  const feed = useCctpFeed(filters);

  const rows = useMemo(() => {
    const seen = new Set<string>();
    return (feed.data?.pages.flatMap((p) => p.transfers) ?? []).filter((t) =>
      seen.has(t.id) ? false : (seen.add(t.id), true)
    );
  }, [feed.data]);
  const first = feed.data?.pages[0];
  const unresolved = feed.data?.pages.reduce((n, p) => n + p.unresolved, 0) ?? 0;

  return (
    <Panel title="Recent CCTP transfers" id="cctp-feed">
      {first && (
        <p className="mb-4 max-w-3xl text-sm text-muted-foreground">
          <span className="font-medium text-foreground tabular-nums">{first.window.total.toLocaleString()}</span>{" "}
          transfers in the last {filters.hours} hours:{" "}
          <span className="tabular-nums">{first.window.inbound.toLocaleString()}</span> into Stellar and{" "}
          <span className="tabular-nums">{first.window.outbound.toLocaleString()}</span> out. Read from the Stellar
          CCTP MessageTransmitter&apos;s events since {formatDateTime(first.window.fromTs)}.
        </p>
      )}

      {feed.isLoading ? (
        <UniversalLoader
          variant="table"
          rows={8}
          config={{
            columns: [{ type: "badge" }, { type: "text" }, { type: "badge" }, { type: "text" }, { type: "text" }],
          }}
        />
      ) : feed.error ? (
        <ErrorState title="CCTP feed unavailable" message={feed.error.message} onRetry={() => feed.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No CCTP transfers in this window"
          message="Stellar RPC returned no CCTP events for these hours."
        />
      ) : (
        <TransferTable transfers={rows} />
      )}

      {(first?.window.complete === false || unresolved > 0) && (
        <div className="mt-3 space-y-1 text-xs text-muted-foreground">
          {first?.window.complete === false && (
            <p>The scan stopped before the newest ledger, so the latest transfers may be missing. It resumes on refresh.</p>
          )}
          {unresolved > 0 && (
            <p>
              {unresolved} {unresolved === 1 ? "transfer" : "transfers"} out of Stellar could not be checked with Circle
              and {unresolved === 1 ? "is" : "are"} not shown.
            </p>
          )}
        </div>
      )}

      {feed.hasNextPage && (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" onClick={() => feed.fetchNextPage()} disabled={feed.isFetchingNextPage}>
            {feed.isFetchingNextPage ? "Loading..." : "Load more"}
          </Button>
        </div>
      )}
    </Panel>
  );
}
