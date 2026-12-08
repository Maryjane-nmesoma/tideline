import { NextResponse } from "next/server";
import { FEED_MAX_HOURS, fetchCctpFeed, type FeedDirection } from "@/lib/adapters/cctp-feed";

export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const dir = p.get("direction");
  const direction: FeedDirection = dir === "inbound" || dir === "outbound" ? dir : "all";
  const chainParam = p.get("chain");
  const chain = chainParam !== null && /^\d+$/.test(chainParam) ? Number(chainParam) : null;
  const hours = Number(p.get("hours") ?? 24);
  const limit = Number(p.get("limit") ?? 25);
  try {
    const page = await fetchCctpFeed({
      hours: Number.isFinite(hours) ? Math.min(FEED_MAX_HOURS, hours) : 24,
      direction,
      chain,
      limit: Number.isFinite(limit) ? limit : 25,
      nextToken: p.get("nextToken") ?? undefined,
    });
    return NextResponse.json(page);
  } catch (e) {
    return NextResponse.json(
      { error: `CCTP feed unavailable: ${e instanceof Error ? e.message : "Stellar RPC unreachable"}` },
      { status: 502 }
    );
  }
}
