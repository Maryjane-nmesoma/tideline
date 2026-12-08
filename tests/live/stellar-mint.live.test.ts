/**
 * Live check of the Stellar CCTP mint search against the real network. Slow and dependent on public APIs, so it only
 * runs on request:  TIDELINE_LIVE=1 pnpm test:live
 *
 * It takes a real message_received event from the last few hours and checks that the mint is found and resolved to
 * its transaction, then checks the two answers that must not be confused with it: pending and unknown.
 */
import { describe, expect, it } from "vitest";
import { checkMint } from "@/lib/adapters/destination";
import { STELLAR_MESSAGE_TRANSMITTER } from "@/lib/cctp-scan";
import { collectEvents, connectRpc, eventName } from "@/lib/soroban-events";

const live = process.env.TIDELINE_LIVE === "1";

describe.skipIf(!live)("Stellar mint check (live)", () => {
  it("finds a recent mint and its transaction", async () => {
    const rpc = await connectRpc();
    // About two hours of ledgers.
    const res = await collectEvents(rpc.window.latestLedger - 1300, rpc.fetchPage([STELLAR_MESSAGE_TRANSMITTER]), {
      maxPages: 5,
      deadline: Date.now() + 30_000,
    });
    const ev = res.events.find((e) => eventName(e) === "message_received");
    expect(ev, "a mint into Stellar in the last two hours").toBeTruthy();

    // A slice from the middle of the event value, which is what a burn message looks like inside it.
    const needle = Buffer.from(ev!.value, "base64").toString("hex").slice(120, 280);
    const ts = Math.floor(Date.parse(ev!.ledgerClosedAt) / 1000);
    const check = await checkMint({
      srcDomain: 0,
      dstDomain: 27,
      eventNonce: "0x",
      version: 2,
      messageBody: `0x${needle}`,
      sourceTs: ts - 300,
    });

    expect(check.state).toBe("minted");
    expect(check.timestamp).toBe(ts);
    expect(check.txHash).toBe(ev!.txHash);
  });

  it("reports pending, not unknown, when a recent burn has no mint yet", async () => {
    const check = await checkMint({
      srcDomain: 0,
      dstDomain: 27,
      eventNonce: "0x",
      version: 2,
      messageBody: `0x${"de".repeat(80)}`,
      sourceTs: Math.floor(Date.now() / 1000) - 3600,
    });
    expect(check.state).toBe("pending");
  });

  it("reports unknown, not pending, for a burn older than the RPC window", async () => {
    const check = await checkMint({
      srcDomain: 0,
      dstDomain: 27,
      eventNonce: "0x",
      version: 2,
      messageBody: `0x${"de".repeat(80)}`,
      sourceTs: Math.floor(Date.now() / 1000) - 30 * 86_400,
    });
    expect(check.state).toBe("unknown");
  });
});
