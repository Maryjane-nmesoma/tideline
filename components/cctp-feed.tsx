"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { UniversalLoader } from "@/components/ui/universal-loader";
import { TransferTable } from "@/components/transfer-table";
import { Chips } from "@/components/transfers-view";
import { EmptyState, ErrorState, Panel } from "@/components/states";
import { useCctpFeed, useCctpWindow, type Direction } from "@/hooks/use-api";
import { chainByDomain } from "@/lib/config";
import { formatDateTime } from "@/lib/format";
import type { TransferStatus } from "@/lib/types";

const WINDOWS = ["1", "24", "168"] as const;
const WINDOW_LABEL: Record<string, string> = { "1": "1 hour", "24": "24 hours", "168": "7 days" };
const DIRECTIONS: Direction[] = ["all", "inbound", "outbound"];
const DIRECTION_LABEL: Record<string, string> = { all: "All", inbound: "Into Stellar", outbound: "Out of Stellar" };
const STATUSES: (TransferStatus | "all")[] = ["all", "completed", "attested", "attesting", "relaying", "stalled"];

/** Every CCTP transfer into or out of Stellar, read from the Stellar MessageTransmitter's events. */
export function CctpFeed() {
  const [windowHours, setWindowHours] = useState<(typeof WINDOWS)[number]>("24");
  const [direction, setDirection] = useState<Direction>("all");
  const [chain, setChain] = useState("all");
  const [status, setStatus] = useState<TransferStatus | "all">("all");
  const hours = Number(windowHours);
  const feed = useCctpFeed({ hours, direction, chain: chain === "all" ? null : Number(chain) });
  const summary = useCctpWindow(hours).data;

  const rows = useMemo(() => {
    const seen = new Set<string>();
    return (feed.data?.pages.flatMap((p) => p.transfers) ?? []).filter((t) =>
      seen.has(t.id) ? false : (seen.add(t.id), true)
    );
  }, [feed.data]);
  const first = feed.data?.pages[0];
  const win = summary ?? first?.window;
  const shown = status === "all" ? rows : rows.filter((t) => t.status === status);

  // Chain options come from the whole window, so they stay put while other filters change.
  const [chainOptions, chainNames] = useMemo(() => {
    const chains = win?.chains ?? [];
    const names: Record<string, string> = { all: "All" };
    for (const c of chains) names[String(c.domain)] = `${chainByDomain(c.domain).name} (${c.count.toLocaleString()})`;
    const options = ["all", ...chains.map((c) => String(c.domain))];
    if (chain !== "all" && !options.includes(chain)) {
      options.push(chain);
      names[chain] = `${chainByDomain(Number(chain)).name} (0)`;
    }
    return [options, names] as const;
  }, [win, chain]);
  const unresolved = feed.data?.pages.reduce((n, p) => n + p.unresolved, 0) ?? 0;

  return (
    <Panel title="Recent CCTP transfers" id="cctp-feed">
      {win && (
        <p className="mb-4 max-w-3xl text-sm text-muted-foreground">
          <span className="font-medium text-foreground tabular-nums">{win.total.toLocaleString()}</span> transfers in
          the last {WINDOW_LABEL[windowHours]}: <span className="tabular-nums">{win.inbound.toLocaleString()}</span> into
          Stellar and <span className="tabular-nums">{win.outbound.toLocaleString()}</span> out. Read from the Stellar
          CCTP MessageTransmitter&apos;s events since {formatDateTime(win.fromTs)}.
        </p>
      )}

      <div className="mb-4 flex flex-col gap-3">
        <Chips label="Window" options={WINDOWS} value={windowHours} onChange={setWindowHours} names={WINDOW_LABEL} />
        <Chips label="Direction" options={DIRECTIONS} value={direction} onChange={setDirection} names={DIRECTION_LABEL} />
        {chainOptions.length > 1 && (
          <Chips label="Other chain" options={chainOptions} value={chain} onChange={setChain} names={chainNames} />
        )}
        <Chips label="Status" options={STATUSES} value={status} onChange={setStatus} />
        {status !== "all" && (
          <p className="text-xs text-muted-foreground">
            Status filters the transfers loaded so far. Load more to search further back.
          </p>
        )}
      </div>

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
      ) : shown.length === 0 ? (
        <EmptyState
          title={rows.length === 0 ? "No CCTP transfers match these filters" : "None of the loaded transfers match"}
          message={
            rows.length === 0
              ? "Stellar RPC returned no matching CCTP events in this window. Try a longer window or another chain."
              : "Try another status, or load more transfers."
          }
        />
      ) : (
        <TransferTable transfers={shown} />
      )}

      {(win?.complete === false || unresolved > 0) && (
        <div className="mt-3 space-y-1 text-xs text-muted-foreground">
          {win?.complete === false && (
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

      {feed.hasNextPage && !feed.isLoading && !feed.error && (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" onClick={() => feed.fetchNextPage()} disabled={feed.isFetchingNextPage}>
            {feed.isFetchingNextPage ? "Loading..." : "Load more"}
          </Button>
        </div>
      )}
    </Panel>
  );
}
