# Amstal Terminal (`amstal-terminal`)

Desktop financial workstation built with **Tauri 2.0 (Rust)**, **Svelte 5**, and **TradingView Lightweight Charts**, paired over local IPC with [`amstal-engine`](https://github.com/wwwrryyy/amstal-engine).

For full specifications and system design, see [`PRD.md`](./PRD.md) and [`architecture.md`](./architecture.md).

## Features

- **Local IPC & Storage**: Manages the `amstal-engine` daemon (`daemon_supervisor.rs`), communicates over Unix Domain Socket (`/tmp/amstal.sock`) and WebSocket (`ws://127.0.0.1:8194`), and queries local Parquet files via DuckDB (`parquet_query.rs`).
- **Workspace Panels**: Command bar (e.g., `NVDA US <EQUITY> GP <GO>`) with synchronized panels:
  - `GP`: Multi-timeframe price charts, VWAP, and target/stop levels.
  - `PORT` / `QARE`: Signal breakdown and portfolio allocation sizing.
  - `HMM`: Market volatility regime dashboard.
  - `DES` / `FA`: Company profile and SEC XBRL financials.
  - `SPLC` / `EDGAR` / `NEWS` / `COPILOT`: Peer graph, SEC filings & Form 4 insider activity, news sentiment, and local copilot.

## Directory Layout

```text
amstal-terminal/
├── src-tauri/src/     # main.rs, daemon_supervisor.rs, parquet_query.rs
├── src/
│   ├── App.svelte     # Main workspace & ticker/panel state
│   ├── components/    # Chart, portfolio, regime, filings, news, and copilot panels
│   └── lib/           # ipc.ts, mnemonic.ts, types.ts
└── tests/             # IPC, mnemonic, and math helper tests
```

## Development & Testing

```bash
git clone git@github.com:wwwrryyy/amstal-terminal.git
cd amstal-terminal
npm install

npm run check
npm test
npm run build
cd src-tauri && cargo test --locked
```

## License

[MIT](./LICENSE). Independent open-source research project; not affiliated with Bloomberg Finance L.P.
