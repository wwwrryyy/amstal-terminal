import { describe, expect, it, vi } from "vitest";
import {
  buildLiveBarTickEntry,
  calcAdjustedKellyAllocPct,
  calcExpectedGrowthPct,
  calcRegimeKappa,
  clampKappa,
  computeRevenueCagrPct,
  computeTargetTrackGeometry,
  formatExecutionRationale,
  isUsEquityRegularSessionEt,
  mergeBarrierAutoscale,
  mergeLiveTickIntoBars,
  pruneLiveBarObservations,
  reconcileSnapshotWithLiveBars,
  recordLiveBarObservation,
  resolveMacroKappa,
  rowsHaveChanged,
  type LiveBarObservation,
} from "../src/lib/terminalMath";
import type { TickData } from "../src/lib/types";

function makeTick(overrides: Partial<TickData> = {}): TickData {
  return {
    ticker: "AAPL",
    price: 100,
    bid: 99.98,
    ask: 100.02,
    volume: 500,
    change: 0,
    change_pct: 0,
    high_24h: 102,
    low_24h: 98,
    timestamp_ms: Date.now(),
    ...overrides,
  };
}

function computeStationaryVector(A: number[][]): [number, number, number] {
  let pi: [number, number, number] = [1 / 3, 1 / 3, 1 / 3];
  for (let step = 0; step < 300; step++) {
    const next: [number, number, number] = [0, 0, 0];
    for (let j = 0; j < 3; j++) {
      next[j] = pi[0] * A[0][j] + pi[1] * A[1][j] + pi[2] * A[2][j];
    }
    const sum = next[0] + next[1] + next[2];
    pi = [next[0] / sum, next[1] / sum, next[2] / sum];
  }
  return pi;
}

