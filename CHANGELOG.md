# Changelog

All notable changes to Tideline are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- A **Recent CCTP transfers** feed on `/transfers/cctp`: every Circle CCTP transfer into or out of Stellar from the
  last hour, 24 hours or 7 days, newest first, with totals per direction. Filters for direction, the other chain (with
  counts for the window) and status. Transfers into Stellar show the time of the mint, since
  their burn time is not known.
- `GET /api/cctp/feed`: every CCTP transfer into or out of Stellar in the last 1 to 168 hours, newest first, read from
  the Stellar MessageTransmitter's events. Filters by direction and by the other chain, pages with `nextToken`, and
  reports the window's totals and whether the scan reached the newest ledger. `limit=0` returns only the totals. If a
  Stellar RPC provider fails the scan, the next one is tried. Mints into Stellar are built from their
  own event; burns out of Stellar are looked up through Circle only for the rows on the page, and cached.
- Transfers into Stellar can be opened by source domain and nonce (`cctpn:<domain>:<nonce>`), since Circle does not
  return their source transaction hash.
- Unit tests (Vitest) for the dust math, search classification, hashing, Stellar address and TOID helpers, the SEP
  adapter, the ledger finder and the LayerZero and CCTP normalizers. `pnpm test`.
- Live tests against the public APIs, run on request with `pnpm test:live`.
- Typed shapes for every third-party API response in `lib/upstream.ts`.
- Contributor documentation: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `MILESTONE.md`, issue and pull
  request templates, a CI workflow and an MIT license.

### Changed

- Stellar CCTP mint checks now find the burn's ledger from its timestamp and read the MessageTransmitter's
  `message_received` events forward from there through public Stellar RPC (`getEvents`), instead of searching only the
  newest 1,000 events. The mint transaction hash comes straight from the matching event. The scan follows the RPC
  cursor across pages, fails over between three public RPC providers, and tells apart a full search with no match
  (**pending**) from one that stopped early (**unknown**). RPC keeps about 7 days of events, so a burn older than that
  window is reported as unconfirmed unless its mint is found inside it.
- SEP lookups wait up to 12 seconds per request instead of 6.
- Removed every `any` from the adapters.

### Fixed

- CCTP transfers into Stellar showed no recipient, because Circle leaves `mintRecipient` empty for Stellar. They now
  show the final recipient the CctpForwarder carries in hook data.
- Stellar event scans no longer fail when the oldest ledger RPC reports has just been pruned, and a scan that fails
  part way keeps what it read and says how far it got.
- An anchor whose SEP server was listed but did not answer was shown as "not offered". It is now shown as
  **unreachable**, separate from a service the anchor does not list.
- The server no longer fetches non-HTTPS, IP literal, localhost or internal addresses named in an anchor's
  `stellar.toml`.
- CCTP finality labels now work whether Circle sends the threshold as a number or a string.

## [0.1.0]

First public version: LayerZero feed, CCTP burn search with destination mint verification, transfer detail with
diagnostics, institutions with live SEP ramp data, stablecoin supply, and the dust calculator.
