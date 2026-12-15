# AVM Shellnet Explorer

A read-only explorer for finalized AVM accounts and events served by the Acki Nacki Shellnet Block Manager. Version 3.0.0 targets the SDK 0.6.7 account readback format.

## Features

- Search a 64-digit hex account ID or a full dapp_id:account_id address. A lone ID selects the DApp with that same ID.
- Discover accounts in loaded AVM events and browse older pages.
- Read exact ECC balances, state, code hash, storage size and data hash.
- Decode account bytes and verify their BLAKE3 data hash in Rust compiled to WebAssembly.
- Open account permalinks, filter accounts/events, expand event fields and copy addresses/page links.
- Surface failed upstream reads and malformed payloads explicitly.

The labeled starting accounts include the SDK-documented SHELL and NACKL minters, the published Build Attestations demo and an account whose wallet.setup event was observed during development. An event-derived label describes observed behavior. It does not authenticate the contract's publisher or source code.

## Export a local snapshot

From the Events tab or an individual account page, choose **Export JSON
snapshot**. The download contains the loaded events (the text filter only
changes the screen), block and transaction IDs, and, for an account page,
the returned state with exact balance strings and its separate read time.
No additional request is sent when exporting. The exporter refuses more
than 1,000 loaded events or 4 MiB of JSON instead of silently truncating.

The snapshot records how many pages were loaded, whether the source
reported older pages, and whether the latest page request failed. It
distinguishes a successful empty read from missing/failed evidence.
The account's BLAKE3 check is about the bytes returned by Block Manager.
The exported JSON cannot authenticate its own provenance, establish
consensus finality, prove inclusion or completeness, or show that the
account state and events share a single block.

## Architecture

`rust/src/lib.rs` implements the strict account decoder. It preserves u128 balances as decimal strings, validates version, bounds, option tags and code-hash consistency, and verifies the BLAKE3 hash of the account data. A small explicit memory ABI exposes the same core to browsers. Its unsafe functions are restricted to the host allocation/release boundary.

`rust/src/bin/server.rs` is a native Rust HTTP backend for Linux/WSL. It proxies the fixed public Shellnet endpoints with curl and also verifies account state server-side. The frontend verifies those account bytes again with the WASM core.

The hosted edition uses a JavaScript Cloudflare Worker HTTP adapter in `worker/`. It fetches public data and serves the UI and embedded WASM. Account decoding and BLAKE3 checks run in the browser's Rust WASM core. It has no database, credentials or transaction submission surface.

## Run locally with the Rust backend

Requirements are Rust 1.99.1, the wasm32-unknown-unknown target, Node.js 22+ and curl. Install the target, build the UI/WASM bundle, then start the native backend.

```sh
rustup toolchain install 1.99.1 --profile minimal --target wasm32-unknown-unknown
npm run build
cargo +1.99.1 run --release --locked --manifest-path rust/Cargo.toml --bin server
```

Open http://127.0.0.1:8080. Set PORT to select another loopback port. The native backend's curl process inherits the environment's normal proxy configuration.

## Checks

```sh
cargo +1.99.1 test --locked --manifest-path rust/Cargo.toml
npm test
npm run build
npm run validate
```

The Rust tests cover full-width integer preservation, successful hash verification, damaged state, truncation, trailing bytes and inconsistent code metadata. API tests cover invalid addresses/cursors, GraphQL errors, wrong-account event results and missing accounts.

During development, the browser loaded 29 live events, discovered 15 accounts and successfully verified all 15 account data hashes. These counts describe that read on 29 November 2026 and are not a static network census. Account navigation, event field expansion and invalid-address feedback were checked in the browser. A live registry account was also decoded directly through the compiled WASM.

## Data coverage

Events and account state come from https://shellnet.ackinacki.org. Queries use the finalized AVM event index and account read endpoint documented by SDK commit 6adc85f1ff3764e5735e14426f5ffd2b21a8deb2 in docs/network.md.

The account list is the union of addresses in loaded event pages, labeled starting accounts and addresses searched in this browser session. It can omit genesis contracts and accounts without indexed events. Pages can omit late-indexed events below a previously passed cursor. Refresh restarts the event view from its newest page. Account states are read independently and may reflect newer finalized blocks than the events shown.

Balances are raw network integer units. Labels SHELL and NACKL refer to the test network's ECC IDs 2 and 1. Verification of the returned data hash establishes byte consistency. The Block Manager supplies finality and completeness. Its standard transaction lookup currently gives no usable AVM transaction detail path for this explorer, so transaction hashes are shown as identifiers.

## Hosted edition

The owner-private hosted edition is at https://avm-shellnet-explorer.h2so4nackl.chatgpt.site. Visiting it requires the owner's ChatGPT sign-in. This repository contains the source and local build instructions. Hosting-specific Site identity is kept outside the public repository.

### Compare two saved snapshots offline

    node scripts/compare-snapshots.mjs before.json after.json

v3.0.0 compares two Explorer exports with the same full address or the same
network-event scope. It reports exact raw balance differences and compares only
the event rows visible in each successful view. A partial view may omit earlier
rows: `not_visible_in_current_view` never means an on-chain deletion. A failed
latest event attempt suppresses the event comparison rather than treating stale
or missing rows as changes. When an account read failed, no balance delta is
inferred. The comparison makes no RPC calls and keeps the v1 export schema
compatible with previously downloaded snapshots.
