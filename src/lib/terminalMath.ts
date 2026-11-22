import type { HistoricalPriceRow, MacroRegimeData, OHLCVBar, TickData } from "./types";

const ET_DATETIME_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function finiteOr(v: number | null | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** Clamps macro multiplier kappa cleanly to PRD Section 5.11 bounds [0.25, 0.50]. */
export function clampKappa(rawKappa: number): number {
  if (!Number.isFinite(rawKappa)) return 0.5;
  return +Math.max(0.25, Math.min(0.5, rawKappa)).toFixed(2);
}

/**
 * Computes PRD Section 5.11 HMM macro regime multiplier kappa in [0.25, 0.50]:
 *   kappa = 0.50 * P(S_0) + 0.35 * P(S_1) + 0.25 * P(S_2)
 */
export function calcRegimeKappa(pLow: number, pMed: number, pHigh: number): number {
  if (![pLow, pMed, pHigh].every((v) => typeof v === "number" && Number.isFinite(v))) return 0.5;
  return clampKappa(0.5 * pLow + 0.35 * pMed + 0.25 * pHigh);
}

/**
 * Resolves the effective macro regime multiplier kappa from a MacroRegimeData payload,
 * clamping explicit backend values or deriving dynamically from filtered probabilities.
 */
export function resolveMacroKappa(regime: Partial<MacroRegimeData> | null | undefined): number | null {
  if (!regime) return null;
  if (typeof regime.kappa === "number" && Number.isFinite(regime.kappa)) {
    return clampKappa(regime.kappa);
  }
  const fp = regime.filtered_probabilities;
  if (
    fp &&
    typeof fp.high_volatility === "number" &&
    Number.isFinite(fp.high_volatility) &&
    typeof fp.medium_volatility === "number" &&
    Number.isFinite(fp.medium_volatility)
  ) {
    const pLow =
      typeof fp.low_volatility === "number" && Number.isFinite(fp.low_volatility)
        ? fp.low_volatility
        : Math.max(0, 1 - fp.medium_volatility - fp.high_volatility);
    return calcRegimeKappa(pLow, fp.medium_volatility, fp.high_volatility);
  }
  return null;
}

/**
 * Scales engine-provided L1-normalized allocation by user fractional-Kelly multiplier
 * relative to backend Half-Kelly baseline (0.50), capped cleanly at PRD 15.0% hard cap.
 * In LONG_ONLY mode, non-BUY actions strictly return 0.0%.
 */
export function calcAdjustedKellyAllocPct(
  baseL1Pct: number,
  action: string,
  kellyMultiplier: number,
  executionMode: string = "LONG_ONLY"
): number {
  if (!Number.isFinite(baseL1Pct) || !Number.isFinite(kellyMultiplier) || executionMode.includes("UNREADY")) {
    return 0.0;
  }
  const scale = Math.max(0, kellyMultiplier) / 0.5;
  if (executionMode === "LONG_SHORT" && action === "SELL") {
    const absScaled = Math.min(15.0, Math.abs(baseL1Pct) * scale);
    return absScaled > 0 ? +(-absScaled).toFixed(2) : 0.0;
  }
  if (action !== "BUY" || baseL1Pct <= 0) {
    return 0.0;
  }
  return +Math.min(15.0, Math.max(0.0, baseL1Pct * scale)).toFixed(2);
}

/**
 * Evaluates annualized expected log-wealth growth g(w) (%) for a given position weight,
 * matching MultiOutcomeKellySizer's centered multi-outcome Kelly formulation.
 */
export function calcExpectedGrowthPct(params: {
  entryPrice: number;
  takeProfit: number;
  stopLoss: number;
  pBuy: number;
  pHold: number;
  pSell: number;
  frictionBps: number;
  horizonDays: number;
  weightPct: number;
  priorProbs?: { outperform_buy: number; neutral_hold: number; underperform_sell: number };
}): number | null {
  const { entryPrice, takeProfit, stopLoss, pBuy, pHold, pSell, frictionBps, horizonDays, weightPct, priorProbs } =
    params;
  if (
    !Number.isFinite(entryPrice) ||
    !Number.isFinite(takeProfit) ||
    !Number.isFinite(stopLoss) ||
    !Number.isFinite(horizonDays) ||
    !Number.isFinite(weightPct) ||
    !(entryPrice > 0) ||
    !(takeProfit > 0) ||
    !(stopLoss > 0) ||
    !(horizonDays > 0)
  ) {
    return null;
  }
  const isDirectionalShort = weightPct <= 0 && takeProfit < entryPrice && stopLoss > entryPrice;
  const isStandardOrder = takeProfit > entryPrice && stopLoss < entryPrice;
  if (!isDirectionalShort && !isStandardOrder) {
    return null;
  }
  if (weightPct === 0) {
    return 0.0;
  }
  if (![pBuy, pHold, pSell].every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)) {
    return null;
  }
  const pSum = pBuy + pHold + pSell;
  if (!(pSum > 0) || !Number.isFinite(pSum)) {
    return null;
  }
  const nb = pBuy / pSum;
  const nh = pHold / pSum;
  const ns = pSell / pSum;

  // For LONG_SHORT SELL payloads, dynamic_take_profit (< entry) is downside magnitude b_lower
  // and dynamic_stop_loss (> entry) is upside adverse move b_upper.
  const rWin = isDirectionalShort
    ? Math.max(0.001, (stopLoss - entryPrice) / entryPrice)
    : Math.max(0.001, (takeProfit - entryPrice) / entryPrice);
  const rLoss = isDirectionalShort
    ? Math.min(0.99, Math.max(0.001, (entryPrice - takeProfit) / entryPrice))
    : Math.min(0.99, Math.max(0.001, (entryPrice - stopLoss) / entryPrice));
  const c = (Number.isFinite(frictionBps) ? Math.max(0, frictionBps) : 15) / 10000;
  const tradesPerYear = 252 / horizonDays;
  const f = weightPct / 100;

  let bVert = 0.0;
  let mu0 = 0.0;
  if (
    priorProbs &&
    Number.isFinite(priorProbs.outperform_buy) &&
    Number.isFinite(priorProbs.neutral_hold) &&
    Number.isFinite(priorProbs.underperform_sell) &&
    priorProbs.outperform_buy >= 0 &&
    priorProbs.neutral_hold > 0 &&
    priorProbs.underperform_sell >= 0
  ) {
    const p0Sum = priorProbs.outperform_buy + priorProbs.neutral_hold + priorProbs.underperform_sell;
    if (p0Sum > 0 && Number.isFinite(p0Sum)) {
      const p0b = priorProbs.outperform_buy / p0Sum;
      const p0h = priorProbs.neutral_hold / p0Sum;
      const p0s = priorProbs.underperform_sell / p0Sum;
      bVert = (p0s * rLoss - p0b * rWin) / p0h;
      mu0 = p0b * rWin + p0h * bVert - p0s * rLoss;
    }
  }

  const signF = f >= 0 ? 1 : -1;
  const absF = Math.abs(f);
  const raw1 = 1 + absF * (signF * (rWin - mu0) - c);
  const raw2 = 1 + absF * (signF * (bVert - mu0) - c);
  const raw3 = 1 + absF * (signF * (-rLoss - mu0) - c);
  if ((nb > 0 && raw1 <= 0) || (nh > 0 && raw2 <= 0) || (ns > 0 && raw3 <= 0)) {
    return null;
  }
  const gTrade =
    (nb > 0 ? nb * Math.log(raw1) : 0) +
    (nh > 0 ? nh * Math.log(raw2) : 0) +
    (ns > 0 ? ns * Math.log(raw3) : 0);
  return Number.isFinite(gTrade) ? gTrade * tradesPerYear * 100 : null;
}

