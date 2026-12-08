import { describe, expect, it } from "vitest";
import { decodeCctpEvent, decodeScVal, domainAddress, forwarderRecipient } from "@/lib/cctp-events";
import type { RpcEvent } from "@/lib/soroban-events";
import fixture from "./fixtures/stellar-transmitter-events.json";

// Real events from the Stellar CCTP MessageTransmitter. Expected values were checked against Circle Iris.
const ev = (k: keyof typeof fixture) => fixture[k] as RpcEvent;

describe("decodeCctpEvent: message_received (a mint on Stellar)", () => {
  const e = decodeCctpEvent(ev("message_received_polygon"))!;

  it("reads the source, nonce and finality", () => {
    expect(e.kind).toBe("received");
    expect(e.srcDomain).toBe(7);
    expect(e.dstDomain).toBe(27);
    expect(e.nonce).toBe("0xbeeed951c3c81c3dca2091508a94140caf1c041695bf1a2497ebbee6e244e71f");
    expect(e.finalityExecuted).toBe(2000);
  });

  it("reads the burn body", () => {
    expect(e.amount).toBe("19880000");
    expect(domainAddress(e.srcDomain, e.messageSender)).toBe("0x018efbf0a39a89adc353a172e28b1ec49276650d");
    expect(e.maxFee).toBe("0");
    expect(e.feeExecuted).toBe("0");
  });

  it("keeps the Stellar mint transaction and time", () => {
    expect(e.txHash).toBe("0372a9485580d0aa81c059cbfea7578b04057e18ec156318d0bd45c1582ca353");
    expect(e.ledger).toBe(65893863);
    expect(e.ts).toBe(Date.parse("2026-12-08T20:09:22Z") / 1000);
  });

  it("finds the final recipient in the forwarder hook data", () => {
    expect(forwarderRecipient(e.hookData)).toBe("GAMNA2Q6NTZSUBLMEXLTIXYORE7OXJJBMEGIX7T2OXDAKIA7CCKN4RJV");
  });

  it("decodes the older fixture too", () => {
    const old = decodeCctpEvent(ev("message_received"))!;
    expect(old.kind).toBe("received");
    expect(old.srcDomain).toBe(3);
    expect(old.finalityExecuted).toBe(1000);
  });
});

describe("decodeCctpEvent: message_sent (a burn on Stellar)", () => {
  it("reads a burn to Base", () => {
    const e = decodeCctpEvent(ev("message_sent_base"))!;
    expect(e.kind).toBe("sent");
    expect(e.srcDomain).toBe(27);
    expect(e.dstDomain).toBe(6);
    expect(e.amount).toBe("19475168");
    expect(domainAddress(e.dstDomain, e.mintRecipient)).toBe("0x9bbaf892cb7116e09d410a7505682fbec137ca44");
    expect(e.txHash).toBe("dc9110b4b1f20b23f1d23f479552ba90a9e6f6197965a20e36e53cd5a6c95da5");
  });

  it("reads a burn to Solana", () => {
    const e = decodeCctpEvent(ev("message_sent"))!;
    expect(e.dstDomain).toBe(5);
    expect(e.amount).toBe("15000000");
    expect(domainAddress(e.dstDomain, e.mintRecipient)).toBe("5ezxXXbocjSzYU65kZuEX1neAo4H5qohrNNeV7S1QCK6");
  });

  it("has a zero nonce, because Circle assigns V2 nonces at attestation", () => {
    expect(decodeCctpEvent(ev("message_sent_base"))!.nonce).toBe("0x" + "0".repeat(64));
  });
});

describe("decoding guards", () => {
  it("ignores events that are not CCTP messages", () => {
    const other = { ...ev("message_sent_base"), topic: ["AAAADwAAAAR0ZXN0"] };
    expect(decodeCctpEvent(other)).toBeNull();
  });

  it("ignores a value it cannot read instead of guessing", () => {
    expect(decodeCctpEvent({ ...ev("message_sent_base"), value: "AAAABQ==" })).toBeNull();
  });

  it("throws on ScVal kinds it does not know", () => {
    expect(() => decodeScVal("AAAAAAAAAAE=")).toThrow(/unsupported/);
  });

  it("returns null for hook data that is not a forwarder address", () => {
    expect(forwarderRecipient(null)).toBeNull();
    expect(forwarderRecipient("0x1234")).toBeNull();
  });
});
