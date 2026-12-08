# Milestones

What is left to build, in the order that makes sense to build it. Each milestone is sized so that a contributor can
pick it up, and each lists what "done" means so a pull request can be judged against it.

Shipped work is recorded in [`CHANGELOG.md`](CHANGELOG.md). Product scope and the longer-term plan are in
[`docs/PRD.md`](docs/PRD.md). Before starting anything here, read [`CONTRIBUTING.md`](CONTRIBUTING.md) and open an
issue (or comment on the existing one) so two people do not build the same thing.

| # | Milestone | Size | Good first issue? |
|---|---|---|---|
| M1 | [Browsable CCTP feed](#m1-browsable-cctp-feed) | Medium (partly shipped) | Items 3 and 4, yes |
| M2 | [Mint checks for Sui, Aptos, Starknet and Noble](#m2-mint-checks-for-sui-aptos-starknet-and-noble) | Small per chain | Yes, one chain per pull request |
| M3 | [Allbridge Core](#m3-allbridge-core) | Medium | Partly |

The ground rules in the README apply to all of them: **live data only, no mock fallbacks, and a source that cannot be
reached is reported as unreachable rather than guessed.**

---

## M1. Browsable CCTP feed

**Status: partly shipped.** `/transfers/cctp` now has a feed of every CCTP transfer into or out of Stellar from the
last 1 hour to 7 days, with direction, chain and status filters (`GET /api/cctp/feed`). How it works and what was
measured is in [`docs/DATA-SOURCES.md`](docs/DATA-SOURCES.md#the-cctp-feed). What is left is below.

**Problem.** The overview and the "All transfers" page still read only LayerZero, so they undercount Stellar's real
cross-chain activity: CCTP is several hundred transfers a day, LayerZero a handful.

**Left to build** (open one issue per line):

1. Merge the CCTP feed into `/api/transfers` and the "All transfers" page, so the protocol filter there shows CCTP.
2. Include CCTP in the overview counts, the daily chart and the routes heatmap. The scan already has every event in
   the window, so counts need no Circle calls.
3. Make a page of burns out of Stellar cheaper. Each row is one Iris lookup plus a mint check on the destination; on
   the live site a cold page of 25 took 3 to 9 seconds (measured 2026-12-08). Iris now returns `destinationMintTxHash`,
   which could replace most on-chain checks and cut the calls per row.
4. A second RPC for chains with only one configured in `lib/adapters/destination.ts` (Base, for example), so a slow
   provider does not leave transfers at **Attested**.

**Done when**

- The "All transfers" page and the overview include CCTP, and a CCTP outage still lets the LayerZero data load.
- A cold page of burns out of Stellar needs at most one upstream call per row.
- Unit tests cover the change with fixtures, and a live test covers the real source.

**Out of scope.** Storing history in a database. Tideline stays stateless, so the feed reaches back as far as public
Stellar RPC keeps events (about 7 days).

---

## M2. Mint checks for Sui, Aptos, Starknet and Noble

**Problem.** Tideline confirms a CCTP mint by asking the destination chain. That works for the 17 EVM chains,
Solana and Stellar. For burns that go to Sui, Aptos, Starknet or Noble the transfer stops at **Attested** because the
mint cannot be checked, which is a weaker answer than the product promises.

**Goal.** Move a transfer to **Completed** (with the mint transaction and time where the chain gives them) or
**Relaying** only when that chain confirms it.

**How to approach one chain.**

1. Confirm the chain has CCTP V2 and find its MessageTransmitter (or equivalent) and a public RPC with no API key.
2. Find how the chain records "this message was received": a used-nonce table, a used-nonce account, an event, or a
   module query. Write down the exact call.
3. Add a `checkX()` function beside `checkSolana` and `checkStellar` in `lib/adapters/destination.ts`, and route to it
   from `checkMint` by destination domain. Add the RPC endpoint to `lib/config.ts`.
4. Return `minted`, `pending` or `unknown` per the rules below.
5. Add unit tests with recorded fixtures, a live test in `tests/live`, and a row in the README and `docs/DATA-SOURCES.md`
   mint tables.

**Rules for the result.**

- `minted` only when the chain says the message was received.
- `pending` only when the chain was reached and proves it has not been received. A failed or timed out call is
  `unknown`, never `pending`.
- Do not guess from timing. Do not mark a transfer completed because Circle attested it.

**One pull request per chain.** They are independent.

| Chain | CCTP domain (`lib/config.ts`) | Notes to verify first |
|---|---|---|
| Sui | 8 | Whether the used-nonce record can be read without the full object id of a shared object |
| Aptos | 9 | Whether received messages are exposed through a view function or a table handle |
| Starknet | 25 | Whether a call or an event filter is the cheaper check on public RPCs |
| Noble | 4 | Noble is a Cosmos chain with a native CCTP module. Look for a used-nonce query on its REST or gRPC gateway |

**Done when** a real attested transfer to that chain shows **Completed** with the mint transaction, a real unminted one
shows **Relaying**, and an unreachable RPC shows **Attested** with a note saying so.

---

## M3. Allbridge Core

**Problem.** Allbridge Core is a major route into Stellar, but it has no public hosted API. Its REST API is offered
only as a service you run yourself. Tideline therefore lists it as unavailable on the overview.

**Goal.** Show Allbridge transfers wherever an Allbridge source is configured, and keep today's honest
"unavailable" state wherever one is not.

**Options.**

| Option | Trade-off |
|---|---|
| Optional self-hosted REST endpoint, set by an environment variable | Smallest change and consistent with "no keys needed by default". Operators who want Allbridge run the service |
| Read Allbridge contract events on Stellar and EVM directly | No extra service, but more chain-specific code and the same RPC limits as M1 |
| A hosted API, if Allbridge ever publishes one | Preferred if it appears. Revisit this milestone then |

**Done when**

- Without configuration, nothing changes: Allbridge still shows as unavailable and the app needs no keys.
- With the endpoint set, Allbridge transfers appear in the feed, search, the detail page and the source health panel,
  using the existing `Transfer` shape.
- The environment variable is documented in the README and a `.env.example` file.
- Unit tests cover the normalizer with fixtures. A live test is optional and skipped unless the variable is set.

---

## Later

The Phase 2 items in [`docs/PRD.md`](docs/PRD.md) (rescue console, preflight simulator, SEP-24 and SEP-31 tracking,
alerts) come after the milestones above. Open a discussion before starting any of them. The rescue console in
particular signs transactions, so it needs a design review first.