/**
 * Formats an institutional execution rationale line consistent with backend Kelly decisions.
 */
export function formatExecutionRationale(params: {
  action?: string;
  hasRecommendation?: boolean;
  winningEngine?: string;
  executionMode?: string;
  unconstrainedKellyPct: number;
  pBuy?: number | null;
  pSell?: number | null;
  frictionBps: number;
  kappa: number | null;
}): string {
  if (params.executionMode?.includes("UNREADY") || params.winningEngine === "NONE") {
    return "UNREADY: Model checkpoint or calibrated features missing (neutral HOLD enforced).";
  }
  if (params.hasRecommendation === false || !params.action) {
    return "UNAVAILABLE: Execution recommendation omitted from engine signal frame.";
  }
  const fStr = finiteOr(params.unconstrainedKellyPct, 0).toFixed(2);
  const fmtProb = (v: number | null | undefined) =>
    typeof v === "number" && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "N/A";
  const pBuyStr = fmtProb(params.pBuy);
  const pSellStr = fmtProb(params.pSell);
  const bpsStr = Math.round(finiteOr(params.frictionBps, 15));
  const kStr =
    typeof params.kappa === "number" && Number.isFinite(params.kappa)
      ? clampKappa(params.kappa).toFixed(2)
      : "N/A";
  if (params.action === "HOLD") {
    return `HOLD RATIONALE: Centered Kelly f*=${fStr}% below 0.50% hurdle (P(Buy)=${pBuyStr}, P(Sell)=${pSellStr}, cost=${bpsStr} bps)`;
  }
  if (params.action === "BUY") {
    return `ALLOCATE RATIONALE: Centered Kelly f*=${fStr}% > 0.50% (P(Buy)=${pBuyStr}, cost=${bpsStr} bps); sized with κ=${kStr}`;
  }
  if (params.action === "SELL") {
    if (params.executionMode === "LONG_SHORT") {
      return `SHORT RATIONALE: Downside breakdown P(Sell)=${pSellStr} exceeds prior threshold; short sized at f*=${fStr}% with κ=${kStr}`;
    }
    return `EXIT RATIONALE: Downside breakdown P(Sell)=${pSellStr} exceeds prior risk threshold — LONG_ONLY flat (0.00%)`;
  }
  return `UNAVAILABLE: Unsupported action (${params.action}) in engine signal frame.`;
}

