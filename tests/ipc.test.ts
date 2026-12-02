import { describe, expect, it, vi, beforeEach } from "vitest";
import { IpcClientService } from "../src/lib/ipc";
import { mergeLiveTickIntoBars } from "../src/lib/terminalMath";

describe("IpcClientService (no-fallback live contract)", () => {
  let ipc: IpcClientService;

  beforeEach(() => {
    ipc = new IpcClientService("ws://127.0.0.1:19999");
  });

  it("initializes disconnected with null telemetry and empty stores (zero synthetic fixtures)", () => {
    expect(ipc.connectionState).toBe("DISCONNECTED");
    expect(ipc.latencyMs).toBeNull();
    expect(ipc.ticks.size).toBe(0);
    expect(ipc.signals.size).toBe(0);
    expect(ipc.macroRegime).toBeNull();

    expect(ipc.getMacroRegime()).toBeNull();
    expect(ipc.getSignal("NVDA")).toBeNull();
    expect(ipc.getTick("NVDA")).toBeNull();
    expect(ipc.getSecurityMaster("NVDA")).toBeNull();
    expect(ipc.getPeerGraph("NVDA")).toBeNull();
    expect(ipc.getEdgarFilings("NVDA")).toBeNull();
    expect(ipc.getAnalystRatings("NVDA")).toBeNull();
    expect(ipc.getFinancials("NVDA", true)).toBeNull();
    expect(ipc.getCachedHistoricalCandles("NVDA", "1d")).toBeNull();
    expect(ipc.getNewsFeed("NVDA")).toEqual([]);
    expect(ipc.getHistoricalPrices("NVDA", 20)).toEqual([]);
  });

  it("returns structured JSON-RPC -32000 error offline while allowing local execute_command parsing", async () => {
    const signalResp = await ipc.executeJsonRpc("get_signal", { ticker: "NVDA" });
    expect(signalResp).toMatchObject({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Engine daemon not connected (no simulated fallback)",
      },
    });
    expect(ipc.getSignal("NVDA")).toBeNull();

    const cmdResp = await ipc.executeJsonRpc("execute_command", { raw_input: "AAPL DES" });
    expect(cmdResp).toMatchObject({
      jsonrpc: "2.0",
      result: {
        status: "COMMAND_PROCESSED",
        raw_input: "AAPL DES",
        parsed: {
          identifier: "AAPL",
          mnemonic: "DES",
          is_valid: true,
        },
      },
    });
  });

  it("returns Engine Offline metadata for copilot and empty desktop fallbacks outside Tauri", async () => {
    const copilot = await ipc.queryCopilot("What is NVDA regime?", "NVDA");
    expect(copilot.model).toBe("Engine Offline");
    expect(copilot.sources).toEqual([]);
    expect(copilot.answer.toLowerCase()).toContain("disconnected");

    const parquet = await ipc.queryParquet("SELECT 1");
    expect(parquet).toEqual({
      columns: [],
      rows: [],
      row_count: 0,
      execution_time_ms: 0,
    });

    const stats = await ipc.getLakehouseStats();
    expect(stats).toEqual({
      base_lakehouse_path: "N/A (Tauri desktop shell required)",
      exists: false,
      processed_partitions_count: 0,
      universe_snapshots_count: 0,
      total_size_bytes: 0,
    });
  });

  it("evaluates NYSE/NASDAQ market hours accurately in America/New_York including DST and weekends", () => {
    // 2026-07-15 is a Wednesday in EDT (UTC-4): 14:30 UTC == 10:30 EDT (open)
    expect(ipc.isMarketSessionOpen(new Date("2026-07-15T14:30:00Z"))).toBe(true);
    // 2026-07-15 13:00 UTC == 09:00 EDT (pre-market, closed)
    expect(ipc.isMarketSessionOpen(new Date("2026-07-15T13:00:00Z"))).toBe(false);
    // 2026-11-12 is a Thursday in EST (UTC-5): 15:00 UTC == 10:00 EST (open)
    expect(ipc.isMarketSessionOpen(new Date("2026-11-12T15:00:00Z"))).toBe(true);
    // 2026-11-12 21:05 UTC == 16:05 EST (after close)
    expect(ipc.isMarketSessionOpen(new Date("2026-11-12T21:05:00Z"))).toBe(false);
    // 2026-11-14 is Saturday (closed even midday)
    expect(ipc.isMarketSessionOpen(new Date("2026-11-14T16:00:00Z"))).toBe(false);
  });

  it("hydrates ticks, signals, macroRegime, and latency from inbound WebSocket frames", () => {
    const notifySpy = vi.fn();
    const unsub = ipc.subscribe(notifySpy);

    const internal = ipc as unknown as {
      handleInboundMessage: (payload: Record<string, unknown>) => void;
    };

    const nowMs = Date.now();
    internal.handleInboundMessage({
      jsonrpc: "2.0",
      result: {
        status: "PONG",
        client_timestamp: nowMs - 12,
      },
      id: 1,
    });
    expect(typeof ipc.latencyMs).toBe("number");
    expect((ipc.latencyMs ?? -1) >= 12).toBe(true);

    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: {
        NVDA: {
          ticker: "NVDA",
          price: 185.42,
          change_pct: 1.85,
          volume: 42_000_000,
          timestamp: "2026-11-12T21:00:00Z",
        },
      },
      signals: {
        NVDA: {
          ticker: "NVDA",
          entry_price: 185.42,
          alpha_score: 0.64,
          take_profit_price: 198.0,
          stop_loss_price: 176.0,
          kelly_fraction: 0.085,
          kappa_regime_haircut: 0.72,
        },
      },
      macro_regime: {
        current_state: 1,
        state_probs: [0.22, 0.68, 0.10],
        regime_label: "Normal Vol",
        timestamp: "2026-11-12",
      },
    });

    expect(ipc.getTick("NVDA")?.price).toBe(185.42);
    expect(ipc.getSignal("NVDA")?.alpha_score).toBe(0.64);
    expect(ipc.getMacroRegime()?.current_state).toBe(1);
    expect(notifySpy).toHaveBeenCalled();

    unsub();
  });

  it("deduplicates concurrent fetchFinancials and sorts historical candles ascending", async () => {
    const internal = ipc as unknown as {
      ws: { readyState: number } | null;
      connectionState: string;
    };
    (globalThis as any).WebSocket ??= { OPEN: 1 };
    internal.ws = { readyState: (globalThis as any).WebSocket.OPEN ?? 1 };
    internal.connectionState = "CONNECTED";

    const rpcSpy = vi.spyOn(ipc, "executeJsonRpc").mockImplementation(async (method) => {
      if (method === "get_financials") {
        return {
          jsonrpc: "2.0",
          id: 1,
          result: {
            ticker: "NVDA",
            cik: "0001045810",
            pit_strict: true,
            source: "SEC_EDGAR_XBRL",
            records: [
              { fiscal_year: 2024, revenue_m: 60922 },
              { fiscal_year: 2025, revenue_m: 130497 },
            ],
          } as any,
        };
      }
      if (method === "get_historical_prices") {
        return {
          jsonrpc: "2.0",
          id: 2,
          result: [
            { date: "2026-11-12", open: 183, high: 186, low: 182, close: 185, volume: 30000000 },
            { date: "2026-11-10", open: 178, high: 181, low: 177, close: 180, volume: 28000000 },
            { date: "2026-11-11", open: 180, high: 184, low: 179, close: 183, volume: 29000000 },
          ] as any,
        };
      }
      return { jsonrpc: "2.0", id: 0, result: {} as any };
    });

    const [fin1, fin2] = await Promise.all([
      ipc.fetchFinancials("NVDA", true),
      ipc.fetchFinancials("NVDA", true),
    ]);
    expect(fin1?.cik).toBe("0001045810");
    expect(fin2).toEqual(fin1);
    expect(rpcSpy).toHaveBeenCalledTimes(1);

    // Subsequent sequential call inside 120s TTL also returns cached payload cleanly without RPC
    const fin3 = await ipc.fetchFinancials("NVDA", true);
    expect(fin3?.cik).toBe("0001045810");
    expect(rpcSpy).toHaveBeenCalledTimes(1);

    const candles = await ipc.fetchHistoricalCandles("NVDA", "1d");
    expect(candles?.map((c) => c.time)).toEqual(["2026-11-10", "2026-11-11", "2026-11-12"]);
    expect(ipc.getCachedHistoricalCandles("NVDA", "1d")?.length).toBe(3);

    rpcSpy.mockRestore();
  });

  it("ignores older get_tick and out-of-order force-refreshed responses", async () => {
    const internal = ipc as unknown as {
      ws: { readyState: number } | null;
      connectionState: string;
      handleInboundMessage: (payload: Record<string, unknown>) => void;
    };
    (globalThis as any).WebSocket ??= { OPEN: 1 };
    internal.ws = { readyState: (globalThis as any).WebSocket.OPEN ?? 1 };
    internal.connectionState = "CONNECTED";

    // Newer WS tick arrives at ts=2000
    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: { NVDA: { ticker: "NVDA", price: 120, timestamp_ms: 2000 } },
    });

    let resolveOldAnr!: (v: any) => void;
    const rpcSpy = vi.spyOn(ipc, "executeJsonRpc").mockImplementation((method) => {
      if (method === "get_tick") {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 1,
          result: { ticker: "NVDA", price: 100, timestamp_ms: 1000 } as any,
        });
      }
      if (method === "get_analyst_ratings") {
        if (!resolveOldAnr) {
          return new Promise((res) => {
            resolveOldAnr = res;
          });
        }
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 2,
          result: { ticker: "NVDA", consensus_rating: "BUY" } as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });

    const tickRes = await ipc.fetchTick("NVDA", true);
    expect(tickRes?.price).toBe(120);
    expect(ipc.getTick("NVDA")?.price).toBe(120);

    // Older ANR request starts first, newer force refresh resolves first, then older resolves late
    const oldReq = ipc.fetchAnalystRatings("NVDA", true);
    const newReq = ipc.fetchAnalystRatings("NVDA", true);
    await newReq;
    expect(ipc.getAnalystRatings("NVDA")?.consensus_rating).toBe("BUY");

    resolveOldAnr({
      jsonrpc: "2.0",
      id: 3,
      result: { ticker: "NVDA", consensus_rating: "STALE_SELL" } as any,
    });
    await oldReq;
    expect(ipc.getAnalystRatings("NVDA")?.consensus_rating).toBe("BUY");

    // Different-count candle requests share write generation per (ticker, interval)
    let resolve90!: (v: any) => void;
    rpcSpy.mockImplementation((_method, params) => {
      if (params?.count === 90) {
        return new Promise((res) => {
          resolve90 = res;
        });
      }
      return Promise.resolve({
        jsonrpc: "2.0",
        id: 10,
        result: [
          { date: "2026-11-14", open: 190, high: 192, low: 189, close: 191, volume: 1000 },
          { date: "2026-11-13", open: 188, high: 190, low: 187, close: 189, volume: 1000 },
        ] as any,
      });
    });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(1795000000000);
      const p90 = ipc.fetchHistoricalCandles("AAPL", "1d", 90, true);
      const p180 = ipc.fetchHistoricalCandles("AAPL", "1d", 180, true);
      await p180;
      const fetchedAt180 = ipc.getCachedHistoricalCandlesFetchedAt("AAPL", "1d");
      const fetchedAt180Scoped = ipc.getCachedHistoricalCandlesFetchedAt("AAPL", "1d", 180);
      expect(fetchedAt180).not.toBeNull();
      expect(fetchedAt180Scoped).toBe(fetchedAt180);
      expect(ipc.getCachedHistoricalCandles("AAPL", "1d")?.length).toBe(2);

      vi.advanceTimersByTime(5_000);
      resolve90({
        jsonrpc: "2.0",
        id: 9,
        result: [{ date: "2026-11-10", open: 150, high: 151, low: 149, close: 150, volume: 500 }] as any,
      });
      const res90 = await p90;
      expect(res90?.length).toBe(1);
      expect(ipc.getCachedHistoricalCandles("AAPL", "1d")?.length).toBe(2);
      expect(ipc.getCachedHistoricalCandlesFetchedAt("AAPL", "1d")).toBe(fetchedAt180);
      expect(ipc.getCachedHistoricalCandlesFetchedAt("AAPL", "1d", 180)).toBe(fetchedAt180);
    } finally {
      vi.useRealTimers();
    }

    rpcSpy.mockRestore();
  });

  it("keeps count-scoped candle/price results valid across failed peers and retains regime on failed forced hydration", async () => {
    const internal = ipc as unknown as {
      ws: { readyState: number } | null;
      connectionState: string;
    };
    (globalThis as any).WebSocket ??= { OPEN: 1 };
    internal.ws = { readyState: (globalThis as any).WebSocket.OPEN ?? 1 };
    internal.connectionState = "CONNECTED";

    let resolveReg1!: (val: any) => void;
    let resolveReg2!: (val: any) => void;
    let resolveHp45!: (val: any) => void;
    let regCalls = 0;

    const rpcSpy = vi.spyOn(ipc, "executeJsonRpc").mockImplementation((method, params) => {
      if (method === "get_macro_regime") {
        regCalls += 1;
        if (regCalls === 1) {
          return new Promise((res) => {
            resolveReg1 = res;
          });
        }
        return new Promise((res) => {
          resolveReg2 = res;
        });
      }
      if (method === "get_historical_prices" && params?.interval === "1d" && params?.count === 45) {
        return new Promise((res) => {
          resolveHp45 = res;
        });
      }
      if (method === "get_historical_prices" && params?.count === 90) {
        return Promise.resolve({ jsonrpc: "2.0", id: 99, error: { code: -32000, message: "boom" } } as any);
      }
      return Promise.resolve({
        jsonrpc: "2.0",
        id: 100,
        result: [{ date: "2026-11-12", open: 10, high: 11, low: 9, close: 10.5, volume: 100 }] as any,
      });
    });

    // Early regime request succeeds before failed forced hydration -> do not drop valid regime
    const r1 = ipc.fetchMacroRegime(false);
    const r2 = ipc.fetchMacroRegime(true);
    resolveReg1({
      jsonrpc: "2.0",
      id: 1,
      result: {
        available: true,
        current_state: 0,
        state_index: 0,
        kappa: 0.48,
        filtered_probabilities: { low_volatility: 0.9, medium_volatility: 0.08, high_volatility: 0.02 },
      } as any,
    });
    expect((await r1)?.kappa).toBe(0.48);
    expect(ipc.getMacroRegime()?.kappa).toBe(0.48);
    resolveReg2({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "timeout" } } as any);
    await r2;
    expect(ipc.getMacroRegime()?.kappa).toBe(0.48);

    // Failed 90-bar candle fetch must not cause pending 45-row price request to return null
    const hpReq = ipc.fetchHistoricalPrices("MSFT", 45, true);
    const candleFail = ipc.fetchHistoricalCandles("MSFT", "1D", 90, true);
    expect(rpcSpy).toHaveBeenCalledWith("get_historical_prices", { ticker: "MSFT", count: 90, interval: "1d" });
    expect(await candleFail).toBeNull();
    resolveHp45({
      jsonrpc: "2.0",
      id: 3,
      result: [
        { date: "2026-11-12", open: 400, high: 405, low: 398, close: 402, volume: 1000, return_1d: 0.5 },
      ] as any,
    });
    const hpRes = await hpReq;
    expect(hpRes?.length).toBe(1);
    expect(ipc.getHistoricalPrices("MSFT", 45).length).toBe(1);

    // Count-scoped candle TTL keeps 2-bar and 1-bar caches independent
    const c2 = await ipc.fetchHistoricalCandles("MSFT", "1D", 2, true);
    expect(c2?.length).toBe(1);

    // Untimestamped tick must NOT set receipt-time watermark blocking delayed source-timestamped quote;
    // price-less stream tick must be ignored cleanly; stale RPC tick must not advance TTL;
    // incomplete signal frame with ticker passes through for UNAVAILABLE UI rendering.
    const internalAny = ipc as unknown as {
      handleInboundMessage: (payload: Record<string, unknown>) => void;
    };
    const delayedFeedMs = Date.now() - 14 * 60 * 1000;
    internalAny.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: {
        TSLA: { price: 250.0 },
        BADTICK: { volume: 999, timestamp_ms: Date.now() + 999_999 },
      },
    });
    expect(ipc.getTick("TSLA")?.price).toBe(250.0);
    expect(ipc.getTick("BADTICK")).toBeNull();

    internalAny.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: { TSLA: { price: 251.5, timestamp_ms: delayedFeedMs } },
    });
    expect(ipc.getTick("TSLA")?.price).toBe(251.5);

    // Stale RPC get_tick older than watermark must neither overwrite nor bump 5s TTL
    rpcSpy.mockImplementation((method) => {
      if (method === "get_tick") {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 50,
          result: { ticker: "TSLA", price: 199.0, timestamp_ms: delayedFeedMs - 10_000 } as any,
        });
      }
      if (method === "get_signal") {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 51,
          result: { ticker: "NVDA", horizon_days: 10 } as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    const staleTickRes = await ipc.fetchTick("TSLA", true);
    expect(staleTickRes?.price).toBe(251.5);
    const getTickCallsBeforeRetry = rpcSpy.mock.calls.filter(([m]) => m === "get_tick").length;
    await ipc.fetchTick("TSLA", false);
    const getTickCallsAfterRetry = rpcSpy.mock.calls.filter(([m]) => m === "get_tick").length;
    expect(getTickCallsAfterRetry).toBe(getTickCallsBeforeRetry + 1);

    const incompleteSig = await ipc.fetchSignal("NVDA", true);
    expect(incompleteSig?.ticker).toBe("NVDA");
    expect(ipc.getSignal("NVDA")?.ticker).toBe("NVDA");

    // Once a complete stream signal exists, a degraded ticker-only RPC must NOT overwrite it
    internalAny.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      signals: {
        NVDA: {
          ticker: "NVDA",
          execution_recommendation: { action: "BUY", l1_normalized_portfolio_allocation_pct: 5.0 },
        },
      },
    });
    const afterPartial = await ipc.fetchSignal("NVDA", true);
    expect(afterPartial?.execution_recommendation?.action).toBe("BUY");
    expect(ipc.getSignal("NVDA")?.execution_recommendation?.action).toBe("BUY");

    // Fetching smaller 30-row price history must NOT shrink 90-row shared history retrieval
    rpcSpy.mockImplementation((method, params) => {
      if (method === "get_historical_prices") {
        const c = Number(params?.count ?? 30);
        const rows = Array.from({ length: c === 90 ? 3 : 1 }, (_, i) => ({
          date: `2026-11-${18 - i}`,
          open: 150,
          high: 152,
          low: 149,
          close: 151,
          volume: 1000,
          return_1d: 0.2,
        }));
        return Promise.resolve({ jsonrpc: "2.0", id: 70, result: rows as any });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    await ipc.fetchHistoricalPrices("GOOGL", 90, true);
    await ipc.fetchHistoricalPrices("GOOGL", 30, true);
    expect(ipc.getHistoricalPrices("GOOGL", 90).length).toBe(3);

    // Count-scoped candle timestamp matches the count-specific request
    await ipc.fetchHistoricalCandles("GOOGL", "1D", 90, true);
    expect(ipc.getCachedHistoricalCandlesFetchedAt("GOOGL", "1d", 90)).not.toBeNull();

    // #14: Newer 90-row shared history beats older 45-row exact snapshot in getHistoricalPrices
    rpcSpy.mockImplementation((method, params) => {
      if (method === "get_historical_prices") {
        const c = Number(params?.count ?? 45);
        if (c === 45) {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 71,
            result: Array.from({ length: 45 }, (_, i) => ({
              date: `2026-10-${String(28 - (i % 28)).padStart(2, "0")}`,
              open: 100, high: 101, low: 99, close: 100, volume: 1000,
              overnight_return: 0, intraday_return: 0, total_return: 0,
            })) as any,
          });
        }
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 72,
          result: Array.from({ length: 90 }, (_, i) => ({
            date: i === 0 ? "2026-11-19" : `2026-11-${String(Math.max(1, 18 - (i % 18))).padStart(2, "0")}`,
            open: 110, high: 111, low: 109, close: 110, volume: 1000,
            overnight_return: 0, intraday_return: 0, total_return: 0,
          })) as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    await ipc.fetchHistoricalPrices("ORCL", 45, true);
    await ipc.fetchHistoricalPrices("ORCL", 90, true);
    const orcl45 = ipc.getHistoricalPrices("ORCL", 45);
    expect(orcl45.length).toBe(45);
    expect(orcl45[0].date).toBe("2026-11-19");

    // #15 & #20: Partial mismatched-ticker signal rejected; UNREADY without execution_recommendation replaces cached BUY
    rpcSpy.mockImplementation((method) => {
      if (method === "get_signal") {
        return Promise.resolve({ jsonrpc: "2.0", id: 73, result: { ticker: "MSFT" } as any });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    expect(await ipc.fetchSignal("META", true)).toBeNull();
    expect(ipc.getSignal("META")).toBeNull();

    internalAny.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      signals: {
        META: { ticker: "META", winning_engine: "LIGHTGBM_105", execution_mode: "LONG_ONLY", execution_recommendation: { action: "BUY" } },
      },
    });
    expect(ipc.getSignal("META")?.execution_recommendation?.action).toBe("BUY");
    rpcSpy.mockImplementation((method) => {
      if (method === "get_signal") {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 74,
          result: { ticker: "META", winning_engine: "NONE", execution_mode: "UNREADY" } as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    const unreadyMeta = await ipc.fetchSignal("META", true);
    expect(unreadyMeta?.winning_engine).toBe("NONE");
    expect(ipc.getSignal("META")?.execution_mode).toBe("UNREADY");

    // #16 & #18: No-op 30-row response finishing before pending 120-row must NOT advance hp committedWriteGen or suppress exact emit
    let resolve120!: (v: any) => void;
    let resolve30!: (v: any) => void;
    rpcSpy.mockImplementation((method, params) => {
      if (method === "get_historical_prices") {
        if (params?.count === 120) return new Promise((res) => { resolve120 = res; });
        if (params?.count === 30) return new Promise((res) => { resolve30 = res; });
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 75,
          result: Array.from({ length: 90 }, (_, i) => ({
            date: `2026-11-${String(Math.max(1, 18 - (i % 18))).padStart(2, "0")}`,
            open: 100, high: 101, low: 99, close: 100, volume: 1000,
            overnight_return: 0, intraday_return: 0, total_return: 0,
          })) as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    await ipc.fetchHistoricalPrices("AMD", 90, true);
    const p120 = ipc.fetchHistoricalPrices("AMD", 120, true);
    const p30 = ipc.fetchHistoricalPrices("AMD", 30, true);
    let exactFrames = 0;
    const unsubFrames = ipc.subscribe(() => { exactFrames += 1; });
    const countBeforeP30 = exactFrames;
    resolve30({
      jsonrpc: "2.0",
      id: 76,
      result: Array.from({ length: 30 }, (_, i) => ({
        date: `2026-11-${String(Math.max(1, 18 - (i % 18))).padStart(2, "0")}`,
        open: 100, high: 101, low: 99, close: 100, volume: 1000,
        overnight_return: 0, intraday_return: 0, total_return: 0,
      })),
    });
    await p30;
    const countAfterP30 = exactFrames;
    expect(countAfterP30).toBeGreaterThan(countBeforeP30);
    resolve120({
      jsonrpc: "2.0",
      id: 77,
      result: Array.from({ length: 120 }, (_, i) => ({
        date: `2026-11-${String(Math.max(1, 18 - (i % 18))).padStart(2, "0")}`,
        open: 100, high: 101, low: 99, close: 100, volume: 1000,
        overnight_return: 0, intraday_return: 0, total_return: 0,
      })),
    });
    await p120;
    unsubFrames();
    expect(ipc.historicalPrices.get("AMD")?.length).toBe(120);
    expect(exactFrames).toBeGreaterThan(countAfterP30);

    // #24: 30-bar candle cache must NOT return a FetchedAt timestamp for a 90-bar lookup;
    // Loop-2 #13 & #18: 90-bar snapshot remains reusable by 60-bar read after a 30-bar fetch, and unstamped rows omit SnapshotMs
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1795000900000);
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices") {
          const c = Number(params?.count ?? 30);
          const hasStamp = c === 90 || c === 30;
          const rows = Array.from({ length: c === 90 ? 90 : 30 }, (_, i) => ({
            date: new Date(Date.UTC(2026, 10, 19 - i)).toISOString().slice(0, 10),
            open: 100,
            high: 101,
            low: 99,
            close: c === 90 ? 105 : 100,
            volume: 1000,
            ...(hasStamp ? { observation_timestamp_ms: c === 90 ? 1795000100000 : 1795000000000 } : {}),
          }));
          if (c === 30) rows[0].date = "2026-11-18";
          return Promise.resolve({ jsonrpc: "2.0", id: 78, result: rows as any });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalCandles("INTC", "1D", 90, true);
      await ipc.fetchHistoricalCandles("INTC", "1D", 30, true);
      expect(ipc.getCachedHistoricalCandles("INTC", "1D", 60)?.length).toBe(60);
      expect(ipc.getCachedHistoricalCandlesSnapshotMs("INTC", "1D", 60)).toBe(1795000100000);
    } finally {
      vi.useRealTimers();
    }

    rpcSpy.mockImplementation((method) => {
      if (method === "get_historical_prices") {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 780,
          result: Array.from({ length: 30 }, (_, i) => ({
            date: `2026-11-${String(Math.max(1, 18 - (i % 18))).padStart(2, "0")}`,
            open: 100, high: 101, low: 99, close: 100, volume: 1000,
          })) as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    await ipc.fetchHistoricalCandles("UNST", "1D", 30, true);
    expect(ipc.getCachedHistoricalCandles("UNST", "1D", 90)).toBeNull();
    expect(ipc.getCachedHistoricalCandlesFetchedAt("UNST", "1D", 90)).toBeNull();
    expect(ipc.getCachedHistoricalCandlesSnapshotMs("UNST", "1D", 30)).toBeNull();

    // Loop-2 #20 & #21: Same-millisecond equal-date partial & sufficient commits resolve to later committed close
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1795000900000);
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices") {
          const c = Number(params?.count ?? 45);
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 781,
            result: Array.from({ length: 20 }, (_, i) => ({
              date: `2026-11-${String(Math.max(1, 18 - i)).padStart(2, "0")}`,
              open: 100, high: 101, low: 99, close: c === 90 ? 222 : 111, volume: 1000,
              overnight_return: 0, intraday_return: 0, total_return: 0,
              ...(c === 90 ? { observation_timestamp_ms: 1795000200000 } : { observation_timestamp_ms: 1795000100000 }),
            })) as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalPrices("MU", 45, true);
      await ipc.fetchHistoricalPrices("MU", 90, true);
      expect(ipc.getHistoricalPrices("MU", 45)[0].close).toBe(222);

      // Equal observation_timestamp_ms in same ms also deterministically prefers later commit
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices") {
          const c = Number(params?.count ?? 45);
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 782,
            result: Array.from({ length: 45 }, (_, i) => ({
              date: `2026-10-${String(28 - (i % 28)).padStart(2, "0")}`,
              open: 100, high: 101, low: 99, close: c === 90 ? 333 : 111, volume: 1000,
              overnight_return: 0, intraday_return: 0, total_return: 0,
              observation_timestamp_ms: 1795000100000,
            })) as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalPrices("QCOM", 45, true);
      await ipc.fetchHistoricalPrices("QCOM", 90, true);
      expect(ipc.getHistoricalPrices("QCOM", 45)[0].close).toBe(333);
    } finally {
      vi.useRealTimers();
    }

    // #25: Untimestamped get_tick response must NOT overwrite a timestamped stream quote
    internalAny.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: { IBM: { ticker: "IBM", price: 105.0, observation_timestamp_ms: 1795000500000 } },
    });
    rpcSpy.mockImplementation((method) => {
      if (method === "get_tick") {
        return Promise.resolve({ jsonrpc: "2.0", id: 79, result: { ticker: "IBM", price: 100.0 } as any });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    const ibmAfter = await ipc.fetchTick("IBM", true);
    expect(ibmAfter?.price).toBe(105.0);
    expect(ipc.getTick("IBM")?.price).toBe(105.0);

    rpcSpy.mockRestore();
  });

  it("blocks out-of-range timestamps, boolean prices, delayed RPC over stream frames, and preserves daily candle metadata & rows", async () => {
    const internal = ipc as unknown as {
      ws: { readyState: number } | null;
      connectionState: string;
      handleInboundMessage: (payload: Record<string, unknown>) => void;
    };
    (globalThis as any).WebSocket ??= { OPEN: 1 };
    internal.ws = { readyState: (globalThis as any).WebSocket.OPEN ?? 1 };
    internal.connectionState = "CONNECTED";

    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 18, 16, 0, 0));
    const rpcSpy = vi.spyOn(ipc, "executeJsonRpc").mockImplementation(() =>
      Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any })
    );
    try {
      // 1. Out-of-range observation_timestamp_ms (1e20) & boolean price rejected before poisoning watermark; subsequent valid quote advances cache
      internal.handleInboundMessage({
        type: "CONFLATED_STREAM_FRAME",
        ticks: {
          TSM: { ticker: "TSM", price: 180.0, observation_timestamp_ms: 1e20 },
          BOOLPX: { ticker: "BOOLPX", price: true as any, observation_timestamp_ms: 1795000100000 },
        },
      });
      expect(ipc.getTick("TSM")).toBeNull();
      expect(ipc.getTick("BOOLPX")).toBeNull();

      internal.handleInboundMessage({
        type: "CONFLATED_STREAM_FRAME",
        ticks: { TSM: { ticker: "TSM", price: 182.5, observation_timestamp_ms: 1795000200000 } },
      });
      expect(ipc.getTick("TSM")?.price).toBe(182.5);

      rpcSpy.mockImplementation((method) => {
        if (method === "get_tick") {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 801,
            result: { ticker: "TSM", price: true as any, timestamp_ms: 1795000300000 } as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
    expect(await ipc.fetchTick("TSM", true)).toBeNull();
    expect(ipc.getTick("TSM")?.price).toBe(182.5);

    // 2. Delayed UNREADY signal RPC and delayed macro_regime RPC must NOT overwrite newer stream frames
    let resolveDelayedSig!: (v: any) => void;
    let resolveDelayedRegime!: (v: any) => void;
    rpcSpy.mockImplementation((method) => {
      if (method === "get_signal") {
        return new Promise((res) => { resolveDelayedSig = res; });
      }
      if (method === "get_macro_regime") {
        return new Promise((res) => { resolveDelayedRegime = res; });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });

    const sigReq = ipc.fetchSignal("AVGO", true);
    const regReq = ipc.fetchMacroRegime(true);

    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      signals: {
        AVGO: {
          ticker: "AVGO",
          winning_engine: "LIGHTGBM_105",
          execution_mode: "LONG_ONLY",
          execution_recommendation: { action: "BUY", l1_normalized_portfolio_allocation_pct: 6.0 },
        },
      },
      macro_regime: {
        available: true,
        current_state: "HIGH_VOLATILITY",
        state_index: 2,
        kappa: 0.25,
        filtered_probabilities: { low_volatility: 0.1, medium_volatility: 0.2, high_volatility: 0.7 },
      },
    });

    resolveDelayedSig({
      jsonrpc: "2.0",
      id: 802,
      result: { ticker: "AVGO", winning_engine: "NONE", execution_mode: "UNREADY" } as any,
    });
    resolveDelayedRegime({
      jsonrpc: "2.0",
      id: 803,
      result: {
        available: true,
        current_state: "LOW_VOLATILITY",
        state_index: 0,
        kappa: 0.5,
        filtered_probabilities: { low_volatility: 0.85, medium_volatility: 0.1, high_volatility: 0.05 },
      } as any,
    });

    await sigReq;
    await regReq;
    expect(ipc.getSignal("AVGO")?.execution_recommendation?.action).toBe("BUY");
    expect(ipc.getMacroRegime()?.filtered_probabilities?.high_volatility).toBe(0.7);

    // 3. 90-row daily candle request finishing after 20-row request still supplies 45 daily rows + paired snapshot metadata
    let resolveCandle90!: (v: any) => void;
    let resolveCandle20!: (v: any) => void;
    rpcSpy.mockImplementation((method, params) => {
      if (method === "get_historical_prices" && params?.count === 90) {
        return new Promise((res) => { resolveCandle90 = res; });
      }
      if (method === "get_historical_prices" && params?.count === 20) {
        return new Promise((res) => { resolveCandle20 = res; });
      }
      if (method === "get_historical_prices" && params?.count === 180) {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 806,
          result: Array.from({ length: 180 }, (_, i) => ({
            date: new Date(Date.UTC(2026, 5, 20) - i * 86400_000).toISOString().slice(0, 10),
            open: 100, high: 102, low: 99, close: 101, volume: 1000,
            observation_timestamp_ms: 1795000120000,
          })) as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });

    const p90Cand = ipc.fetchHistoricalCandles("CRM", "1D", 90, true);
    const p20Cand = ipc.fetchHistoricalCandles("CRM", "1D", 20, true);
    resolveCandle20({
      jsonrpc: "2.0",
      id: 804,
      result: Array.from({ length: 20 }, (_, i) => ({
        date: `2026-06-${String(20 - i).padStart(2, "0")}`,
        open: 100, high: 101, low: 99, close: 100, volume: 1000,
        overnight_return: 0, intraday_return: 0, total_return: 0,
        observation_timestamp_ms: 1795000100000,
      })),
    });
    await p20Cand;

    resolveCandle90({
      jsonrpc: "2.0",
      id: 805,
      result: Array.from({ length: 90 }, (_, i) => ({
        date: new Date(Date.UTC(2026, 5, 20) - i * 86400_000).toISOString().slice(0, 10),
        open: 100, high: 101, low: 99, close: 105, volume: 1000,
        overnight_return: 0, intraday_return: 0, total_return: 0,
        observation_timestamp_ms: 1795000100000,
      })),
    });
    const crm90Bars = await p90Cand;
    expect(ipc.getHistoricalPrices("CRM", 45).length).toBe(45);

    // Fetch 180-bar snapshot (obs=120) and verify crm90Bars metadata remains bound to its own obs=100
    await ipc.fetchHistoricalCandles("CRM", "1D", 180, true);
    expect(ipc.getCandleSnapshotMetadata(crm90Bars).snapshotMs).toBe(1795000100000);
    expect(ipc.getCachedHistoricalCandlesSnapshot("CRM", "1D", 90)?.snapshotMs).toBe(1795000120000);

    // 4. Implausible +1 day future observation timestamp must NOT poison watermark; valid normal quote still advances
    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: { FUT: { ticker: "FUT", price: 500.0, observation_timestamp_ms: Date.now() + 86_400_000 } },
    });
    expect(ipc.getTick("FUT")).toBeNull();
    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: { FUT: { ticker: "FUT", price: 210.0, observation_timestamp_ms: 1795000100000 } },
    });
    expect(ipc.getTick("FUT")?.price).toBe(210.0);

    // 5. Sequential completion of overlapping forced RPCs (A completes before B) updates cache to B;
    // intervening stream frame rejects stale RPC without renewing TTL
    let resolveRpcA!: (v: any) => void;
    let resolveRpcB!: (v: any) => void;
    let sigCallIdx = 0;
    rpcSpy.mockImplementation((method) => {
      if (method === "get_signal") {
        sigCallIdx += 1;
        if (sigCallIdx === 1) return new Promise((res) => { resolveRpcA = res; });
        if (sigCallIdx === 2) return new Promise((res) => { resolveRpcB = res; });
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 903,
          result: { ticker: "SNOW", winning_engine: "LIGHTGBM_105", execution_mode: "LONG_ONLY", execution_recommendation: { action: "HOLD", l1_normalized_portfolio_allocation_pct: 0.0 } } as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });

    const sigA = ipc.fetchSignal("SNOW", true);
    const sigB = ipc.fetchSignal("SNOW", true);
    resolveRpcA({
      jsonrpc: "2.0",
      id: 901,
      result: { ticker: "SNOW", winning_engine: "LIGHTGBM_105", execution_mode: "LONG_ONLY", execution_recommendation: { action: "HOLD", l1_normalized_portfolio_allocation_pct: 0.0 } } as any,
    });
    await sigA;
    resolveRpcB({
      jsonrpc: "2.0",
      id: 902,
      result: { ticker: "SNOW", winning_engine: "LIGHTGBM_105", execution_mode: "LONG_ONLY", execution_recommendation: { action: "BUY", l1_normalized_portfolio_allocation_pct: 4.5 } } as any,
    });
    await sigB;
    expect(ipc.getSignal("SNOW")?.execution_recommendation?.action).toBe("BUY");

    // Now test intervening stream frame rejects stale RPC without renewing TTL
    let resolveDelayedPltr!: (v: any) => void;
    let pltrCalls = 0;
    rpcSpy.mockImplementation((method) => {
      if (method === "get_signal") {
        pltrCalls += 1;
        if (pltrCalls === 1) return new Promise((res) => { resolveDelayedPltr = res; });
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 905,
          result: { ticker: "PLTR", winning_engine: "LIGHTGBM_105", execution_mode: "LONG_ONLY", execution_recommendation: { action: "HOLD", l1_normalized_portfolio_allocation_pct: 0.0 } } as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    const reqPltr1 = ipc.fetchSignal("PLTR", true);
    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      signals: { PLTR: { ticker: "PLTR", winning_engine: "LIGHTGBM_105", execution_mode: "LONG_ONLY", execution_recommendation: { action: "BUY", l1_normalized_portfolio_allocation_pct: 3.0 } } },
    });
    resolveDelayedPltr({
      jsonrpc: "2.0",
      id: 904,
      result: { ticker: "PLTR", winning_engine: "NONE", execution_mode: "UNREADY" } as any,
    });
    await reqPltr1;
    expect(ipc.getSignal("PLTR")?.execution_recommendation?.action).toBe("BUY");
    // Rejected stale RPC must NOT have set fetchTimestamps TTL -> non-forced retry still issues RPC
    await ipc.fetchSignal("PLTR", false);
    expect(pltrCalls).toBe(2);

    // 6. Task-4376 / 4443 regressions: delayed equal-obs RPC vs stream (plus zero subscriber emit),
    //    timestamp-less intervening stream tick vs delayed RPC, reconnect watermark reset,
    //    partial 1-bar refresh vs sufficient 90-bar lookback, duplicate-bar serverObsMs, hpGen ordering,
    //    and raw 10:29 obs / 10:31 emit normalization into 09:30 hourly bar
    const emittedSnow: number[] = [];
    const unsubSnow = ipc.subscribe((f) => {
      if (f.ticks?.SNOW) emittedSnow.push(f.ticks.SNOW.price);
    });
    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: { SNOW: { ticker: "SNOW", price: 125.0, observation_timestamp_ms: 1795000500000 } },
    });
    rpcSpy.mockImplementation((method) => {
      if (method === "get_tick") {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 910,
          result: { ticker: "SNOW", price: 120.0, observation_timestamp_ms: 1795000500000 } as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    const snowAfterRpc = await ipc.fetchTick("SNOW", true);
    unsubSnow();
    expect(snowAfterRpc?.price).toBe(125.0);
    expect(ipc.getTick("SNOW")?.price).toBe(125.0);
    expect(emittedSnow).toEqual([125.0]);

    // Timestamp-less intervening stream tick ($125) must not be overwritten by delayed RPC ($120)
    let resolveDelayedNoTs!: (v: any) => void;
    rpcSpy.mockImplementation((method) => {
      if (method === "get_tick") {
        return new Promise((res) => { resolveDelayedNoTs = res; });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    const reqNoTs = ipc.fetchTick("TIMELESS", true);
    const beforeStreamMs = Date.now();
    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: { TIMELESS: { ticker: "TIMELESS", price: 125.0 } },
    });
    resolveDelayedNoTs({
      jsonrpc: "2.0",
      id: 915,
      result: { ticker: "TIMELESS", price: 120.0, timestamp_ms: beforeStreamMs - 5_000 } as any,
    });
    const resNoTs = await reqNoTs;
    expect(resNoTs?.price).toBe(125.0);
    expect(ipc.getTick("TIMELESS")?.price).toBe(125.0);

    // Duplicate-date bar retains observation_timestamp_ms from retained first row after reversal
    rpcSpy.mockImplementation((method, params) => {
      if (method === "get_historical_prices" && params?.count === 30) {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 916,
          result: [
            { date: "2026-06-22", open: 102, high: 103, low: 101, close: 102, volume: 1000, observation_timestamp_ms: 1795000888000 },
            { date: "2026-06-22", open: 100, high: 101, low: 99, close: 100.5, volume: 900, observation_timestamp_ms: 1795000100000 },
          ] as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    const dupBars = await ipc.fetchHistoricalCandles("DUPBAR", "1D", 30, true);
    expect(dupBars?.[0].close).toBe(100.5);
    expect(ipc.getCachedHistoricalCandlesSnapshotMs("DUPBAR", "1D", 30)).toBe(1795000100000);

    // Raw stream quote observed at 10:29 ET & emitted at 10:31 ET merges into 09:30 ET hourly bar
    const obs1029EstMs = Date.UTC(2026, 10, 18, 15, 29, 0);
    const emit1031EstMs = Date.UTC(2026, 10, 18, 15, 31, 0);
    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: {
        HOURTEST: {
          ticker: "HOURTEST",
          price: 102,
          date: "2026-11-18",
          timestamp_ms: emit1031EstMs,
          observation_timestamp_ms: obs1029EstMs,
        },
      },
    });
    const bar0930 = Date.UTC(2026, 10, 18, 14, 30, 0) / 1000;
    const mergedHour = mergeLiveTickIntoBars(
      [{ time: bar0930, open: 100, high: 101, low: 99, close: 100, volume: 1000 }],
      ipc.getTick("HOURTEST"),
      "1H"
    );
    expect(mergedHour).toHaveLength(1);
    expect(mergedHour[0].time).toBe(bar0930);
    expect(mergedHour[0].close).toBe(102);

    // Reconnect clears prior session watermark so pre-reconnect in-flight RPCs cannot re-seed watermarks against timestamp-free quotes
    let resPreReconnRpc!: (v: any) => void;
    rpcSpy.mockImplementationOnce(() => new Promise((res) => { resPreReconnRpc = res; }));
    const preReconnRpc = ipc.fetchTick("RECONN", true);
    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: { RECONN: { ticker: "RECONN", price: 50.0, observation_timestamp_ms: 1795000500000 } },
    });
    internal.handleInboundMessage({ type: "CONNECTION_ESTABLISHED" });
    resPreReconnRpc({
      jsonrpc: "2.0",
      id: 910,
      result: { ticker: "RECONN", price: 49.0, observation_timestamp_ms: 1795000600000 },
    });
    await expect(preReconnRpc).resolves.toMatchObject({ price: 50.0 });
    internal.handleInboundMessage({
      type: "CONFLATED_STREAM_FRAME",
      ticks: { RECONN: { ticker: "RECONN", price: 52.0 } },
    });
    expect(ipc.getTick("RECONN")?.price).toBe(52.0);

    // 90-bar snapshot preserves sufficient lookback over 1-bar partial refresh & binds serverObsMs to newest row
    rpcSpy.mockImplementation((method, params) => {
      if (method === "get_historical_prices" && params?.count === 120) {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 911,
          result: Array.from({ length: 120 }, (_, i) => ({
            date: new Date(Date.UTC(2026, 5, 20) - i * 86400_000).toISOString().slice(0, 10),
            open: 100, high: 102, low: 99, close: 101, volume: 1000,
            observation_timestamp_ms: i === 5 ? 1795000999000 : 1795000100000,
          })) as any,
        });
      }
      if (method === "get_historical_prices" && params?.count === 90) {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 912,
          result: [{ date: "2026-06-21", open: 102, high: 103, low: 101, close: 102.5, volume: 1000 }] as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    await ipc.fetchHistoricalCandles("PART", "1D", 120, true);
    expect(ipc.getCachedHistoricalCandlesSnapshotMs("PART", "1D", 120)).toBe(1795000100000);
    await ipc.fetchHistoricalCandles("PART", "1D", 90, true);
    expect(ipc.getCachedHistoricalCandles("PART", "1D", 90)?.length).toBe(90);

    // Out-of-order unstamped getHistoricalPrices prefers later-initiated request generation (30-row) over late-completing 90-row
    let resRace90!: (v: any) => void;
    let resRace30!: (v: any) => void;
    rpcSpy.mockImplementation((method, params) => {
      if (method === "get_historical_prices" && params?.count === 90) {
        return new Promise((res) => { resRace90 = res; });
      }
      if (method === "get_historical_prices" && params?.count === 30) {
        return new Promise((res) => { resRace30 = res; });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });
    const race90 = ipc.fetchHistoricalPrices("RACE", 90, true);
    const race30 = ipc.fetchHistoricalPrices("RACE", 30, true);
    resRace30({
      jsonrpc: "2.0",
      id: 913,
      result: Array.from({ length: 30 }, (_, i) => ({
        date: `2026-11-${String(30 - i).padStart(2, "0")}`,
        open: 105, high: 106, low: 104, close: 105, volume: 1000,
        overnight_return: 0, intraday_return: 0, total_return: 0,
      })),
    });
    await race30;
    resRace90({
      jsonrpc: "2.0",
      id: 914,
      result: Array.from({ length: 90 }, (_, i) => ({
        date: new Date(Date.UTC(2026, 10, 30) - i * 86400_000).toISOString().slice(0, 10),
        open: 100, high: 101, low: 99, close: 100, volume: 1000,
        overnight_return: 0, intraday_return: 0, total_return: 0,
      })),
    });
    await race90;
      expect(ipc.getHistoricalPrices("RACE", 30)[0].close).toBe(105);
      expect(ipc.getHistoricalPrices("RACE", 90).length).toBe(90);

      // 7. Task-4511 regressions: TTL hit after newer candle write, missing signal ticker normalization, and older candle rollback guard
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices" && params?.count === 45) {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 920,
            result: [{ date: "2026-06-01", open: 90, high: 91, low: 89, close: 90, volume: 100 }] as any,
          });
        }
        if (method === "get_historical_prices" && params?.count === 90) {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 921,
            result: Array.from({ length: 90 }, (_, i) => ({
              date: new Date(Date.UTC(2026, 5, 2) - i * 86400_000).toISOString().slice(0, 10),
              open: 95, high: 96, low: 94, close: 95, volume: 100,
              observation_timestamp_ms: 1795000200000,
            })) as any,
          });
        }
        if (method === "get_signal") {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 922,
            result: {
              winning_engine: "LIGHTGBM",
              execution_mode: "LONG_ONLY",
              execution_recommendation: { action: "BUY", conviction_tier: "HIGH", l1_normalized_portfolio_allocation_pct: 4.5 },
            } as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalPrices("TTLNEW", 45, true);
      await ipc.fetchHistoricalCandles("TTLNEW", "1D", 90, true);
      const hpCallsBeforeTtl = rpcSpy.mock.calls.filter(([m]) => m === "get_historical_prices").length;
      const ttlHit45 = await ipc.fetchHistoricalPrices("TTLNEW", 45, false);
      expect(rpcSpy.mock.calls.filter(([m]) => m === "get_historical_prices").length).toBe(hpCallsBeforeTtl);
      expect(ttlHit45?.[0].date).toBe("2026-06-02");
      expect(ipc.getHistoricalPrices("TTLNEW", 45)[0].date).toBe("2026-06-02");

      const noTickerSig = await ipc.fetchSignal("OMITTK", true);
      expect(noTickerSig?.ticker).toBe("OMITTK");
      expect(ipc.getSignal("OMITTK")?.ticker).toBe("OMITTK");

      // Older observation on same countKey must not overwrite fresher snapshot
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices" && params?.count === 30) {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 923,
            result: [
              { date: "2026-06-22", open: 99, high: 99, low: 99, close: 99, volume: 100, observation_timestamp_ms: 1795000050000 },
            ] as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalCandles("DUPBAR", "1D", 30, true);
      expect(ipc.getCachedHistoricalCandlesSnapshot("DUPBAR", "1D", 30)?.snapshotMs).toBe(1795000100000);
      expect(ipc.getCachedHistoricalCandlesSnapshot("DUPBAR", "1D", 30)?.bars[0].close).toBe(100.5);

      // Observed snapshotMs beats unstamped higher-fetchedAt snapshot on identical tail bar date
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices" && params?.count === 90) {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 924,
            result: Array.from({ length: 90 }, (_, i) => ({
              date: new Date(Date.UTC(2026, 5, 25) - i * 86400_000).toISOString().slice(0, 10),
              open: 200, high: 201, low: 199, close: 200, volume: 1000,
              observation_timestamp_ms: 1795000100000,
            })) as any,
          });
        }
        if (method === "get_historical_prices" && params?.count === 30) {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 925,
            result: Array.from({ length: 30 }, (_, i) => ({
              date: new Date(Date.UTC(2026, 5, 25) - i * 86400_000).toISOString().slice(0, 10),
              open: 199, high: 200, low: 198, close: 199, volume: 1000,
            })) as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalCandles("OBSWIN", "1D", 90, true);
      vi.advanceTimersByTime(10_000);
      await ipc.fetchHistoricalCandles("OBSWIN", "1D", 30, true);
      const obswinSnap = ipc.getCachedHistoricalCandlesSnapshot("OBSWIN", "1D", 30);
      expect(obswinSnap?.snapshotMs).toBe(1795000100000);
      expect(obswinSnap?.bars[obswinSnap.bars.length - 1].close).toBe(200);

      // Nonpositive counts never slice full candle or price cache
      expect(ipc.getCachedHistoricalCandles("OBSWIN", "1D", 0)).toBeNull();
      expect(ipc.getCachedHistoricalCandlesSnapshot("OBSWIN", "1D", -1)).toBeNull();
      expect(ipc.getHistoricalPrices("ORCL", 0)).toEqual([]);

      // 30-bar candle RPC at T1 must NOT move chart backward when 90-bar T2 snapshot is cached (#23)
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices" && params?.count === 90) {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 926,
            result: Array.from({ length: 90 }, (_, i) => ({
              date: new Date(Date.UTC(2026, 5, 25) - i * 86400_000).toISOString().slice(0, 10),
              open: 200, high: 201, low: 199, close: 200, volume: 1000,
              observation_timestamp_ms: 1795000200000,
            })) as any,
          });
        }
        if (method === "get_historical_prices" && params?.count === 30) {
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 927,
            result: Array.from({ length: 30 }, (_, i) => ({
              date: new Date(Date.UTC(2026, 5, 25) - i * 86400_000).toISOString().slice(0, 10),
              open: 150, high: 151, low: 149, close: 150, volume: 1000,
              observation_timestamp_ms: 1795000100000,
            })) as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalCandles("BCKW", "1D", 90, true);
      const bckw30 = await ipc.fetchHistoricalCandles("BCKW", "1D", 30, true);
      expect(bckw30?.[bckw30.length - 1].close).toBe(200);
      expect(ipc.getCachedHistoricalCandlesSnapshot("BCKW", "1D", 30)?.snapshotMs).toBe(1795000200000);

      // Older observation in fetchHistoricalPrices refresh must NOT overwrite fresher snapshot (#18)
      let hpCallIdx = 0;
      rpcSpy.mockImplementation((method) => {
        if (method === "get_historical_prices") {
          hpCallIdx += 1;
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 928 + hpCallIdx,
            result: [
              {
                date: "2026-11-19",
                open: 300, high: 305, low: 295,
                close: hpCallIdx === 1 ? 300 : 250,
                volume: 1000,
                observation_timestamp_ms: hpCallIdx === 1 ? 1795000200000 : 1795000100000,
              },
            ] as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalPrices("HPOLD", 45, true);
      const hpStaleRes = await ipc.fetchHistoricalPrices("HPOLD", 45, true);
      expect(hpStaleRes?.[0].close).toBe(300);
      expect(ipc.getHistoricalPrices("HPOLD", 45)[0].close).toBe(300);
      expect(ipc.historicalPrices.get("HPOLD")?.[0].close).toBe(300);

      // Pre-reconnect candle/price RPCs must return null when cache is empty and sessionEpoch advances (#21)
      let resStaleCandle!: (v: any) => void;
      let resStalePrice!: (v: any) => void;
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices" && params?.count === 90) {
          return new Promise((res) => { resStaleCandle = res; });
        }
        if (method === "get_historical_prices" && params?.count === 45) {
          return new Promise((res) => { resStalePrice = res; });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      const pStaleCandle = ipc.fetchHistoricalCandles("STALEC", "1D", 90, true);
      const pStalePrice = ipc.fetchHistoricalPrices("STALEP", 45, true);
      internal.handleInboundMessage({ type: "CONNECTION_ESTABLISHED" });
      resStaleCandle({
        jsonrpc: "2.0",
        id: 930,
        result: [{ date: "2026-11-19", open: 10, high: 11, low: 9, close: 10, volume: 100 }] as any,
      });
      resStalePrice({
        jsonrpc: "2.0",
        id: 931,
        result: [{ date: "2026-11-19", open: 20, high: 21, low: 19, close: 20, volume: 100 }] as any,
      });
      await expect(pStaleCandle).resolves.toBeNull();
      await expect(pStalePrice).resolves.toBeNull();
      expect(ipc.getCachedHistoricalCandles("STALEC", "1D", 90)).toBeNull();
      expect(ipc.getHistoricalPrices("STALEP", 45)).toEqual([]);

      // Reconnect must NOT reuse an in-flight pre-reconnect promise on subsequent non-forced fetch (#21)
      let resOldEmpty!: (v: any) => void;
      let resNewEmpty!: (v: any) => void;
      let emptyReqCall = 0;
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices" && params?.count === 90) {
          emptyReqCall += 1;
          return emptyReqCall === 1
            ? new Promise((res) => { resOldEmpty = res; })
            : new Promise((res) => { resNewEmpty = res; });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      const pOldEmpty = ipc.fetchHistoricalCandles("RELOAD", "1D", 90, false);
      internal.handleInboundMessage({ type: "CONNECTION_ESTABLISHED" });
      const pNewEmpty = ipc.fetchHistoricalCandles("RELOAD", "1D", 90, false);
      expect(emptyReqCall).toBe(2);
      resOldEmpty({
        jsonrpc: "2.0",
        id: 932,
        result: [{ date: "2026-11-18", open: 50, high: 50, low: 50, close: 50, volume: 100 }] as any,
      });
      resNewEmpty({
        jsonrpc: "2.0",
        id: 933,
        result: [{ date: "2026-11-19", open: 99, high: 99, low: 99, close: 99, volume: 100 }] as any,
      });
      await expect(pOldEmpty).resolves.toBeNull();
      const reloaded = await pNewEmpty;
      expect(reloaded?.[0].close).toBe(99);
      expect(ipc.getCachedHistoricalCandles("RELOAD", "1D", 90)?.[0].close).toBe(99);

      // Same-count partial 1-bar refresh with ONLY 90-count cached must retain 90-bar lookback (#19)
      let only90Call = 0;
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices" && params?.count === 90) {
          only90Call += 1;
          if (only90Call === 1) {
            return Promise.resolve({
              jsonrpc: "2.0",
              id: 934,
              result: Array.from({ length: 90 }, (_, i) => ({
                date: new Date(Date.UTC(2026, 5, 20) - i * 86400_000).toISOString().slice(0, 10),
                open: 100, high: 101, low: 99, close: 100, volume: 1000,
              })) as any,
            });
          }
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 935,
            result: [{ date: "2026-06-21", open: 102, high: 103, low: 101, close: 102, volume: 1000 }] as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalCandles("ONLY90", "1D", 90, true);
      const partialRes = await ipc.fetchHistoricalCandles("ONLY90", "1D", 90, true);
      expect(partialRes?.length).toBe(90);
      expect(ipc.getCachedHistoricalCandles("ONLY90", "1D", 90)?.length).toBe(90);

      // Future invalid observation_timestamp_ms in 30-row result loses to valid timestamp in 45-row result (#10)
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices") {
          const c = Number(params?.count ?? 30);
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 936 + c,
            result: Array.from({ length: c }, (_, i) => ({
              date: new Date(Date.UTC(2026, 10, 19) - i * 86400_000).toISOString().slice(0, 10),
              open: 400, high: 420, low: 395,
              close: c === 45 ? 415 : 399,
              volume: 1000,
              observation_timestamp_ms: c === 45 ? Date.now() - 1000 : Date.now() + 86_400_000,
            })) as any,
          });
        }
        return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
      });
      await ipc.fetchHistoricalPrices("FUTTS", 30, true);
      await ipc.fetchHistoricalPrices("FUTTS", 45, true);
      expect(ipc.getHistoricalPrices("FUTTS", 30)[0].close).toBe(415);

      // Stream signal map normalizes lowercase keys and tickerless UNREADY clears cached BUY (#11, #14)
      let seenLowerUpper = false;
      const unsubSig = ipc.subscribe((f) => {
        if (f.signals?.LCASE?.execution_recommendation?.action === "BUY") seenLowerUpper = true;
      });
      internal.handleInboundMessage({
        type: "CONFLATED_STREAM_FRAME",
        signals: {
          lcase: { ticker: "LCASE", winning_engine: "LIGHTGBM", execution_mode: "LONG_ONLY", execution_recommendation: { action: "BUY" } },
        },
      });
      unsubSig();
      expect(seenLowerUpper).toBe(true);
      rpcSpy.mockImplementation((method) =>
        method === "get_signal"
          ? Promise.resolve({ jsonrpc: "2.0", id: 988, result: { winning_engine: "NONE", execution_mode: "UNREADY" } as any })
          : Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any })
      );
      await ipc.fetchSignal("LCASE", true);
      expect(ipc.getSignal("LCASE")?.execution_mode).toBe("UNREADY");
      expect(ipc.getSignal("LCASE")?.ticker).toBe("LCASE");
    } finally {
      rpcSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("resolves executeJsonRpc in O(1) via single ws.onmessage dispatch, rejects on disconnect, and invalidates candle_refreshes TTLs", async () => {
    const internal = ipc as any;
    const sentPayloads: any[] = [];
    const mockWs = {
      readyState: 1,
      send: (raw: string) => {
        sentPayloads.push(JSON.parse(raw));
      },
      addEventListener: () => {
        throw new Error("addEventListener should not be used per RPC call");
      },
      removeEventListener: () => {
        throw new Error("removeEventListener should not be used per RPC call");
      },
    };
    (globalThis as any).WebSocket ??= { OPEN: 1 };
    internal.ws = mockWs;
    internal.connectionState = "CONNECTED";

    const p1 = ipc.executeJsonRpc("get_historical_prices", { ticker: "BA", count: 90, interval: "1d" });
    const p2 = ipc.executeJsonRpc("get_tick", { ticker: "BA" });
    expect(sentPayloads.length).toBe(2);

    // Resolve second request out-of-order through single handleInboundMessage path
    internal.handleInboundMessage({ jsonrpc: "2.0", result: { ticker: "BA", price: 152.5 }, id: sentPayloads[1].id });
    await expect(p2).resolves.toMatchObject({ result: { ticker: "BA", price: 152.5 } });

    // Disconnect rejects remaining pending RPC immediately without waiting 8s
    internal.rejectPendingRpcs("WebSocket disconnected");
    await expect(p1).resolves.toMatchObject({ error: { code: -32000, message: "WebSocket disconnected" } });

    // CONFLATED_STREAM_FRAME candle_refreshes invalidates matching ticker/interval TTLs selectively
    let baCalls = 0;
    let nvdaCalls = 0;
    const rpcSpy = vi.spyOn(ipc, "executeJsonRpc").mockImplementation((method, params) => {
      if (method === "get_historical_prices") {
        const sym = String(params?.ticker ?? "").toUpperCase();
        if (sym === "BA") baCalls += 1;
        if (sym === "NVDA") nvdaCalls += 1;
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 990 + baCalls + nvdaCalls,
          result: [{ date: "2026-11-20", open: 150, high: 153, low: 149, close: 152, volume: 1000 }] as any,
        });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: 0, result: {} as any });
    });

    try {
      const seenFrames: any[] = [];
      const unsub = ipc.subscribe((f) => seenFrames.push(f));

      await ipc.fetchHistoricalCandles("BA", "1D", 90);
      await ipc.fetchHistoricalPrices("BA", 45);
      await ipc.fetchHistoricalCandles("NVDA", "1D", 90);
      expect(baCalls).toBe(2);
      expect(nvdaCalls).toBe(1);
      expect(seenFrames.some((f) => f.candles_updated?.ticker === "BA" && f.candles_updated?.interval === "1d")).toBe(true);

      // Within 30s TTL: cached no-op
      await ipc.fetchHistoricalCandles("BA", "1D", 90);
      await ipc.fetchHistoricalCandles("NVDA", "1D", 90);
      expect(baCalls).toBe(2);
      expect(nvdaCalls).toBe(1);

      // Push candle_refreshes for lowercase "ba" -> invalidates BA 1d & hp TTLs only, keeps NVDA cached
      internal.handleInboundMessage({
        type: "CONFLATED_STREAM_FRAME",
        timestamp_ms: Date.now(),
        candle_refreshes: { ba: ["1d"] },
      });
      expect(seenFrames.at(-1)?.candle_refreshes).toEqual({ BA: ["1d"] });

      await ipc.fetchHistoricalCandles("BA", "1D", 90);
      await ipc.fetchHistoricalPrices("BA", 45);
      await ipc.fetchHistoricalCandles("NVDA", "1D", 90);
      expect(baCalls).toBe(4);
      expect(nvdaCalls).toBe(1);

      // Hourly candle_refreshes selectively invalidates BA 1h without busting BA 1d
      let ba1hCalls = 0;
      rpcSpy.mockImplementation((method, params) => {
        if (method === "get_historical_prices" && String(params?.interval).toLowerCase() === "1h") {
          ba1hCalls += 1;
          return Promise.resolve({
            jsonrpc: "2.0",
            id: 1200 + ba1hCalls,
            result: [{ date: 1762800000, open: 150, high: 153, low: 149, close: 152, volume: 1000 }] as any,
          });
        }
        baCalls += 1;
        return Promise.resolve({
          jsonrpc: "2.0",
          id: 1300 + baCalls,
          result: [{ date: "2026-11-20", open: 150, high: 153, low: 149, close: 152, volume: 1000 }] as any,
        });
      });
      await ipc.fetchHistoricalCandles("BA", "1H", 90);
      expect(ba1hCalls).toBe(1);
      internal.handleInboundMessage({
        type: "CONFLATED_STREAM_FRAME",
        timestamp_ms: Date.now(),
        candle_refreshes: { ba: ["1h"] },
      });
      await ipc.fetchHistoricalCandles("BA", "1H", 90);
      await ipc.fetchHistoricalCandles("BA", "1D", 90);
      expect(ba1hCalls).toBe(2);
      expect(baCalls).toBe(4);
      unsub();
    } finally {
      rpcSpy.mockRestore();
    }
  });
});