describe("Quant & chart geometry invariants", () => {
  it("computes true Markov stationary distribution, dwell time, and half-life", () => {
    const A = [
      [0.95, 0.04, 0.01],
      [0.05, 0.90, 0.05],
      [0.02, 0.08, 0.90],
    ];
    const pi = computeStationaryVector(A);
    expect(pi[0] + pi[1] + pi[2]).toBeCloseTo(1.0, 8);
    expect(pi[0]).toBeGreaterThan(pi[2]);

    const expectedDwellS0 = 1 / (1 - A[0][0]);
    expect(expectedDwellS0).toBeCloseTo(20.0, 5);

    const halfLifeS0 = Math.log(0.5) / Math.log(A[0][0]);
    expect(halfLifeS0).toBeCloseTo(13.5134, 3);
  });

  it("computes PRD Section 5.11 HMM kappa multiplier in [0.25, 0.50] monotonically and guards non-finite inputs", () => {
    const kLowVol = calcRegimeKappa(0.93, 0.05, 0.02);
    const kNormal = calcRegimeKappa(0.25, 0.70, 0.05);
    const kCrisis = calcRegimeKappa(0.05, 0.10, 0.85);

    expect(kLowVol).toBeGreaterThan(kNormal);
    expect(kNormal).toBeGreaterThan(kCrisis);
    expect(kLowVol).toBeLessThanOrEqual(0.5);
    expect(kCrisis).toBeGreaterThanOrEqual(0.25);
    expect(calcRegimeKappa(1, 0, 0)).toBe(0.5);
    expect(calcRegimeKappa(0, 1, 0)).toBe(0.35);
    expect(calcRegimeKappa(0, 0, 1)).toBe(0.25);
    expect(calcRegimeKappa(Number.NaN, 0.2, 0.1)).toBe(0.5);
    expect(clampKappa(0.85)).toBe(0.5);
    expect(resolveMacroKappa({ kappa: 0.75 })).toBe(0.5);
    expect(
      resolveMacroKappa({
        kappa: null,
        filtered_probabilities: { low_volatility: 0, medium_volatility: 1, high_volatility: 0 },
      })
    ).toBe(0.35);
  });

  it("preserves exact backend Kelly allocation at default 1/2 Kelly without double haircut and caps at 15%", () => {
    expect(calcAdjustedKellyAllocPct(4.2, "BUY", 0.5)).toBe(4.2);
    expect(calcAdjustedKellyAllocPct(4.2, "BUY", 0.25)).toBe(2.1);
    expect(calcAdjustedKellyAllocPct(4.2, "BUY", 1.0)).toBe(8.4);
    expect(calcAdjustedKellyAllocPct(10.0, "BUY", 1.0)).toBe(15.0);
    expect(calcAdjustedKellyAllocPct(4.2, "HOLD", 0.5)).toBe(0.0);
    expect(calcAdjustedKellyAllocPct(4.2, "SELL", 1.0)).toBe(0.0);
    expect(calcAdjustedKellyAllocPct(-4.0, "SELL", 1.0, "LONG_SHORT")).toBe(-8.0);
    expect(calcAdjustedKellyAllocPct(4.2, "BUY", Number.NaN)).toBe(0.0);
  });

  it("computes positive concave multi-outcome growth on centered asymmetric BUY signals and guards NaN/Infinity", () => {
    const prior = { outperform_buy: 0.062, neutral_hold: 0.6916, underperform_sell: 0.2464 };
    const gHalf = calcExpectedGrowthPct({
      entryPrice: 100,
      takeProfit: 110,
      stopLoss: 95,
      pBuy: 0.101,
      pHold: 0.657,
      pSell: 0.242,
      frictionBps: 15,
      horizonDays: 10,
      weightPct: 4.2,
      priorProbs: prior,
    });
    const gFull = calcExpectedGrowthPct({
      entryPrice: 100,
      takeProfit: 110,
      stopLoss: 95,
      pBuy: 0.101,
      pHold: 0.657,
      pSell: 0.242,
      frictionBps: 15,
      horizonDays: 10,
      weightPct: 10.0,
      priorProbs: prior,
    });
    expect(gHalf).not.toBeNull();
    expect(gHalf!).toBeGreaterThan(0);
    expect(gFull!).toBeGreaterThan(gHalf!);
    const gShortSell = calcExpectedGrowthPct({
      entryPrice: 100,
      takeProfit: 110,
      stopLoss: 95,
      pBuy: 0.05,
      pHold: 0.2,
      pSell: 0.75,
      frictionBps: 15,
      horizonDays: 10,
      weightPct: -4.2,
      priorProbs: prior,
    });
    expect(gShortSell).not.toBeNull();
    expect(gShortSell!).toBeGreaterThan(0);
    expect(
      calcExpectedGrowthPct({
        entryPrice: Number.POSITIVE_INFINITY,
        takeProfit: 110,
        stopLoss: 95,
        pBuy: 0.1,
        pHold: 0.7,
        pSell: 0.2,
        frictionBps: 15,
        horizonDays: 10,
        weightPct: 4.2,
      })
    ).toBeNull();
    expect(
      calcExpectedGrowthPct({
        entryPrice: 100,
        takeProfit: 110,
        stopLoss: 95,
        pBuy: 0.1,
        pHold: 0.7,
        pSell: 0.2,
        frictionBps: 15,
        horizonDays: 10,
        weightPct: Number.NaN,
      })
    ).toBeNull();
    // Nonpositive outcome wealth factor (1 - 1.0 - ... <= 0 when weightPct=-100 on 300 TP) must return null
    expect(
      calcExpectedGrowthPct({
        entryPrice: 100,
        takeProfit: 300,
        stopLoss: 90,
        pBuy: 0.5,
        pHold: 0.25,
        pSell: 0.25,
        frictionBps: 0,
        horizonDays: 10,
        weightPct: -100,
      })
    ).toBeNull();
    expect(
      formatExecutionRationale({
        action: "HOLD",
        unconstrainedKellyPct: 0,
        pBuy: 0.015,
        pSell: 0.09,
        frictionBps: 15,
        kappa: 0.42,
      })
    ).not.toContain("+-");
    expect(
      formatExecutionRationale({
        action: "BUY",
        unconstrainedKellyPct: 4.2,
        pBuy: 0.12,
        pSell: 0.18,
        frictionBps: 15,
        kappa: null,
      })
    ).toContain("κ=N/A");
  });

  it("computes Revenue CAGR across 52/53-week Dec/Jan boundaries without FY label-skip distortion", () => {
    const filings52wk = [
      { period: "FY2022", period_end_date: "2022-12-31" },
      { period: "FY2023", period_end_date: "2023-12-30" },
      { period: "FY2025", period_end_date: "2025-01-04" },
      { period: "FY2026", period_end_date: "2025-12-27" },
    ];
    const revValues52 = { FY2022: 100, FY2023: 110, FY2025: 121, FY2026: 133.1 };
    expect(computeRevenueCagrPct(filings52wk, revValues52)).toBe("+10.0% (3Y)");

    // Mixed endpoint basis (one period_end_date present, other missing) falls back to fiscal labels for both
    const mixedDates = [
      { period: "FY2024", period_end_date: "2025-02-02" },
      { period: "FY2025" },
    ];
    expect(computeRevenueCagrPct(mixedDates, { FY2024: 100, FY2025: 121 })).toBe("+21.0% (1Y)");

    // Loop-2 #15: Valid dated endpoint without "FY" prefix stays aligned with undated outer FY endpoint (2Y span)
    const bareDatedOuter = [
      { period: "2020", period_end_date: "2020-12-31" },
      { period: "FY2021" },
      { period: "FY2022" },
    ];
    expect(computeRevenueCagrPct(bareDatedOuter, { "2020": 100, FY2021: 120, FY2022: 144 })).toBe("+20.0% (2Y)");
  });

  it("gates intraday tick bar creation on active US ET session, preserves :30/4H alignment, and ignores invalid ticks", () => {
    const baseHour = Date.UTC(2026, 10, 18, 15, 30, 0) / 1000; // 10:30 EST (Wed)
    const bars = [{ time: baseHour, open: 100, high: 101, low: 99, close: 100.5, volume: 1000 }];

    // Saturday afternoon timestamp with matching Saturday date -> returns original reference without cloning
    const satSec = Date.UTC(2026, 10, 21, 16, 0, 0) / 1000;
    expect(isUsEquityRegularSessionEt(satSec)).toBe(false);
    const satMerged = mergeLiveTickIntoBars(
      bars,
      makeTick({ price: 102, date: "2026-11-21", timestamp_ms: satSec * 1000 }),
      "1H"
    );
    expect(satMerged).toBe(bars);

    // Active Wednesday 11:45 EST tick with matching date -> appends 11:30 EST aligned bucket initialized at tick.price
    const wed1145Est = Date.UTC(2026, 10, 18, 16, 45, 0) / 1000;
    expect(isUsEquityRegularSessionEt(wed1145Est)).toBe(true);
    const activeMerged = mergeLiveTickIntoBars(
      bars,
      makeTick({ price: 110, date: "2026-11-18", timestamp_ms: wed1145Est * 1000 }),
      "1H"
    );
    expect(activeMerged).toHaveLength(2);
    expect(activeMerged[1].time).toBe(baseHour + 3600);
    expect(activeMerged[1].open).toBe(110);
    expect(activeMerged[1].low).toBe(110);
    expect(activeMerged[1].high).toBe(110);
    expect(activeMerged[1].close).toBe(110);

    // Daily new-day bar without tick.open initializes from tick.price, never previous close
    const dailyBars = [{ time: "2026-11-17", open: 98, high: 101, low: 97, close: 100, volume: 1000 }];
    const wedAfterOpenSec = Date.UTC(2026, 10, 18, 15, 0, 0);
    const sameDayUpdate = mergeLiveTickIntoBars(
      dailyBars,
      makeTick({ price: 104, date: "2026-11-17", timestamp_ms: wedAfterOpenSec }),
      "1D"
    );
    expect(sameDayUpdate).not.toBe(dailyBars);
    expect(sameDayUpdate[0]).not.toBe(dailyBars[0]);
    expect(dailyBars[0].close).toBe(100);
    expect(sameDayUpdate[0].close).toBe(104);

    const dailyMerged = mergeLiveTickIntoBars(
      dailyBars,
      makeTick({ price: 105, open: undefined, high: undefined, low: undefined, date: "2026-11-18", timestamp_ms: wedAfterOpenSec }),
      "1D"
    );
    expect(dailyMerged).toHaveLength(2);
    expect(dailyMerged[1].open).toBe(105);
    expect(dailyMerged[1].low).toBe(105);

    // Missing or malformed tick.date must NOT update intraday bars
    expect(
      mergeLiveTickIntoBars(
        bars,
        makeTick({ price: 103, date: undefined, timestamp_ms: wed1145Est * 1000 }),
        "1H"
      )
    ).toBe(bars);
    expect(
      mergeLiveTickIntoBars(
        bars,
        makeTick({ price: 103, date: "invalid", timestamp_ms: wed1145Est * 1000 }),
        "1H"
      )
    ).toBe(bars);

    // Older tick (10:01) must NOT overwrite candle close from a newer (10:10) historical snapshot
    const t1001Est = Date.UTC(2026, 10, 18, 15, 1, 0) / 1000;
    const t1010EstMs = Date.UTC(2026, 10, 18, 15, 10, 0);
    const snapBars = [{ time: Date.UTC(2026, 10, 18, 14, 30, 0) / 1000, open: 100, high: 106, low: 99, close: 105, volume: 1000 }];
    expect(
      mergeLiveTickIntoBars(
        snapBars,
        makeTick({ price: 101, date: "2026-11-18", timestamp_ms: t1001Est * 1000 }),
        "1H",
        { snapshotTimestampMs: t1010EstMs }
      )
    ).toBe(snapBars);

    // Non-finite or out-of-range JS timestamps must return original reference unchanged even inside an active matching session
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(wed1145Est * 1000));
      expect(
        mergeLiveTickIntoBars(
          bars,
          makeTick({ date: "2026-11-18", price: Number.POSITIVE_INFINITY, timestamp_ms: wed1145Est * 1000 }),
          "1H"
        )
      ).toBe(bars);
      expect(
        mergeLiveTickIntoBars(
          bars,
          makeTick({ date: "2026-11-18", price: 102, timestamp_ms: Number.POSITIVE_INFINITY }),
          "1H"
        )
      ).toBe(bars);
      expect(
        mergeLiveTickIntoBars(
          bars,
          makeTick({ date: "2026-11-18", price: 102, timestamp_ms: 1e20 }),
          "1H"
        )
      ).toBe(bars);
      expect(isUsEquityRegularSessionEt(1e20)).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    // Same-bucket tick must NOT mutate the retained prior terminal bar reference
    const retainedLastRef = dailyBars[dailyBars.length - 1];
    const sameDayUpdated = mergeLiveTickIntoBars(
      dailyBars,
      makeTick({ price: 101, date: "2026-11-17", timestamp_ms: Date.UTC(2026, 10, 17, 15, 0, 0) }),
      "1D"
    );
    expect(retainedLastRef.close).toBe(100);
    expect(sameDayUpdated[sameDayUpdated.length - 1]).not.toBe(retainedLastRef);
    expect(sameDayUpdated[sameDayUpdated.length - 1].close).toBe(101);

    // 1H same-bucket update must also preserve caller array & bar immutability (#12)
    const retainedHourly = snapBars[0];
    const hourlyUpdated = mergeLiveTickIntoBars(
      snapBars,
      makeTick({ price: 109, date: "2026-11-18", timestamp_ms: t1010EstMs + 60_000 }),
      "1H",
      { snapshotTimestampMs: t1010EstMs }
    );
    expect(retainedHourly.close).toBe(105);
    expect(hourlyUpdated).not.toBe(snapBars);
    expect(hourlyUpdated[0]).not.toBe(retainedHourly);
    expect(hourlyUpdated[0].close).toBe(109);
  });

  it("detects middle-row and non-close mutations in historical price slices cleanly", () => {
    const row = (d: string, close: number) => ({
      date: d,
      open: 100,
      high: 102,
      low: 99,
      close,
      vwap: 100.8,
      volume: 5000,
      overnight_return: 0.1,
      intraday_return: 1.0,
      total_return: 1.1,
    });
    const a = [row("2026-11-18", 101), row("2026-11-17", 100), row("2026-11-16", 99)];
    const bSame = [row("2026-11-18", 101), row("2026-11-17", 100), row("2026-11-16", 99)];
    const cMidChanged = [row("2026-11-18", 101), row("2026-11-17", 104), row("2026-11-16", 99)];
    const cMidVolOnlyChanged = [
      row("2026-11-18", 101),
      { ...row("2026-11-17", 100), volume: 9999 },
      row("2026-11-16", 99),
    ];
    expect(rowsHaveChanged(a, bSame)).toBe(false);
    expect(rowsHaveChanged(a, cMidChanged)).toBe(true);
    expect(rowsHaveChanged(a, cMidVolOnlyChanged)).toBe(true);
  });

  it("renders valid target track bounds for both upside and downside consensus targets", () => {
    const upside = computeTargetTrackGeometry({
      low: 150,
      current: 175,
      median: 205,
      mean: 210,
      high: 250,
    });
    expect(upside.isDownside).toBe(false);
    expect(upside.barLeft).toBe(upside.curPct);
    expect(upside.barWidth).toBeCloseTo(upside.meanPct - upside.curPct, 6);

    const downside = computeTargetTrackGeometry({
      low: 120,
      mean: 140,
      median: 145,
      high: 165,
      current: 190,
      clampMin: 3,
      clampMax: 97,
    });
    expect(downside.isDownside).toBe(true);
    expect(downside.barLeft).toBe(downside.meanPct);
    expect(downside.barWidth).toBeCloseTo(downside.curPct - downside.meanPct, 6);
    expect(downside.curPct).toBeLessThanOrEqual(97);
    expect(downside.lowPct).toBeGreaterThanOrEqual(3);
  });

  it("guards candlestick autoscale against missing/equal/zero/non-finite barriers while including long and short barriers", () => {
    const candleRange = { minValue: 170, maxValue: 190 };
    expect(mergeBarrierAutoscale(candleRange, 0, 0)).toEqual(candleRange);
    expect(mergeBarrierAutoscale(candleRange, 175, 175)).toEqual(candleRange);
    expect(mergeBarrierAutoscale(candleRange, Number.POSITIVE_INFINITY, 160)).toEqual(candleRange);
    expect(mergeBarrierAutoscale(null, 210, 160)).toBeNull();

    const expanded = mergeBarrierAutoscale(candleRange, 210, 160);
    expect(expanded?.minValue).toBeCloseTo(159.2, 4);
    expect(expanded?.maxValue).toBeCloseTo(211.05, 4);

    const shortExpanded = mergeBarrierAutoscale({ minValue: 95, maxValue: 105 }, 90, 110);
    expect(shortExpanded?.minValue).toBeCloseTo(89.55, 4);
    expect(shortExpanded?.maxValue).toBeCloseTo(110.55, 4);
  });

  it("sorts mixed dated/unlabeled CAGR periods on a common axis and handles unready/missing recs", () => {
    expect(
      computeRevenueCagrPct(
        [
          { period: "Prior Period", period_end_date: "2023-01-31" },
          { period: "FY2023", period_end_date: "2024-01-31" },
          { period: "FY2024", period_end_date: "2025-01-31" },
        ],
        { "Prior Period": 100, FY2023: 110, FY2024: 144 }
      )
    ).toBe("+20.0% (2Y)");

    expect(
      computeRevenueCagrPct(
        [
          { period: "FY2021" },
          { period: "FY2022", period_end_date: "2022-06-30" },
          { period: "FY2023", period_end_date: "2023-06-30" },
        ],
        { FY2021: 100, FY2022: 200, FY2023: 220 }
      )
    ).toBe("+48.3% (2Y)");

    // Undated interior filing with both endpoints dated keeps exact date span (2Y, not 3Y)
    expect(
      computeRevenueCagrPct(
        [
          { period: "FY2022", period_end_date: "2022-12-31" },
          { period: "FY2023" },
          { period: "FY2025", period_end_date: "2025-01-04" },
        ],
        { FY2022: 100, FY2023: 110, FY2025: 121 }
      )
    ).toBe("+10.0% (2Y)");

    expect(calcAdjustedKellyAllocPct(8.0, "BUY", 0.5, "UNREADY")).toBe(0);
    expect(
      formatExecutionRationale({
        hasRecommendation: false,
        winningEngine: "LIGHTGBM",
        executionMode: "LONG_ONLY",
        unconstrainedKellyPct: 0,
        pBuy: 0,
        pSell: 0,
        frictionBps: 15,
        kappa: 0.5,
      })
    ).toContain("UNAVAILABLE:");

    const missingProbRat = formatExecutionRationale({
      action: "BUY",
      winningEngine: "LIGHTGBM",
      executionMode: "LONG_ONLY",
      unconstrainedKellyPct: 4.0,
      frictionBps: 15,
      kappa: 0.5,
    });
    expect(missingProbRat).toContain("P(Buy)=N/A");
    const zeroProbRat = formatExecutionRationale({
      action: "BUY",
      winningEngine: "LIGHTGBM",
      executionMode: "LONG_ONLY",
      unconstrainedKellyPct: 4.0,
      pBuy: 0,
      pSell: 0,
      frictionBps: 15,
      kappa: 0.5,
    });
    expect(zeroProbRat).toContain("P(Buy)=0.0%");

    // LONG_SHORT directional SELL barriers (TP < entry < SL) compute valid short growth while rejecting inverted long barriers
    const gDirShortSell = calcExpectedGrowthPct({
      entryPrice: 100,
      takeProfit: 90,
      stopLoss: 105,
      pBuy: 0.05,
      pHold: 0.2,
      pSell: 0.75,
      frictionBps: 15,
      horizonDays: 10,
      weightPct: -4.2,
      priorProbs: { outperform_buy: 0.062, neutral_hold: 0.6916, underperform_sell: 0.2464 },
    });
    expect(gDirShortSell).not.toBeNull();
    expect(gDirShortSell!).toBeGreaterThan(0);
    expect(
      calcExpectedGrowthPct({
        entryPrice: 100,
        takeProfit: 90,
        stopLoss: 105,
        pBuy: 0.75,
        pHold: 0.2,
        pSell: 0.05,
        frictionBps: 15,
        horizonDays: 10,
        weightPct: 4.2,
      })
    ).toBeNull();

    // Separate observation_timestamp_ms (10:29 ET) and timestamp_ms (10:31 ET) buckets by market observation time (09:30 ET)
    const bar0930 = Date.UTC(2026, 10, 18, 14, 30, 0) / 1000; // 09:30 EST
    const hourlyBars = [{ time: bar0930, open: 100, high: 101, low: 99, close: 100, volume: 1000 }];
    const obs1029EstMs = Date.UTC(2026, 10, 18, 15, 29, 0);
    const emit1031EstMs = Date.UTC(2026, 10, 18, 15, 31, 0);
    const mergedByObs = mergeLiveTickIntoBars(
      hourlyBars,
      makeTick({
        price: 102,
        date: "2026-11-18",
        timestamp_ms: emit1031EstMs,
        observation_timestamp_ms: obs1029EstMs,
      }),
      "1H"
    );
    expect(mergedByObs).toHaveLength(1);
    expect(mergedByObs[0].time).toBe(bar0930);
    expect(mergedByObs[0].close).toBe(102);

    // Zero-weight short with valid short barriers returns 0.0; unsupported action yields UNAVAILABLE rationale
    expect(
      calcExpectedGrowthPct({
        entryPrice: 100,
        takeProfit: 90,
        stopLoss: 110,
        pBuy: 0.05,
        pHold: 0.2,
        pSell: 0.75,
        frictionBps: 15,
        horizonDays: 10,
        weightPct: 0,
      })
    ).toBe(0.0);
    expect(
      formatExecutionRationale({
        action: "DEFER",
        winningEngine: "LIGHTGBM",
        executionMode: "LONG_SHORT",
        unconstrainedKellyPct: 0,
        pBuy: 0.2,
        pSell: 0.2,
        frictionBps: 15,
        kappa: 0.4,
      })
    ).toContain("UNAVAILABLE:");

    // Sub-year fiscal span (>0.25Y, <0.5Y) formats fractional years instead of (0Y)
    const subYearCagr = computeRevenueCagrPct(
      [
        { period: "FY2023", period_end_date: "2023-12-31" },
        { period: "Interim2024", period_end_date: "2024-05-31" },
      ],
      { FY2023: 100, Interim2024: 110 }
    );
    expect(subYearCagr).not.toContain("(0Y)");
    expect(subYearCagr).toMatch(/\(0\.4Y\)$/);
    // 7-month partial fiscal period (Dec 31 2023 -> Jul 31 2024, 213 days) uses fractional ~0.58Y instead of snapping to 1Y
    const sevenMonthCagr = computeRevenueCagrPct(
      [
        { period: "FY2023", period_end_date: "2023-12-31" },
        { period: "InterimJul24", period_end_date: "2024-07-31" },
      ],
      { FY2023: 100, InterimJul24: 110 }
    );
    expect(sevenMonthCagr).toMatch(/^\+17\.\d% \(0\.6Y\)$/);

    // Observation timestamp 10:10 accepts 10:11 tick and rejects 10:09 tick even on 10:25 fetch; sequential live ticks keep 10:30 open/high
    const obs1010EstMs = Date.UTC(2026, 10, 18, 15, 10, 0);
    const tick1009EstMs = Date.UTC(2026, 10, 18, 15, 9, 0);
    const tick1011EstMs = Date.UTC(2026, 10, 18, 15, 11, 0);
    expect(
      mergeLiveTickIntoBars(
        hourlyBars,
        makeTick({ price: 98, date: "2026-11-18", timestamp_ms: tick1009EstMs }),
        "1H",
        { snapshotTimestampMs: obs1010EstMs }
      )
    ).toBe(hourlyBars);
    const after1011 = mergeLiveTickIntoBars(
      hourlyBars,
      makeTick({ price: 106, date: "2026-11-18", timestamp_ms: tick1011EstMs }),
      "1H",
      { snapshotTimestampMs: obs1010EstMs }
    );
    expect(after1011[0].close).toBe(106);

    const bar1030 = Date.UTC(2026, 10, 18, 15, 30, 0) / 1000;
    const t1031 = Date.UTC(2026, 10, 18, 15, 31, 0);
    const t1032 = Date.UTC(2026, 10, 18, 15, 32, 0);
    const firstNewBucket = mergeLiveTickIntoBars(
      hourlyBars,
      makeTick({ price: 110, date: "2026-11-18", timestamp_ms: t1031 }),
      "1H"
    );
    const secondNewBucket = mergeLiveTickIntoBars(
      firstNewBucket,
      makeTick({ price: 105, date: "2026-11-18", timestamp_ms: t1032 }),
      "1H"
    );
    expect(secondNewBucket).toHaveLength(2);
    expect(secondNewBucket[1]).toMatchObject({ time: bar1030, open: 110, high: 110, low: 105, close: 105 });

    // Delayed 10:59:57 snapshot arriving at 11:00:03 must preserve prior 10:00 bar's live high 120 from 10:59:58 tick
    const bar1000 = Date.UTC(2026, 10, 18, 15, 0, 0) / 1000;
    const bar1100 = Date.UTC(2026, 10, 18, 16, 0, 0) / 1000;
    const t105957 = Date.UTC(2026, 10, 18, 15, 59, 57);
    const t105958 = Date.UTC(2026, 10, 18, 15, 59, 58);
    const t110001 = Date.UTC(2026, 10, 18, 16, 0, 1);
    const liveObs = new Map<string | number, LiveBarObservation>();
    recordLiveBarObservation(liveObs, bar1000, { tsMs: t105958, open: 105, high: 120, low: 120, close: 120, volume: 1500 });
    recordLiveBarObservation(liveObs, bar1100, { tsMs: t110001, open: 105, high: 105, low: 105, close: 105, volume: 500 });
    const reconciled = reconcileSnapshotWithLiveBars(
      [{ time: bar1000, open: 105, high: 110, low: 104, close: 109, volume: 1300 }],
      makeTick({ price: 105, date: "2026-11-18", timestamp_ms: t110001 }),
      "1H",
      liveObs,
      t105957
    );
    expect(reconciled).toHaveLength(2);
    expect(reconciled[0]).toMatchObject({ time: bar1000, high: 120, close: 120, volume: 1500 });
    expect(reconciled[1]).toMatchObject({ time: bar1100, close: 105 });

    // Pre-snapshot tick extrema (10:05 @ 120) must be excluded when snapshot at 10:15 lowers high to 110, even with 10:20 @ 105 tick
    const t1005 = Date.UTC(2026, 10, 18, 15, 5, 0);
    const t1015 = Date.UTC(2026, 10, 18, 15, 15, 0);
    const t1020 = Date.UTC(2026, 10, 18, 15, 20, 0);
    const cutoffObs = new Map<string | number, LiveBarObservation>();
    recordLiveBarObservation(cutoffObs, bar1000, { tsMs: t1005, open: 105, high: 120, low: 104, close: 120, volume: 800 });
    recordLiveBarObservation(cutoffObs, bar1000, { tsMs: t1020, open: 105, high: 105, low: 105, close: 105, volume: 1500 });
    const corrected = reconcileSnapshotWithLiveBars(
      [{ time: bar1000, open: 105, high: 110, low: 104, close: 109, volume: 1300 }],
      makeTick({ price: 105, date: "2026-11-18", timestamp_ms: t1020 }),
      "1H",
      cutoffObs,
      t1015
    );
    expect(corrected).toHaveLength(1);
    expect(corrected[0]).toMatchObject({ time: bar1000, high: 110, close: 105, volume: 1500 });
    pruneLiveBarObservations(cutoffObs, t1015);
    expect(cutoffObs.get(bar1000)?.ticks).toHaveLength(1);
    expect(cutoffObs.get(bar1000)?.ticks[0].tsMs).toBe(t1020);

    // Newer accepted currentTick (10:20 @ 105) wins over older logged close (10:18 @ 109) (#13)
    const t1018 = Date.UTC(2026, 10, 18, 15, 18, 0);
    const closeObs = new Map<string | number, LiveBarObservation>();
    recordLiveBarObservation(closeObs, bar1000, { tsMs: t1018, open: 105, high: 112, low: 104, close: 109, volume: 900 });
    const newestCloseRes = reconcileSnapshotWithLiveBars(
      [{ time: bar1000, open: 105, high: 110, low: 104, close: 107, volume: 800 }],
      makeTick({ price: 105, date: "2026-11-18", timestamp_ms: t1020 }),
      "1H",
      closeObs,
      t1015
    );
    expect(newestCloseRes[0]).toMatchObject({ time: bar1000, high: 112, close: 105 });

    // Reconstructed candle open always stays inside [low, high] and buildLiveBarTickEntry avoids pre-cutoff open bleed (#15)
    const followEntry = buildLiveBarTickEntry(
      { time: bar1030, open: 120, high: 120, low: 105, close: 105, volume: 100 },
      makeTick({ price: 105, date: "2026-11-18", timestamp_ms: t1020 }),
      "1H",
      false
    );
    expect(followEntry).toMatchObject({ open: 105, high: 105, low: 105, close: 105 });
    const synthObs = new Map<string | number, LiveBarObservation>();
    recordLiveBarObservation(synthObs, bar1030, { tsMs: t1032, open: 120, high: 105, low: 105, close: 105, volume: 100 });
    const synthRes = reconcileSnapshotWithLiveBars(
      [{ time: bar1000, open: 105, high: 110, low: 104, close: 109, volume: 500 }],
      null,
      "1H",
      synthObs,
      t1031
    );
    expect(synthRes[1]).toMatchObject({ time: bar1030, open: 120, high: 120, low: 105, close: 105 });

    // Unpaired mixed-date CAGR stays invariant under filing permutation (#12)
    const revMapMixed = { FY2020: 100, "Prior audited": 110, "Latest audited": 144 };
    const cagrAsc = computeRevenueCagrPct(
      [
        { period: "FY2020" },
        { period: "Prior audited", period_end_date: "2021-07-10" },
        { period: "Latest audited", period_end_date: "2022-06-25" },
      ],
      revMapMixed
    );
    const cagrDesc = computeRevenueCagrPct(
      [
        { period: "Latest audited", period_end_date: "2022-06-25" },
        { period: "Prior audited", period_end_date: "2021-07-10" },
        { period: "FY2020" },
      ],
      revMapMixed
    );
    expect(cagrAsc).toBe(cagrDesc);

    // Hourly price ticks record volume 0 rather than candle bar.volume; daily ticks record tick.volume (#11)
    const hrEntry = buildLiveBarTickEntry(
      { time: bar1000, open: 100, high: 105, low: 99, close: 102, volume: 1000 },
      makeTick({ price: 103, volume: 999999, date: "2026-11-18", timestamp_ms: t1020 }),
      "1H",
      false
    );
    expect(hrEntry?.volume).toBe(0);
    const hrVolObs = new Map<string | number, LiveBarObservation>();
    recordLiveBarObservation(hrVolObs, bar1000, hrEntry!);
    const hrCorr = reconcileSnapshotWithLiveBars(
      [{ time: bar1000, open: 100, high: 105, low: 99, close: 102, volume: 600 }],
      makeTick({ price: 103, volume: 999999, date: "2026-11-18", timestamp_ms: t1020 }),
      "1H",
      hrVolObs,
      t1015
    );
    expect(hrCorr[0].volume).toBe(600);
    const dEntry = buildLiveBarTickEntry(
      { time: "2026-11-18", open: 100, high: 105, low: 99, close: 102, volume: 1000 },
      makeTick({ price: 103, volume: 1500, date: "2026-11-18", timestamp_ms: t1020 }),
      "1D",
      false
    );
    expect(dEntry?.volume).toBe(1500);
  });
});