/**
 * Computes annual Revenue CAGR across fiscal filings, preferring exact `period_end_date` calendar year
 * (avoiding 52/53-week Dec/Jan label-skip distortions) and sorting on a common time basis.
 */
export function computeRevenueCagrPct(
  filings: Array<{ period: string; period_end_date?: string }>,
  revValues: Record<string, number | null> | undefined
): string {
  if (!filings || filings.length < 2 || !revValues) return "—";
  const parsed: Array<{
    datedYear?: number;
    labelYear?: number;
    val: number;
  }> = [];
  const phaseOffsets: number[] = [];

  for (const f of filings) {
    const v = revValues[f.period];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      const fyMatch = f.period.match(/(?:FY)?((?:19|20)\d{2})\b/i);
      const labelYear = fyMatch && Number.isFinite(Number(fyMatch[1])) ? Number(fyMatch[1]) : undefined;
      let datedYear: number | undefined;
      if (f.period_end_date) {
        const ms = Date.parse(f.period_end_date);
        if (Number.isFinite(ms)) {
          datedYear = 1970 + ms / (365.2425 * 86400 * 1000);
        }
      }
      if (datedYear !== undefined && labelYear !== undefined) {
        phaseOffsets.push(datedYear - labelYear);
      }
      if (datedYear !== undefined || labelYear !== undefined) {
        parsed.push({ datedYear, labelYear, val: v });
      }
    }
  }

  if (parsed.length < 2) return "—";
  const avgOffset =
    phaseOffsets.length > 0
      ? phaseOffsets.reduce((s, o) => s + o, 0) / phaseOffsets.length
      : (() => {
          const datedSorted = parsed
            .map((p) => p.datedYear)
            .filter((y): y is number => y !== undefined)
            .sort((a, b) => a - b);
          return datedSorted.length > 0 ? datedSorted[0] - Math.round(datedSorted[0]) : 0;
        })();

  const pts = parsed
    .map((p) => ({
      year: p.datedYear !== undefined ? p.datedYear : p.labelYear! + avgOffset,
      val: p.val,
    }))
    .sort((a, b) => a.year - b.year);

  const start = pts[0];
  const end = pts[pts.length - 1];

  const rawSpan = end.year - start.year;
  const roundedYears = Math.round(rawSpan);
  const isWholeFiscalSpan = roundedYears >= 1 && Math.abs(rawSpan - roundedYears) <= 0.12;
  const effSpan = isWholeFiscalSpan ? roundedYears : rawSpan;
  if (!(effSpan > 0.25) || !(start.val > 0)) return "—";
  const cagr = (Math.pow(end.val / start.val, 1 / effSpan) - 1) * 100;
  const spanLabel = isWholeFiscalSpan ? `${roundedYears}Y` : `${effSpan.toFixed(1)}Y`;
  return Number.isFinite(cagr) ? `${cagr >= 0 ? "+" : ""}${cagr.toFixed(1)}% (${spanLabel})` : "—";
}

