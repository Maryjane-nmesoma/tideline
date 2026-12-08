# Data sources

Every upstream Tideline reads, the identifiers it relies on, and the surprises found while integrating. Checked
against the live services in October 2026.

## LayerZero Scan

- Base: `https://scan.layerzero-api.com/v1`. No key.
- Stellar mainnet endpoint id (eid): **30600**. Ethereum 30101, Arbitrum 30110, Polygon 30109, Base 30184.
- Filter Stellar traffic with `GET /messages/latest?srcChainIds=30600` and `?dstChainIds=30600`. The API cannot OR
  the two, so the adapter fetches both and merges.
- Lookups: `/messages/tx/{hash}` (accepts Stellar hashes without `0x`), `/messages/guid/{guid}`,
  `/messages/wallet/{address}`. A miss returns HTTP 404 with a JSON body.
- **Gotcha:** `start` and `end` must be ISO 8601 strings (`2026-10-22T11:54:17.000Z`). Unix seconds and milliseconds
  both return `Invalid date`.
- Pagination uses an opaque `nextToken`.
- Stellar addresses come back as 32 raw bytes in hex. The app converts them to `G...` or `C...` and asks Horizon
  whether the account exists to decide which.
- OFT payload layout: 32 byte recipient, then an 8 byte amount in **6 decimal** shared units. Other payload lengths
  (compose messages) are not decoded.

## Circle Iris (CCTP)

- Base: `https://iris-api.circle.com/v2`. No key.
- **Stellar is domain 27.** Ethereum 0, Avalanche 1, OP 2, Arbitrum 3, Solana 5, Base 6, Polygon 7, Sui 8. The full
  list is in `lib/config.ts`.
- `GET /messages/{sourceDomain}?transactionHash=` returns the burn message, its attestation and
  `status: complete | pending_confirmations`. `complete` means **attested**, not minted.
- **Stellar hashes are queried without `0x`.** With `0x` the lookup returns 404.
- Iris returns **no timestamps**. Burn time comes from the source chain (Horizon, an EVM RPC or Solana RPC).
- The same endpoint serves both CCTP V1 and V2 messages. V2 nonces are 32 byte hex, V1 nonces are integers.
- No list endpoint exists, so CCTP is search only.
- `GET /burn/USDC/fees/{src}/{dst}` returns Fast (finality 1000) and Standard (2000) fees in basis points.

### CCTP on Stellar

| Contract | Id |
|---|---|
| TokenMessengerMinter | `CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL` |
| MessageTransmitter | `CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV` |
| CctpForwarder | `CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T` |

- A mint to Stellar goes through the forwarder, which receives the minted USDC and forwards it atomically.
- The burn amount uses 6 decimals. On mint the amount is scaled by 10 to 7 decimals.
- `message_received` events carry the burn message body, which equals Iris's `decodedMessage.messageBody`. That match
  is how Tideline confirms an inbound mint.

## Verifying a mint on the destination

| Chain | Check |
|---|---|
| EVM V2 | `eth_call usedNonces(bytes32)` (selector `0xfeb61724`) on `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64`, same address on every chain. `1` means received |
| EVM V1 | Same call on the per-chain V1 transmitter, with key `keccak256(uint32 sourceDomain, uint64 nonce)` |
| Solana | Account at PDA `["used_nonce", eventNonce]` under program `CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC`. If it exists the message was received, and its first signature is the mint transaction |
| Stellar | Find the burn's ledger from its timestamp, then read `message_received` events forward from there and match the message body. See below |

A zero nonce reads as used on the V2 transmitter, so reachability probes must use a random nonce.

## Stellar Expert

- Base: `https://api.stellar.expert/explorer/public`. No key.
- `GET /asset?sort=rating&order=desc&limit=200` lists the top rated assets with `tomlInfo` (issuer organization,
  declared asset type, peg), supply in stroops, trustlines, payments and last price.
- Tideline groups assets by `tomlInfo.orgName` to form **institutions**, and keeps issuers that declare a `fiat` or
  `bond` asset type plus a short allowlist of cross-chain issuers (USDT0, Allbridge, Paxos, Ondo and others).
- **Prices and volumes are unreliable for thin tokens.** One issuer reported about $38B weekly volume with 273
  holders, and a metals issuer a $5B value. Rankings use holders. USD figures are labeled estimates, and volume is not
  shown.
- `GET /asset/{CODE-ISSUER}/stats-history` returns one row per day (about 480 KB for USDC): `supply` in stroops, `trustlines` as `[total, authorized, funded]`, `payments` count. It feeds the institution history charts.
- `GET /contract/{id}/events` returns Soroban events, 200 per page. Event ids are `<TOID>-<event index>`, so the ledger
  is `TOID >> 32`. `order=asc|desc` and `cursor=<TOID>-<index>` are supported, and `_links.next` follows the order. A
  TOID built from a ledger (`ledger << 32`) is a valid starting cursor, which is how the mint check starts reading at
  the burn instead of at the newest event. The contract's history begins in April 2026. The mint check no longer uses
  this endpoint; it reads the same events from Stellar RPC (see below).

## Finding a Stellar mint

The Stellar MessageTransmitter emits one `message_received` event per mint, and its body contains the CCTP message
Circle returns as `decodedMessage.messageBody`. There is no nonce to look up, so the check matches on the body.

1. Take the burn timestamp from the source chain.
2. Turn it into a ledger. Ledgers close about every 5.5 seconds, but not exactly, so a straight division drifts by hours
   over a month. `lib/stellar-time.ts` does a secant search using Horizon `GET /ledgers/{seq}` (closed ledgers are
   immutable, so they are cached for a day) and usually needs two or three lookups.
