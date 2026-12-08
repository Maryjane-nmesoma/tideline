/** Live check of the CCTP event scan. Runs on request:  TIDELINE_LIVE=1 pnpm test:live */
import { describe, expect, it } from "vitest";
import { createCctpScanner } from "@/lib/cctp-scan";

const live = process.env.TIDELINE_LIVE === "1";

describe.skipIf(!live)("CCTP scan (live)", () => {
  it("reads the last hour of CCTP messages in both directions", async () => {
    const res = await createCctpScanner().scan(1);
    expect(res.complete).toBe(true);
    expect(res.events.length).toBeGreaterThan(0);
    const kinds = new Set(res.events.map((e) => e.kind));
    expect(kinds.has("received"), "a mint into Stellar in the last hour").toBe(true);
    for (const e of res.events) {
      expect(e.txHash).toMatch(/^[0-9a-f]{64}$/);
      expect(e.amount).toMatch(/^\d+$/);
      expect(e.kind === "sent" ? e.srcDomain : e.dstDomain).toBe(27);
    }
    // Newest first
    expect(res.events[0].ledger).toBeGreaterThanOrEqual(res.events.at(-1)!.ledger);
  });
});