function isValidDateEpochSec(epochSec: number): boolean {
  return Number.isFinite(epochSec) && !Number.isNaN(new Date(epochSec * 1000).getTime());
}

function getEtParts(epochSec: number): { dateStr: string; weekday: string; minutesOfDay: number; second: number } {
  const safeDate = isValidDateEpochSec(epochSec) ? new Date(epochSec * 1000) : new Date();
  const parts = ET_DATETIME_FMT.formatToParts(safeDate);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  const second = Number(get("second"));
  return {
    dateStr: `${get("year")}-${get("month")}-${get("day")}`,
    weekday: get("weekday"),
    minutesOfDay: hour * 60 + minute,
    second,
  };
}

/**
 * Returns true if the UTC epoch second falls within Mon-Fri 09:30..16:00 America/New_York.
 */
export function isUsEquityRegularSessionEt(epochSec: number, includeCloseMinute: boolean = false): boolean {
  if (!isValidDateEpochSec(epochSec)) return false;
  const { weekday, minutesOfDay } = getEtParts(epochSec);
  if (weekday === "Sat" || weekday === "Sun") return false;
  return includeCloseMinute
    ? minutesOfDay >= 9 * 60 + 30 && minutesOfDay <= 16 * 60
    : minutesOfDay >= 9 * 60 + 30 && minutesOfDay < 16 * 60;
}

function resolveValidTickTimestampMs(tick: TickData | null): number | null {
  if (!tick) return null;
  const hasExplicitObs = tick.observation_timestamp_ms !== undefined && tick.observation_timestamp_ms !== null;
  const hasExplicitTs = tick.timestamp_ms !== undefined && tick.timestamp_ms !== null;
  const obsTs =
    typeof tick.observation_timestamp_ms === "number" &&
    Number.isFinite(tick.observation_timestamp_ms) &&
    tick.observation_timestamp_ms > 0 &&
    isValidDateEpochSec(tick.observation_timestamp_ms / 1000)
      ? tick.observation_timestamp_ms
      : undefined;
  const msgTs =
    typeof tick.timestamp_ms === "number" &&
    Number.isFinite(tick.timestamp_ms) &&
    tick.timestamp_ms > 0 &&
    isValidDateEpochSec(tick.timestamp_ms / 1000)
      ? tick.timestamp_ms
      : undefined;
  if ((hasExplicitObs && obsTs === undefined) || (hasExplicitTs && msgTs === undefined)) {
    return null;
  }
  const rawTsMs = obsTs ?? msgTs ?? Date.now();
  return isValidDateEpochSec(Math.floor(rawTsMs / 1000)) ? rawTsMs : null;
}

/**
 * Merges a live tick into OHLCV bars safely:
 * - For `1D`, updates or opens the matching daily string bar (`YYYY-MM-DD`).
 * - For `1H`/`4H`, updates/opens NY session-aligned buckets ONLY during active US regular session
 *   when `tick.date` matches the current ET session date, returning original reference when skipped.
 */