3. Read the contract's events from that ledger forward with Stellar RPC `getEvents` (`lib/soroban-events.ts`) and look for
   the message body. Each call scans a bounded ledger range and returns a cursor (`<TOID>-<index>`, ledger is `TOID >> 32`)
   marking the end of that range, so the scan follows the cursor page by page. A match is `minted`, and the event carries
   the mint transaction hash. Reaching the newest ledger without a match proves the mint has not happened, so the result
   is `pending`. Running out of time or pages first is `unknown`, with a note saying how far it got.
4. Public RPC keeps about 7 days of ledgers. A burn older than the window starts the scan at the oldest ledger kept: a
   match is still `minted`, but a miss proves nothing, so it is `unknown`.

If the burn time is not known, the check scans the whole RPC window, which can only confirm recent mints.

## The CCTP feed

Circle publishes no list of transfers, but every CCTP message that touches Stellar passes through the Stellar
MessageTransmitter, and it emits one event per message in each direction. One `getEvents` scan of that contract
therefore lists both (`lib/cctp-events.ts`, `lib/cctp-scan.ts`).

| Event | Direction | Topics | Value |
|---|---|---|---|
| `message_sent` | out of Stellar (a burn) | `[name]` | `{ message: bytes }`, the full CCTP V2 message |
| `message_received` | into Stellar (a mint) | `[name, caller, nonce: bytes32, finality_threshold_executed: u32]` | `{ message_body: bytes, sender: bytes32, source_domain: u32 }` |

- The message is Circle's MessageV2: version, source domain, destination domain, nonce (bytes32), sender, recipient,
  destination caller, min finality, executed finality, then the body at byte 148. The body is BurnMessageV2: version,
  burn token, mint recipient, amount, message sender, max fee, fee executed, expiration block, then hook data at byte 228.
- On `message_sent` the nonce is still zero: Circle assigns V2 nonces when it attests. The Stellar transaction hash is
  the burn, so Iris `GET /v2/messages/27?transactionHash=` resolves it.
- On `message_received` the nonce is real. Iris `GET /v2/messages/{source domain}?nonce=0x...` resolves it and returns
  `destinationMintTxHash` (the Stellar mint), but **not the source transaction hash**. The feed shows these transfers
  without a source hash rather than guessing one.
- Mints through the CctpForwarder carry the final recipient in hook data: a 32 byte length (56), then the `G...` or
  `C...` address as text.
- Volume, measured on 2026-12-08 over the full RPC window (about 7 days): 5,487 events, 1,096 `message_sent` and 4,391
  `message_received`. That is far too many to resolve each through Iris, which blocks a client for 5 minutes above
  35 requests a second, so only the rows on screen are resolved.
- Reading the whole 7 day window takes about 17 seconds from `mainnet.sorobanrpc.com`. The scan is kept in memory and
  later requests read only the ledgers that closed since.
- `getHealth` reports an `oldestLedger` that `getEvents` already refuses ("startLedger must be within the ledger
  range"). Scans start 20 ledgers later (`OLDEST_LEDGER_MARGIN`).

## SEP-1, SEP-6, SEP-24, SEP-31

Each institution's `stellar.toml` is read at `https://{home_domain}/.well-known/stellar.toml`, then `/info` is called
on `TRANSFER_SERVER` (SEP-6), `TRANSFER_SERVER_SEP0024` (SEP-24) and `DIRECT_PAYMENT_SERVER` (SEP-31) to list
deposit, withdraw and payment assets with fees and limits. Many institutions publish none of these, and some domains
are slow or unreachable. The page reports that rather than guessing.

Each request waits up to 12 seconds. A server that the `stellar.toml` lists but that does not answer is reported as
**unreachable**, which is different from a server the anchor does not list (**not offered**). `stellar.toml` is controlled
by the anchor, so URLs read from it are only fetched if they are plain public HTTPS hostnames (`isPublicHttpsUrl`);
see `SECURITY.md`.

## Stellar Horizon and Soroban RPC

- Horizon `https://horizon.stellar.org`: transaction facts for Stellar burns (time, ledger, fee, source account),
  account existence checks and ledger close times (to turn a burn timestamp into a ledger). Full history.
- Stellar RPC `getHealth` and `getEvents`: the MessageTransmitter events behind the Stellar mint check. Tried in order:
  `https://mainnet.sorobanrpc.com`, `https://soroban-rpc.mainnet.stellar.gateway.fm`, `https://rpc.lightsail.network`.
  Retention is about 7 days.

## DefiLlama

- `https://stablecoins.llama.fi/stablecoincharts/Stellar`: daily total stablecoin supply.
- `https://stablecoins.llama.fi/stablecoincharts/Stellar?stablecoin=2`: the same series for USDC only (id 2).
- `https://stablecoins.llama.fi/stablecoins?includePrices=true`: per-asset supply and day, week and month changes,
  read from `chainCirculating.Stellar`. For USDC, `chainCirculating` lists its supply on every chain, used for the
  CCTP page's share by chain.
- The bridges API (`bridges.llama.fi`) requires a paid plan and is not used.

## Not available

- **Allbridge Core.** The documented host does not resolve. The API is offered as a self-hosted Docker service.
- **Bridge pool reserves** (CCTP, USDT0, Allbridge). No public source.

## Dust

Stellar assets use 7 decimals. CCTP and LayerZero OFT carry 6. Circle documents that a Stellar burn debits only
through the sixth decimal and the remainder stays in the sender's account. LayerZero's Stellar OFT removes dust before
sending. The OFT page says the sender keeps it only by implication (`quote_oft` reports the amount after dust
removal), so confirm with a small transfer before relying on it for a custom contract.