export function mergeLiveTickIntoBars(
  targetBars: OHLCVBar[],
  tick: TickData | null,
  tf: "1H" | "4H" | "1D",
  options?: { snapshotTimestampMs?: number }
): OHLCVBar[] {
  if (targetBars.length === 0 || !tick || typeof tick.price !== "number" || !Number.isFinite(tick.price) || tick.price <= 0) {
    return targetBars;
  }
  const lastRaw = targetBars[targetBars.length - 1];
  const rawTsMs = resolveValidTickTimestampMs(tick);
  if (rawTsMs === null) {
    return targetBars;
  }
  if (
    options?.snapshotTimestampMs !== undefined &&
    Number.isFinite(options.snapshotTimestampMs) &&
    rawTsMs <= options.snapshotTimestampMs
  ) {
    return targetBars;
  }
  const tickSec = Math.floor(rawTsMs / 1000);
  const et = getEtParts(tickSec);

  if (tf === "1D" && typeof lastRaw.time === "string") {
    const tickDate = typeof tick.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(tick.date)
      ? tick.date
      : et.dateStr;
    if (tickDate < lastRaw.time) {
      return targetBars;
    }
    const out = targetBars.map((b) => ({ ...b }));
    const last = out[out.length - 1];
    const openCand =
      typeof tick.open === "number" && Number.isFinite(tick.open) && tick.open > 0
        ? tick.open
        : tick.price;
    const hiCand = typeof tick.high === "number" && Number.isFinite(tick.high) ? tick.high : tick.price;
    const loCand = typeof tick.low === "number" && Number.isFinite(tick.low) && tick.low > 0 ? tick.low : tick.price;
    const volCand = typeof tick.volume === "number" && Number.isFinite(tick.volume) && tick.volume >= 0 ? tick.volume : 0;

    if (tickDate > last.time) {
      out.push({
        time: tickDate,
        open: openCand,
        high: Math.max(hiCand, tick.price, openCand),
        low: Math.min(loCand, tick.price, openCand),
        close: tick.price,
        volume: volCand,
      });
    } else {
      last.high = Math.max(last.high, tick.price, hiCand);
      last.low = Math.min(last.low, tick.price, loCand);
      last.close = tick.price;
      if (volCand > 0) last.volume = Math.max(last.volume, volCand);
    }
    return out;
  }

  if (tf !== "1D" && typeof lastRaw.time === "number" && Number.isFinite(lastRaw.time)) {
    if (!isUsEquityRegularSessionEt(tickSec)) {
      return targetBars;
    }
    if (!tick.date || !/^\d{4}-\d{2}-\d{2}$/.test(tick.date) || tick.date !== et.dateStr) {
      return targetBars;
    }

    let bucket: number;
    if (tf === "1H") {
      // Align 1H bucket to the loaded series bar phase (:30 ET for US equities)
      const phase = ((lastRaw.time % 3600) + 3600) % 3600;
      bucket = phase + 3600 * Math.floor((tickSec - phase) / 3600);
    } else {
      // DST-invariant 4H NY calendar alignment matching backend pandas resample("4h")
      const bucketIdx4h = Math.floor(et.minutesOfDay / 240);
      const slotStartMin = bucketIdx4h * 240;
      const lastEt = getEtParts(lastRaw.time);
      const lastIdx4h = Math.floor(lastEt.minutesOfDay / 240);
      if (et.dateStr === lastEt.dateStr && bucketIdx4h === lastIdx4h) {
        bucket = lastRaw.time;
      } else {
        bucket = tickSec - ((et.minutesOfDay - slotStartMin) * 60 + et.second);
      }
    }

    if (bucket < lastRaw.time) {
      return targetBars;
    }
    const out = targetBars.map((b) => ({ ...b }));
    const last = out[out.length - 1];
    if (bucket > lastRaw.time) {
      out.push({
        time: bucket,
        open: tick.price,
        high: tick.price,
        low: tick.price,
        close: tick.price,
        volume: 0,
      });
    } else {
      last.high = Math.max(last.high, tick.price);
      last.low = Math.min(last.low, tick.price);
      last.close = tick.price;
    }
    return out;
  }

  return targetBars;
}

export interface LiveBarTickEntry {
  tsMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface LiveBarObservation {
  ticks: LiveBarTickEntry[];
}

const MAX_LIVE_OBS_BARS = 32;
const MAX_LIVE_OBS_TICKS_PER_BAR = 1000;

export function buildLiveBarTickEntry(
  bar: OHLCVBar,
  tick: TickData,
  tf: "1H" | "4H" | "1D",
  openedBar: boolean
): LiveBarTickEntry | null {
  const tsMs = resolveValidTickTimestampMs(tick);
  if (tsMs === null || !Number.isFinite(tick.price) || tick.price <= 0) return null;
  const hi =
    tf === "1D" && typeof tick.high === "number" && Number.isFinite(tick.high)
      ? Math.max(tick.price, tick.high)
      : tick.price;
  const lo =
    tf === "1D" && typeof tick.low === "number" && Number.isFinite(tick.low) && tick.low > 0
      ? Math.min(tick.price, tick.low)
      : tick.price;
  const openVal = openedBar && Number.isFinite(bar.open) && bar.open > 0 ? bar.open : tick.price;
  const tickVol =
    tf === "1D" && typeof tick.volume === "number" && Number.isFinite(tick.volume) && tick.volume > 0
      ? tick.volume
      : 0;
  return {
    tsMs,
    open: openVal,
    high: Math.max(hi, openVal),
    low: Math.min(lo, openVal),
    close: tick.price,
    volume: tickVol,
  };
}

export function recordLiveBarObservation(
  map: Map<string | number, LiveBarObservation>,
  barTime: string | number,
  entry: LiveBarTickEntry
): void {
  const existing = map.get(barTime);
  if (!existing) {
    if (map.size >= MAX_LIVE_OBS_BARS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
    map.set(barTime, { ticks: [entry] });
    return;
  }
  const ticks = existing.ticks;
  if (ticks.length > 0 && ticks[ticks.length - 1].tsMs === entry.tsMs) {
    ticks[ticks.length - 1] = entry;
  } else {
    ticks.push(entry);
    if (ticks.length > MAX_LIVE_OBS_TICKS_PER_BAR) {
      ticks.splice(0, ticks.length - MAX_LIVE_OBS_TICKS_PER_BAR);
    }
  }
}

export function pruneLiveBarObservations(
  map: Map<string | number, LiveBarObservation>,
  cutoffMs: number
): void {
  if (cutoffMs > 0) {
    for (const [barTime, obs] of map.entries()) {
      const retained = obs.ticks.filter((t) => t.tsMs > cutoffMs);
      if (retained.length === 0) {
        map.delete(barTime);
      } else if (retained.length !== obs.ticks.length) {
        obs.ticks = retained;
      }
    }
  }
  while (map.size > MAX_LIVE_OBS_BARS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

/**
 * Merges `currentTick` onto `snapshotBars` and retains strictly post-snapshot live observations
 * (`tsMs > snapshotTimestampMs`) across all affected bars (including prior bars after rollover
 * and newer cumulative volumes), preserving newest eligible close and OHLC range invariants.
 */
export function reconcileSnapshotWithLiveBars(
  snapshotBars: OHLCVBar[],
  currentTick: TickData | null,
  tf: "1H" | "4H" | "1D",
  liveObs: ReadonlyMap<string | number, LiveBarObservation>,
  snapshotTimestampMs?: number | null
): OHLCVBar[] {
  const effSnapMs =
    typeof snapshotTimestampMs === "number" && Number.isFinite(snapshotTimestampMs) && snapshotTimestampMs > 0
      ? snapshotTimestampMs
      : 0;
  const merged = mergeLiveTickIntoBars(snapshotBars, currentTick, tf, {
    snapshotTimestampMs: effSnapMs > 0 ? effSnapMs : undefined,
  });
  if (merged.length === 0 || liveObs.size === 0) return merged;

  const tickAccepted = merged !== snapshotBars;
  const acceptedBucketTime = tickAccepted ? merged[merged.length - 1].time : undefined;
  const acceptedTickTsMs = tickAccepted ? resolveValidTickTimestampMs(currentTick) : null;

  const snapTimes = new Set(snapshotBars.map((b) => b.time));
  const lastSnapTime = snapshotBars.length > 0 ? snapshotBars[snapshotBars.length - 1].time : undefined;
  const out = merged.map((b) => ({ ...b }));
  const seenTimes = new Set<string | number>(out.map((b) => b.time));

  const summarize = (entries: LiveBarTickEntry[]) => {
    const sorted = [...entries].sort((a, b) => a.tsMs - b.tsMs);
    let hi = -Infinity;
    let lo = Infinity;
    let vol = 0;
    for (const e of sorted) {
      if (e.high > hi) hi = e.high;
      if (e.low < lo) lo = e.low;
      if (e.volume > vol) vol = e.volume;
    }
    const open = sorted[0].open;
    const close = sorted[sorted.length - 1].close;
    return {
      open,
      high: Math.max(hi, open, close),
      low: Math.min(lo, open, close),
      close,
      volume: vol,
      maxTsMs: sorted[sorted.length - 1].tsMs,
    };
  };

  for (const b of out) {
    const obs = liveObs.get(b.time);
    if (!obs) continue;
    const eligible = obs.ticks.filter((t) => t.tsMs > effSnapMs);
    if (eligible.length === 0) continue;
    const s = summarize(eligible);
    b.high = Math.max(b.high, s.high);
    b.low = Math.min(b.low, s.low);
    b.volume = Math.max(b.volume, s.volume);
    const currentTickIsNewer =
      tickAccepted &&
      b.time === acceptedBucketTime &&
      acceptedTickTsMs !== null &&
      acceptedTickTsMs > s.maxTsMs;
    if (!currentTickIsNewer) {
      b.close = s.close;
    }
    if (!snapTimes.has(b.time)) {
      b.open = s.open;
    }
    b.high = Math.max(b.high, b.open, b.close);
    b.low = Math.min(b.low, b.open, b.close);
  }

  if (lastSnapTime !== undefined) {
    let added = false;
    for (const [barTime, obs] of liveObs.entries()) {
      if (seenTimes.has(barTime)) continue;
      if (typeof barTime !== typeof lastSnapTime || barTime <= lastSnapTime) continue;
      const eligible = obs.ticks.filter((t) => t.tsMs > effSnapMs);
      if (eligible.length === 0) continue;
      const s = summarize(eligible);
      seenTimes.add(barTime);
      added = true;
      out.push({
        time: barTime,
        open: s.open,
        high: Math.max(s.high, s.open, s.close),
        low: Math.min(s.low, s.open, s.close),
        close: s.close,
        volume: s.volume,
      });
    }
    if (added) {
      out.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
    }
  }

  return out;
}

/**
 * Shallow content equality check across all rows to skip redundant DOM updates on identical ticks.
 */
export function rowsHaveChanged(prev: HistoricalPriceRow[], next: HistoricalPriceRow[]): boolean {
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.date !== b.date ||
      !Object.is(a.open, b.open) ||
      !Object.is(a.high, b.high) ||
      !Object.is(a.low, b.low) ||
      !Object.is(a.close, b.close) ||
      !Object.is(a.vwap, b.vwap) ||
      !Object.is(a.volume, b.volume) ||
      !Object.is(a.overnight_return, b.overnight_return) ||
      !Object.is(a.intraday_return, b.intraday_return) ||
      !Object.is(a.total_return, b.total_return)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Computes normalized percentage coordinates for ANR Wall Street target price range track.
 */
export function computeTargetTrackGeometry(params: {
  low: number;
  high: number;
  current: number;
  mean: number;
  median?: number | null;
  clampMin?: number;
  clampMax?: number;
}) {
  const cMin = params.clampMin ?? 0;
  const cMax = params.clampMax ?? 100;
  const vals = [params.low, params.high, params.current, params.mean];
  if (typeof params.median === "number" && Number.isFinite(params.median)) {
    vals.push(params.median);
  }
  const finiteVals = vals.filter((v) => typeof v === "number" && Number.isFinite(v));
  const minBound = finiteVals.length > 0 ? Math.min(...finiteVals) : 0;
  const maxBound = finiteVals.length > 0 ? Math.max(...finiteVals) : 1;
  const span = Math.max(0.01, maxBound - minBound);
  const toPct = (v: number) =>
    Number.isFinite(v) ? Math.max(cMin, Math.min(cMax, ((v - minBound) / span) * 100)) : cMin;
  const curPct = toPct(params.current);
  const meanPct = toPct(params.mean);
  return {
    curPct,
    meanPct,
    medPct: typeof params.median === "number" && Number.isFinite(params.median) ? toPct(params.median) : null,
    lowPct: toPct(params.low),
    highPct: toPct(params.high),
    barLeft: Math.min(curPct, meanPct),
    barWidth: Math.abs(meanPct - curPct),
    isDownside: params.mean < params.current,
  };
}

/**
 * Expands candlestick autoscale priceRange cleanly to include valid TP/SL triple barriers.
 */
export function mergeBarrierAutoscale(
  baseRange: { minValue: number; maxValue: number } | null | undefined,
  tp: number | null | undefined,
  sl: number | null | undefined,
  padPct: number = 0.005
): { minValue: number; maxValue: number } | null {
  if (!baseRange) return null;
  if (
    !Number.isFinite(baseRange.minValue) ||
    !Number.isFinite(baseRange.maxValue) ||
    typeof tp !== "number" ||
    typeof sl !== "number" ||
    !Number.isFinite(tp) ||
    !Number.isFinite(sl) ||
    !Number.isFinite(padPct) ||
    padPct < 0 ||
    tp <= 0 ||
    sl <= 0 ||
    tp === sl
  ) {
    return baseRange;
  }
  const lowBarrier = Math.min(tp, sl);
  const highBarrier = Math.max(tp, sl);
  return {
    minValue: Math.min(baseRange.minValue, lowBarrier * (1 - padPct)),
    maxValue: Math.max(baseRange.maxValue, highBarrier * (1 + padPct)),
  };
}
