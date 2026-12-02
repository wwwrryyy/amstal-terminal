<script lang="ts">
  import { onMount, onDestroy, untrack } from "svelte";
  import {
    createChart,
    ColorType,
    CrosshairMode,
    LineStyle,
    type IChartApi,
    type ISeriesApi,
    type IPriceLine,
    type SeriesMarker,
    type Time,
  } from "lightweight-charts";
  import { ipcService } from "../lib/ipc";
  import { buildLiveBarTickEntry, mergeBarrierAutoscale, mergeLiveTickIntoBars, pruneLiveBarObservations, reconcileSnapshotWithLiveBars, recordLiveBarObservation, type LiveBarObservation } from "../lib/terminalMath";
  import type { ColorChannel, OHLCVBar, QARESignalFrame, TickData } from "../lib/types";

  let {
    ticker = "NVDA",
    channel = "BLUE",
    isMaximized = false,
    onToggleMaximize,
    onChannelChange,
    onSwitchFunction,
  }: {
    ticker?: string;
    channel?: ColorChannel;
    isMaximized?: boolean;
    onToggleMaximize?: () => void;
    onChannelChange?: (ch: ColorChannel) => void;
    onSwitchFunction?: (mnemonic: string) => void;
  } = $props();

  const channelColors: Record<ColorChannel, { bg: string; text: string; border: string }> = {
    BLUE: { bg: "bg-[#00D2FF]/20", text: "text-[#00D2FF]", border: "border-[#00D2FF]/40" },
    AMBER: { bg: "bg-[#FF9E00]/20", text: "text-[#FF9E00]", border: "border-[#FF9E00]/40" },
    GREEN: { bg: "bg-[#00E676]/20", text: "text-[#00E676]", border: "border-[#00E676]/40" },
    RED: { bg: "bg-[#FF3366]/20", text: "text-[#FF3366]", border: "border-[#FF3366]/40" },
    UNLINKED: { bg: "bg-[#64748B]/20", text: "text-[#64748B]", border: "border-[#64748B]/40" },
  };

  function cycleChannel() {
    if (!onChannelChange) return;
    const channels: ColorChannel[] = ["BLUE", "AMBER", "GREEN", "RED", "UNLINKED"];
    const nextIdx = (channels.indexOf(channel) + 1) % channels.length;
    onChannelChange(channels[nextIdx]);
  }

  let chartContainer: HTMLDivElement | null = $state(null);
  let chart: IChartApi | null = null;
  let candleSeries: ISeriesApi<"Candlestick"> | null = null;
  let volumeSeries: ISeriesApi<"Histogram"> | null = null;

  // Price lines for Triple Barriers
  let tpLine: IPriceLine | null = null;
  let slLine: IPriceLine | null = null;
  let entryLine: IPriceLine | null = null;

  // Options
  let timeframe = $state<"1H" | "4H" | "1D">("1D");
  let showBarriers = $state(true);
  let showVolume = $state(true);

  // Crosshair hover DOM refs & cached state (bypasses Svelte reactive scheduling during pointer sweeps)
  let hoverBarEl: HTMLDivElement | null = null;
  let hoverIdleEl: HTMLDivElement | null = null;
  let hoverDateEl: HTMLElement | null = null;
  let hoverOpenEl: HTMLElement | null = null;
  let hoverHighEl: HTMLElement | null = null;
  let hoverLowEl: HTMLElement | null = null;
  let hoverCloseEl: HTMLElement | null = null;
  let hoverVolEl: HTMLElement | null = null;
  let isHoverVisible = false;
  let lastHoverDate = "—";
  let lastHoverOpen = "$0.00";
  let lastHoverHigh = "$0.00";
  let lastHoverLow = "$0.00";
  let lastHoverClose = "$0.00";
  let lastHoverVol = "—";

  // Active signal & tick
  let currentSignal = $state.raw<QARESignalFrame | null>(ipcService.getSignal("NVDA"));
  let currentTick = $state.raw<TickData | null>(ipcService.getTick("NVDA"));
  let connState = $state<string>(ipcService.connectionState);
  let isLoading = $state<boolean>(false);

  function formatHoverVolume(vol: number | undefined): string {
    if (vol === undefined || !Number.isFinite(vol) || vol <= 0) return "—";
    if (vol >= 1_000_000_000) return `${(vol / 1_000_000_000).toFixed(2)}B`;
    if (vol >= 1_000_000) return `${(vol / 1_000_000).toFixed(2)}M`;
    if (vol >= 1_000) return `${(vol / 1_000).toFixed(1)}K`;
    return String(Math.round(vol));
  }

  let resizeObserver: ResizeObserver | null = null;
  let unsubscribeIpc: (() => void) | null = null;
  let unsubscribeStatus: (() => void) | null = null;
  let bars = $state.raw<OHLCVBar[]>([]);
  let barByTime = new Map<string | number, OHLCVBar>();
  let hoverRafId: number | null = null;
  let resizeRafId: number | null = null;
  let pendingResizeDims: { width: number; height: number } | null = null;
  const pendingHoverSample = {
    active: false,
    time: "" as Time,
    open: 0,
    high: 0,
    low: 0,
    close: 0,
    volNum: undefined as number | undefined,
  };
  let cachedHoverTimeKey: Time | undefined = undefined;
  let cachedHoverTimeStr: string = "";

  interface QueuedHoverMove {
    target: EventTarget | null;
    clientX: number;
    clientY: number;
    screenX: number;
    screenY: number;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
  }

  let moveReplayRafId: number | null = null;
  let hoverMoveLocked = false;
  let pendingQueuedMove: QueuedHoverMove | null = null;
  let replayedMoveEvent: MouseEvent | null = null;
  let moveCaptureContainer: HTMLDivElement | null = null;

  function clearMoveThrottleState() {
    if (moveReplayRafId !== null) {
      cancelAnimationFrame(moveReplayRafId);
      moveReplayRafId = null;
    }
    hoverMoveLocked = false;
    pendingQueuedMove = null;
    replayedMoveEvent = null;
  }

  function flushQueuedMouseMove() {
    moveReplayRafId = null;
    hoverMoveLocked = false;
    const queued = pendingQueuedMove;
    if (!queued || !chartContainer) return;
    pendingQueuedMove = null;
    hoverMoveLocked = true;
    moveReplayRafId = requestAnimationFrame(flushQueuedMouseMove);
    const targetEl =
      queued.target instanceof Element && queued.target.isConnected
        ? queued.target
        : (chartContainer.querySelector("canvas") ?? chartContainer);
    const synth = new MouseEvent("mousemove", {
      bubbles: true,
      cancelable: false,
      view: window,
      clientX: queued.clientX,
      clientY: queued.clientY,
      screenX: queued.screenX,
      screenY: queued.screenY,
      ctrlKey: queued.ctrlKey,
      altKey: queued.altKey,
      shiftKey: queued.shiftKey,
      metaKey: queued.metaKey,
      button: 0,
      buttons: 0,
    });
    replayedMoveEvent = synth;
    try {
      targetEl.dispatchEvent(synth);
    } finally {
      if (replayedMoveEvent === synth) {
        replayedMoveEvent = null;
      }
    }
  }

  function handleContainerMouseMoveCapture(e: MouseEvent) {
    if (e === replayedMoveEvent) {
      replayedMoveEvent = null;
      return;
    }
    if (e.buttons !== 0) {
      clearMoveThrottleState();
      return;
    }
    // Cap raw 120-240Hz pointer move delivery to 1 event per frame (leading-edge immediate, trailing coalesced)
    if (!hoverMoveLocked) {
      hoverMoveLocked = true;
      moveReplayRafId = requestAnimationFrame(flushQueuedMouseMove);
      return;
    }
    e.stopImmediatePropagation();
    pendingQueuedMove = {
      target: e.target,
      clientX: e.clientX,
      clientY: e.clientY,
      screenX: e.screenX,
      screenY: e.screenY,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      shiftKey: e.shiftKey,
      metaKey: e.metaKey,
    };
  }

  function handleContainerPointerResetCapture() {
    clearMoveThrottleState();
  }

  function detachMoveCaptureListeners() {
    if (moveCaptureContainer) {
      moveCaptureContainer.removeEventListener("mousemove", handleContainerMouseMoveCapture, true);
      moveCaptureContainer.removeEventListener("mouseleave", handleContainerPointerResetCapture, true);
      moveCaptureContainer.removeEventListener("mousedown", handleContainerPointerResetCapture, true);
      moveCaptureContainer = null;
    }
    clearMoveThrottleState();
  }

  function formatHoverTime(rawTime: Time): string {
    if (rawTime === cachedHoverTimeKey) return cachedHoverTimeStr;
    cachedHoverTimeKey = rawTime;
    cachedHoverTimeStr =
      typeof rawTime === "number"
        ? new Date(rawTime * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC"
        : String(rawTime);
    return cachedHoverTimeStr;
  }

  function setHoverVisible(visible: boolean) {
    if (visible === isHoverVisible) return;
    isHoverVisible = visible;
    if (hoverBarEl) {
      hoverBarEl.classList.toggle("opacity-100", visible);
      hoverBarEl.classList.toggle("opacity-0", !visible);
      hoverBarEl.classList.toggle("pointer-events-none", !visible);
    }
    if (hoverIdleEl) {
      hoverIdleEl.classList.toggle("opacity-100", !visible);
      hoverIdleEl.classList.toggle("opacity-0", visible);
      hoverIdleEl.classList.toggle("pointer-events-none", visible);
    }
  }

  function flushHoverUpdate() {
    hoverRafId = null;
    if (!pendingHoverSample.active) {
      setHoverVisible(false);
      return;
    }
    const barMatch =
      typeof pendingHoverSample.time === "string" || typeof pendingHoverSample.time === "number"
        ? barByTime.get(pendingHoverSample.time)
        : undefined;
    const volVal = pendingHoverSample.volNum !== undefined ? pendingHoverSample.volNum : barMatch?.volume;
    const timeStr = formatHoverTime(pendingHoverSample.time);
    const openStr = `$${pendingHoverSample.open.toFixed(2)}`;
    const highStr = `$${pendingHoverSample.high.toFixed(2)}`;
    const lowStr = `$${pendingHoverSample.low.toFixed(2)}`;
    const closeStr = `$${pendingHoverSample.close.toFixed(2)}`;
    const volStr = formatHoverVolume(volVal);

    if (hoverDateEl && timeStr !== lastHoverDate) {
      hoverDateEl.textContent = timeStr;
      lastHoverDate = timeStr;
    }
    if (hoverOpenEl && openStr !== lastHoverOpen) {
      hoverOpenEl.textContent = openStr;
      lastHoverOpen = openStr;
    }
    if (hoverHighEl && highStr !== lastHoverHigh) {
      hoverHighEl.textContent = highStr;
      lastHoverHigh = highStr;
    }
    if (hoverLowEl && lowStr !== lastHoverLow) {
      hoverLowEl.textContent = lowStr;
      lastHoverLow = lowStr;
    }
    if (hoverCloseEl && closeStr !== lastHoverClose) {
      hoverCloseEl.textContent = closeStr;
      lastHoverClose = closeStr;
    }
    if (hoverVolEl && volStr !== lastHoverVol) {
      hoverVolEl.textContent = volStr;
      lastHoverVol = volStr;
    }
    setHoverVisible(true);
  }

  function cancelPendingAnimationFrames() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (hoverRafId !== null) {
      cancelAnimationFrame(hoverRafId);
      hoverRafId = null;
    }
    if (resizeRafId !== null) {
      cancelAnimationFrame(resizeRafId);
      resizeRafId = null;
    }
    pendingCandleUpdate = null;
    pendingHoverSample.active = false;
    pendingResizeDims = null;
  }

  function initChart() {
    if (!chartContainer) return;

    detachMoveCaptureListeners();
    cancelPendingAnimationFrames();
    if (chart) {
      chart.remove();
      chart = null;
    }

    const { clientWidth, clientHeight } = chartContainer;

    chart = createChart(chartContainer, {
      width: clientWidth || 600,
      height: clientHeight || 380,
      layout: {
        background: { type: ColorType.Solid, color: "#06090F" },
        textColor: "#5E6D82",
        fontFamily: "'JetBrains Mono', 'SF Mono', Consolas, monospace",
        fontSize: 11,
        attributionLogo: false,
      },
      watermark: {
        visible: false,
      },
      grid: {
        vertLines: { color: "#0B1019", style: LineStyle.Solid },
        horzLines: { color: "#0B1019", style: LineStyle.Solid },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: "rgba(0, 210, 255, 0.55)",
          width: 1,
          style: LineStyle.Solid,
          labelBackgroundColor: "#121824",
        },
        horzLine: {
          color: "rgba(0, 210, 255, 0.55)",
          width: 1,
          style: LineStyle.Solid,
          labelBackgroundColor: "#121824",
        },
      },
      rightPriceScale: {
        borderColor: "#172033",
        entireTextOnly: true,
        ticksVisible: true,
        scaleMargins: {
          top: 0.14,
          bottom: 0.22,
        },
      },
      timeScale: {
        borderColor: "#172033",
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 14, // 14 bars forward buffer for the 10D vertical time barrier
      },
    });

    candleSeries = chart.addCandlestickSeries({
      upColor: "#00E676",
      downColor: "#FF3366",
      borderUpColor: "#00E676",
      borderDownColor: "#FF3366",
      wickUpColor: "#00E676",
      wickDownColor: "#FF3366",
      autoscaleInfoProvider: (original: () => any) => {
        const res = original();
        if (showBarriers && currentSignal?.execution_recommendation) {
          const rec = currentSignal.execution_recommendation;
          const expanded = mergeBarrierAutoscale(
            res?.priceRange,
            rec.dynamic_take_profit,
            rec.dynamic_stop_loss,
            0.015
          );
          if (expanded) {
            return {
              priceRange: expanded,
              margins: res?.margins,
            };
          }
        }
        return res;
      },
    });

    volumeSeries = chart.addHistogramSeries({
      priceFormat: { type: "volume" },
      priceScaleId: "volume",
      lastValueVisible: false,
      priceLineVisible: false,
    });

    chart.priceScale("volume").applyOptions({
      scaleMargins: {
        top: 0.82,
        bottom: 0,
      },
      visible: false,
    });

    loadData();

    // Attach frame-gated capture listener so raw 120-240Hz mousemove bursts don't thrash style/layout inside lightweight-charts
    moveCaptureContainer = chartContainer;
    chartContainer.addEventListener("mousemove", handleContainerMouseMoveCapture, true);
    chartContainer.addEventListener("mouseleave", handleContainerPointerResetCapture, true);
    chartContainer.addEventListener("mousedown", handleContainerPointerResetCapture, true);

    // Crosshair hover listener coalesced to 1 DOM update per animation frame without allocating state objects
    chart.subscribeCrosshairMove((param) => {
      if (!param || !param.time || !param.seriesData || !candleSeries) {
        pendingHoverSample.active = false;
      } else {
        const candle = param.seriesData.get(candleSeries) as any;
        if (!candle) {
          pendingHoverSample.active = false;
        } else {
          const volEntry = volumeSeries ? (param.seriesData.get(volumeSeries) as any) : undefined;
          pendingHoverSample.active = true;
          pendingHoverSample.time = param.time;
          pendingHoverSample.open = candle.open;
          pendingHoverSample.high = candle.high;
          pendingHoverSample.low = candle.low;
          pendingHoverSample.close = candle.close;
          pendingHoverSample.volNum = typeof volEntry?.value === "number" ? volEntry.value : undefined;
        }
      }
      if (hoverRafId === null) {
        hoverRafId = requestAnimationFrame(flushHoverUpdate);
      }
    });

    // Resize observer coalesced via requestAnimationFrame with dimension guard
    let lastWidth = 0;
    let lastHeight = 0;
    resizeObserver = new ResizeObserver((entries) => {
      if (!entries || entries.length === 0 || !chart) return;
      const { width, height } = entries[0].contentRect;
      if (width > 0 && height > 0 && (Math.abs(width - lastWidth) > 1 || Math.abs(height - lastHeight) > 1)) {
        lastWidth = width;
        lastHeight = height;
        pendingResizeDims = { width, height };
        if (resizeRafId === null) {
          resizeRafId = requestAnimationFrame(() => {
            resizeRafId = null;
            if (chart && pendingResizeDims) {
              chart.applyOptions(pendingResizeDims);
              pendingResizeDims = null;
            }
          });
        }
      }
    });
    resizeObserver.observe(chartContainer);
  }

  let activeLoadSeq = 0;
  let activeFetchAtMs = 0;
  let activeSnapshotMs = 0;
  let activeSeriesKey = "";
  let liveBarObs = new Map<string | number, LiveBarObservation>();
  let lastAppliedSourceBars: OHLCVBar[] | null = null;

  function hasSourceBarsChanged(prev: OHLCVBar[] | null, next: OHLCVBar[]): boolean {
    if (!prev || prev.length !== next.length) return true;
    for (let i = 0; i < next.length; i++) {
      const a = prev[i];
      const b = next[i];
      if (
        a.time !== b.time ||
        a.open !== b.open ||
        a.high !== b.high ||
        a.low !== b.low ||
        a.close !== b.close ||
        a.volume !== b.volume
      ) {
        return true;
      }
    }
    return false;
  }

  function recordTickContribution(targetBar: OHLCVBar, tick: TickData, openedBar: boolean) {
    const entry = buildLiveBarTickEntry(targetBar, tick, timeframe, openedBar);
    if (entry) {
      recordLiveBarObservation(liveBarObs, targetBar.time, entry);
    }
  }

  function applyBarsToSeries(
    newBars: OHLCVBar[],
    fetchedAtMs?: number | null,
    snapshotTimestampMs?: number | null,
    fitViewport: boolean = true
  ) {
    if (!candleSeries || !volumeSeries || !chart) return;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingCandleUpdate = null;
    lastAppliedSourceBars = newBars.length > 0 ? newBars : null;
    activeFetchAtMs = fetchedAtMs && Number.isFinite(fetchedAtMs) ? fetchedAtMs : 0;
    activeSnapshotMs = snapshotTimestampMs && Number.isFinite(snapshotTimestampMs) ? snapshotTimestampMs : 0;
    if (newBars.length > 0 && currentTick && currentTick.price > 0) {
      const seedMerged = mergeLiveTickIntoBars(newBars, currentTick, timeframe, {
        snapshotTimestampMs: activeSnapshotMs > 0 ? activeSnapshotMs : undefined,
      });
      if (seedMerged !== newBars) {
        const prevLastTime = newBars[newBars.length - 1].time;
        const seededLast = seedMerged[seedMerged.length - 1];
        const openedBar = seedMerged.length > newBars.length || seededLast.time !== prevLastTime;
        recordTickContribution(seededLast, currentTick, openedBar);
      }
    }
    const mergedBars = reconcileSnapshotWithLiveBars(
      newBars,
      currentTick,
      timeframe,
      liveBarObs,
      activeSnapshotMs
    );
    pruneLiveBarObservations(liveBarObs, activeSnapshotMs);
    bars = mergedBars;
    barByTime = new Map(mergedBars.map((b) => [b.time, b]));

    if (bars.length === 0) {
      pendingHoverSample.active = false;
      setHoverVisible(false);
      candleSeries.setData([]);
      volumeSeries.setData([]);
      clearBarriers();
      return;
    }

    const candleData = bars.map((b) => ({
      time: b.time as Time,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
    }));

    const volData = bars.map((b) => ({
      time: b.time as Time,
      value: b.volume,
      color: b.close >= b.open ? "rgba(0, 230, 118, 0.25)" : "rgba(255, 51, 102, 0.25)",
    }));

    candleSeries.setData(candleData);
    if (showVolume) {
      volumeSeries.setData(volData);
    } else {
      volumeSeries.setData([]);
    }

    renderTripleBarriers();
    if (fitViewport) {
      chart.timeScale().fitContent();
    }
  }

  function applySnapIfNewerOrChanged(
    nextBars: OHLCVBar[],
    fetchedAt: number | null | undefined,
    snapshotMs: number | null | undefined
  ) {
    const hadBars = bars.length > 0;
    const needsReload =
      hasSourceBarsChanged(lastAppliedSourceBars, nextBars) ||
      !hadBars ||
      (snapshotMs != null && Number.isFinite(snapshotMs) && snapshotMs > activeSnapshotMs);
    if (needsReload) {
      applyBarsToSeries(nextBars, fetchedAt, snapshotMs, !hadBars);
    } else if (fetchedAt != null && Number.isFinite(fetchedAt) && fetchedAt > activeFetchAtMs) {
      activeFetchAtMs = fetchedAt;
    }
  }

  function loadData() {
    if (!candleSeries || !volumeSeries || !chart) return;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingCandleUpdate = null;
    const count = 90;
    const reqSeq = ++activeLoadSeq;
    const reqSym = ticker.toUpperCase();
    const reqTf = timeframe;
    const seriesKey = `${reqSym}:${reqTf}`;
    if (seriesKey !== activeSeriesKey) {
      activeSeriesKey = seriesKey;
      liveBarObs.clear();
    }

    const cachedSnap = ipcService.getCachedHistoricalCandlesSnapshot(reqSym, reqTf, count);
    if (cachedSnap && cachedSnap.bars.length > 0) {
      isLoading = false;
      applyBarsToSeries(cachedSnap.bars, cachedSnap.fetchedAt, cachedSnap.snapshotMs, true);
    } else {
      applyBarsToSeries([], null, null, true);
    }

    if (ipcService.connectionState === "CONNECTED") {
      if (!cachedSnap || cachedSnap.bars.length === 0) {
        isLoading = true;
      }
      ipcService
        .fetchHistoricalCandles(reqSym, reqTf, count)
        .then((liveBars) => {
          if (activeLoadSeq === reqSeq) {
            const snap = ipcService.getCachedHistoricalCandlesSnapshot(reqSym, reqTf, count);
            if (snap && snap.bars.length > 0) {
              applySnapIfNewerOrChanged(snap.bars, snap.fetchedAt, snap.snapshotMs);
            } else if (liveBars && liveBars.length > 0) {
              const meta = ipcService.getCandleSnapshotMetadata(liveBars);
              applySnapIfNewerOrChanged(liveBars, meta.fetchedAt, meta.snapshotMs);
            }
          }
        })
        .finally(() => {
          if (activeLoadSeq === reqSeq) {
            isLoading = false;
          }
        });
    } else {
      isLoading = false;
    }
  }

  let lastTpPrice = -1;
  let lastSlPrice = -1;
  let lastEntryPrice = -1;
  let lastMarkerTime: Time | null = null;
  let rafId: number | null = null;
  let pendingCandleUpdate: {
    candle: { time: Time; open: number; high: number; low: number; close: number };
    volume?: { time: Time; value: number; color: string };
  } | null = null;

  function scheduleCandleUpdate(
    candle: { time: Time; open: number; high: number; low: number; close: number },
    volume?: { time: Time; value: number; color: string }
  ) {
    pendingCandleUpdate = { candle, volume };
    if (rafId === null) {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (candleSeries && pendingCandleUpdate) {
          try {
            candleSeries.update(pendingCandleUpdate.candle);
            if (showVolume && volumeSeries && pendingCandleUpdate.volume) {
              volumeSeries.update(pendingCandleUpdate.volume);
            }
          } catch {
            // Ignore monotonic mismatch if series reloaded mid-frame
          }
          pendingCandleUpdate = null;
        }
      });
    }
  }

  function clearBarriers() {
    if (!candleSeries) return;
    if (tpLine) {
      candleSeries.removePriceLine(tpLine);
      tpLine = null;
    }
    if (slLine) {
      candleSeries.removePriceLine(slLine);
      slLine = null;
    }
    if (entryLine) {
      candleSeries.removePriceLine(entryLine);
      entryLine = null;
    }
    candleSeries.setMarkers([]);
    lastTpPrice = -1;
    lastSlPrice = -1;
    lastEntryPrice = -1;
    lastMarkerTime = null;
  }

  function renderTripleBarriers() {
    if (!candleSeries) return;

    const rec = currentSignal?.execution_recommendation;
    if (
      !showBarriers ||
      bars.length === 0 ||
      !rec ||
      !(rec.entry_price > 0) ||
      !(rec.dynamic_take_profit > 0) ||
      !(rec.dynamic_stop_loss > 0)
    ) {
      clearBarriers();
      return;
    }

    const hadBarriers = lastTpPrice > 0 && lastSlPrice > 0;
    const prevTp = lastTpPrice;
    const prevSl = lastSlPrice;
    const entryPrice = rec.entry_price;
    const tpPrice = rec.dynamic_take_profit;
    const slPrice = rec.dynamic_stop_loss;

    // 1. Take Profit Barrier (Horizontal Upper) - reuse or update
    if (!tpLine) {
      tpLine = candleSeries.createPriceLine({
        price: tpPrice,
        color: "#00FF66",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: `TP: $${tpPrice.toFixed(2)} (+2.0 ATR)`,
      });
      lastTpPrice = tpPrice;
    } else if (Math.abs(lastTpPrice - tpPrice) >= 0.01) {
      tpLine.applyOptions({
        price: tpPrice,
        title: `TP: $${tpPrice.toFixed(2)} (+2.0 ATR)`,
      });
      lastTpPrice = tpPrice;
    }

    // 2. Entry Price Level - reuse or update
    if (!entryLine) {
      entryLine = candleSeries.createPriceLine({
        price: entryPrice,
        color: "#00D2FF",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: `ENTRY: $${entryPrice.toFixed(2)}`,
      });
      lastEntryPrice = entryPrice;
    } else if (Math.abs(lastEntryPrice - entryPrice) >= 0.01) {
      entryLine.applyOptions({
        price: entryPrice,
        title: `ENTRY: $${entryPrice.toFixed(2)}`,
      });
      lastEntryPrice = entryPrice;
    }

    // 3. Stop Loss Barrier (Horizontal Lower) - reuse or update
    if (!slLine) {
      slLine = candleSeries.createPriceLine({
        price: slPrice,
        color: "#FF3344",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: `SL: $${slPrice.toFixed(2)} (-1.0 ATR)`,
      });
      lastSlPrice = slPrice;
    } else if (Math.abs(lastSlPrice - slPrice) >= 0.01) {
      slLine.applyOptions({
        price: slPrice,
        title: `SL: $${slPrice.toFixed(2)} (-1.0 ATR)`,
      });
      lastSlPrice = slPrice;
    }

    // 4. Vertical Time Barrier marker at last bar (only update on timestamp change)
    const lastBar = bars[bars.length - 1];
    const barTime = lastBar.time as Time;
    if (lastMarkerTime !== barTime) {
      const markers: SeriesMarker<Time>[] = [
        {
          time: barTime,
          position: "aboveBar",
          color: "#FFB000",
          shape: "arrowDown",
          text: "T_0 ENTRY",
        },
      ];
      candleSeries.setMarkers(markers);
      lastMarkerTime = barTime;
    }
    if ((!hadBarriers || tpPrice > prevTp || (prevSl > 0 && slPrice < prevSl)) && chart) {
      chart.priceScale("right").applyOptions({ autoScale: true });
    }
  }

  // Effect to react cleanly to ticker, timeframe & connection changes without tracking live ticks
  $effect(() => {
    const sym = ticker;
    const _tf = timeframe;
    const connected = connState === "CONNECTED";
    void _tf;
    if (sym) {
      untrack(() => {
        currentSignal = ipcService.getSignal(sym);
        currentTick = ipcService.getTick(sym);
        loadData();
        if (connected) {
          ipcService.fetchSignal(sym);
          ipcService.fetchTick(sym);
        }
      });
    }
  });

  onMount(() => {
    initChart();

    unsubscribeIpc = ipcService.subscribe((frame) => {
      const sym = ticker.toUpperCase();
      const tf = timeframe;
      const tfLower = tf.toLowerCase();
      if (frame.ticks && frame.ticks[sym]) {
        const newTick = frame.ticks[sym];
        currentTick = newTick;
        if (candleSeries && bars.length > 0 && newTick.price > 0) {
          const prevLen = bars.length;
          const prevLast = bars[bars.length - 1];
          const nextBars = mergeLiveTickIntoBars(bars, newTick, tf, {
            snapshotTimestampMs: activeSnapshotMs > 0 ? activeSnapshotMs : undefined,
          });
          if (nextBars !== bars) {
            bars = nextBars;
            const updatedLast = bars[bars.length - 1];
            barByTime.set(updatedLast.time, updatedLast);
            const appended = bars.length > prevLen || updatedLast.time !== prevLast.time;
            const changed =
              appended ||
              updatedLast.open !== prevLast.open ||
              updatedLast.high !== prevLast.high ||
              updatedLast.low !== prevLast.low ||
              updatedLast.close !== prevLast.close ||
              updatedLast.volume !== prevLast.volume;
            recordTickContribution(updatedLast, newTick, appended);
            if (changed) {
              scheduleCandleUpdate(
                {
                  time: updatedLast.time as Time,
                  open: updatedLast.open,
                  high: updatedLast.high,
                  low: updatedLast.low,
                  close: updatedLast.close,
                },
                {
                  time: updatedLast.time as Time,
                  value: updatedLast.volume ?? 0,
                  color: updatedLast.close >= updatedLast.open ? "rgba(0, 230, 118, 0.25)" : "rgba(255, 51, 102, 0.25)",
                }
              );
              if (appended) {
                renderTripleBarriers();
              }
            }
          }
        }
      } else if (
        bars.length === 0 ||
        (frame.candles_updated?.ticker === sym && frame.candles_updated?.interval === tfLower)
      ) {
        // Re-check cached live bars without scanning snapshot maps on unrelated panel frames
        const snap = ipcService.getCachedHistoricalCandlesSnapshot(sym, tf, 90);
        if (snap && snap.bars.length > 0) {
          isLoading = false;
          applySnapIfNewerOrChanged(snap.bars, snap.fetchedAt, snap.snapshotMs);
        }
      }
      if (frame.candle_refreshes && frame.candle_refreshes[sym]?.includes(tfLower)) {
        const seqAtStart = activeLoadSeq;
        ipcService.fetchHistoricalCandles(sym, tf, 90, true).then((liveBars) => {
          if (activeLoadSeq === seqAtStart && ticker.toUpperCase() === sym && timeframe === tf) {
            const snap = ipcService.getCachedHistoricalCandlesSnapshot(sym, tf, 90);
            if (snap && snap.bars.length > 0) {
              applySnapIfNewerOrChanged(snap.bars, snap.fetchedAt, snap.snapshotMs);
            } else if (liveBars && liveBars.length > 0) {
              const meta = ipcService.getCandleSnapshotMetadata(liveBars);
              applySnapIfNewerOrChanged(liveBars, meta.fetchedAt, meta.snapshotMs);
            }
          }
        });
      }
      if (frame.signals && frame.signals[sym]) {
        currentSignal = frame.signals[sym];
        renderTripleBarriers();
      }
    });

    unsubscribeStatus = ipcService.subscribeStatus((st) => {
      connState = st;
    });
  });

  onDestroy(() => {
    activeLoadSeq += 1;
    detachMoveCaptureListeners();
    cancelPendingAnimationFrames();
    if (unsubscribeIpc) unsubscribeIpc();
    if (unsubscribeStatus) unsubscribeStatus();
    if (resizeObserver) resizeObserver.disconnect();
    if (chart) {
      chart.remove();
      chart = null;
    }
  });

  function toggleBarriers() {
    showBarriers = !showBarriers;
    renderTripleBarriers();
  }

  function toggleVolume() {
    showVolume = !showVolume;
    if (volumeSeries && bars.length > 0) {
      if (showVolume) {
        const volData = bars.map((b) => ({
          time: b.time as Time,
          value: b.volume,
          color: b.close >= b.open ? "rgba(0, 230, 118, 0.25)" : "rgba(255, 51, 102, 0.25)",
        }));
        volumeSeries.setData(volData);
      } else {
        volumeSeries.setData([]);
      }
    }
  }

  function handleTimeframeChange(tf: "1H" | "4H" | "1D") {
    timeframe = tf;
  }
</script>

<div class="flex flex-col h-full w-full bg-[#0C111B] border border-[#172033] rounded select-none overflow-hidden">
  <!-- Panel Subheader / Toolstrip -->
  <div class="flex items-center justify-between px-3 py-1 bg-[#090D16] border-b border-[#172033] text-xs">
    <div class="flex items-center gap-2">
      <!-- Color Channel Link Pill -->
      <button
        onclick={cycleChannel}
        class="px-1.5 py-0.5 rounded text-2xs font-bold border transition-colors {channelColors[channel].bg} {channelColors[channel].text} {channelColors[channel].border}"
        title="Color Channel Link"
      >
        [{channel}]
      </button>
      <span class="font-bold text-[#00D2FF]">GP &lt;GO&gt;</span>
      <span class="text-[#E6EDF5] font-semibold">{ticker} US</span>

      <!-- Live Tick Pill -->
      {#if currentTick && currentTick.price > 0}
        <span class="ml-2 font-mono font-bold {currentTick.change >= 0 ? 'text-[#00FF66]' : 'text-[#FF3344]'}">
          ${currentTick.price.toFixed(2)}
        </span>
        <span class="text-2xs font-mono {currentTick.change >= 0 ? 'text-[#00FF66]' : 'text-[#FF3344]'}">
          {currentTick.change >= 0 ? "+" : ""}{currentTick.change.toFixed(2)} ({currentTick.change_pct >= 0 ? "+" : ""}{currentTick.change_pct.toFixed(2)}%)
        </span>
      {:else}
        <span class="ml-2 font-mono text-[#5E6D82]">$—</span>
      {/if}
    </div>

    <!-- Controls -->
    <div class="flex items-center gap-2">
      <!-- Timeframe selector -->
      <div class="flex items-center bg-[#06090F] rounded border border-[#172033] p-0.5 text-2xs font-mono">
        <button
          onclick={() => handleTimeframeChange("1H")}
          class="px-2 py-0.5 rounded transition-colors {timeframe === '1H' ? 'bg-[#151D2E] text-[#00D2FF] font-bold' : 'text-[#5E6D82] hover:text-[#E6EDF5]'}"
        >
          1H
        </button>
        <button
          onclick={() => handleTimeframeChange("4H")}
          class="px-2 py-0.5 rounded transition-colors {timeframe === '4H' ? 'bg-[#151D2E] text-[#00D2FF] font-bold' : 'text-[#5E6D82] hover:text-[#E6EDF5]'}"
        >
          4H
        </button>
        <button
          onclick={() => handleTimeframeChange("1D")}
          class="px-2 py-0.5 rounded transition-colors {timeframe === '1D' ? 'bg-[#151D2E] text-[#00D2FF] font-bold' : 'text-[#5E6D82] hover:text-[#E6EDF5]'}"
        >
          1D
        </button>
      </div>

      <!-- Overlays Toggles -->
      <button
        onclick={toggleBarriers}
        class="px-2 py-0.5 text-2xs rounded border transition-colors {showBarriers ? 'border-[#00FF66]/50 bg-[#00FF66]/10 text-[#00FF66]' : 'border-[#172033] bg-[#06090F] text-[#5E6D82]'}"
      >
        BARRIERS
      </button>

      <button
        onclick={toggleVolume}
        class="px-2 py-0.5 text-2xs rounded border transition-colors {showVolume ? 'border-[#00D2FF]/50 bg-[#00D2FF]/10 text-[#00D2FF]' : 'border-[#172033] bg-[#06090F] text-[#5E6D82]'}"
      >
        VOL
      </button>

      {#if onToggleMaximize}
        <button
          onclick={onToggleMaximize}
          class="px-2 py-0.5 text-2xs rounded border border-[#172033] bg-[#06090F] text-[#8B98A5] hover:text-white transition-colors"
          title={isMaximized ? "Restore 2x2 Grid" : "Maximize Panel"}
        >
          {isMaximized ? "RESTORE" : "MAX"}
        </button>
      {/if}
    </div>
  </div>

  <!-- Metric Badges Bar (Single-line, non-wrapping compact layout) -->
  <div class="flex items-center justify-between px-2.5 py-1 bg-[#0C111B] border-b border-[#172033] text-3xs font-mono overflow-hidden">
    <div class="flex items-center gap-2.5 text-[#8B98A5] whitespace-nowrap shrink-0">
      {#if currentSignal?.execution_recommendation && currentSignal.execution_recommendation.dynamic_take_profit > 0}
        <div title="Take Profit Barrier: +2.0 ATR">
          <span class="text-[#5E6D82]">TP:</span>
          <span class="text-[#00FF66] font-bold">${currentSignal.execution_recommendation.dynamic_take_profit.toFixed(2)}</span>
        </div>
        <div>
          <span class="text-[#5E6D82]">ENTRY:</span>
          <span class="text-[#00D2FF] font-bold">${currentSignal.execution_recommendation.entry_price.toFixed(2)}</span>
        </div>
        <div title="Stop Loss Barrier: -1.0 ATR">
          <span class="text-[#5E6D82]">SL:</span>
          <span class="text-[#FF3344] font-bold">${currentSignal.execution_recommendation.dynamic_stop_loss.toFixed(2)}</span>
        </div>
        <div>
          <span class="text-[#5E6D82]">R:R:</span>
          <span class="text-[#FFB000] font-bold">{currentSignal.execution_recommendation.reward_to_risk_ratio.toFixed(1)}x</span>
        </div>
      {:else}
        <div title="Triple barriers suppressed while engine offline or model not ready">
          <span class="text-[#5E6D82]">BARRIERS:</span>
          <span class="text-[#FFB000] font-bold">{currentSignal ? "UNSET (HOLD)" : "OFFLINE"}</span>
        </div>
      {/if}
      <div title="Vertical time horizon barrier (+10 trading days in future)">
        <span class="text-[#5E6D82]">HORIZON:</span>
        <span class="text-[#E6EDF5] font-bold">+{currentSignal?.horizon_days ?? 10}D (T_10)</span>
      </div>
    </div>

    <!-- Candlestick hover crosshair details (persistent DOM to avoid hover mount/reflow) -->
    <div class="relative flex-1 min-w-0 flex items-center justify-end pl-2 h-4 overflow-hidden" style="contain: layout style;">
      <div
        bind:this={hoverBarEl}
        class="flex items-center gap-2 text-[#5E6D82] whitespace-nowrap text-3xs opacity-0 pointer-events-none"
      >
        <span>DATE: <strong bind:this={hoverDateEl} class="text-[#E6EDF5]">—</strong></span>
        <span>O:<strong bind:this={hoverOpenEl} class="text-[#E6EDF5]">$0.00</strong></span>
        <span>H:<strong bind:this={hoverHighEl} class="text-[#00FF66]">$0.00</strong></span>
        <span>L:<strong bind:this={hoverLowEl} class="text-[#FF3344]">$0.00</strong></span>
        <span>C:<strong bind:this={hoverCloseEl} class="text-[#00D2FF]">$0.00</strong></span>
        <span>V:<strong bind:this={hoverVolEl} class="text-[#E6EDF5]">—</strong></span>
      </div>
      <div
        bind:this={hoverIdleEl}
        class="absolute right-0 text-[#5E6D82] text-3xs whitespace-nowrap hidden sm:block truncate opacity-100"
      >
        {connState === "CONNECTED" ? "LIVE LAKEHOUSE" : "ENGINE OFFLINE — NO SIMULATED FEED"} &bull; TRIPLE BARRIER METHOD
      </div>
    </div>
  </div>

  <!-- Lightweight Charts canvas container -->
  <div class="flex-1 relative w-full h-full min-h-[180px] bg-[#06090F]">
    <div bind:this={chartContainer} class="chart-host absolute inset-0 w-full h-full cursor-crosshair"></div>
    {#if bars.length === 0}
      <div class="absolute inset-0 flex flex-col items-center justify-center bg-[#06090F]/90 text-[#8B98A5] font-mono z-10 pointer-events-none px-4 text-center">
        {#if isLoading}
          <span class="text-sm font-semibold text-[#00D2FF]">LOADING LIVE {timeframe} BARS FOR {ticker}…</span>
          <span class="text-2xs text-[#5E6D82] mt-1">Querying QARE-MM lakehouse &amp; Yahoo Finance feed.</span>
        {:else if connState === "CONNECTED"}
          <span class="text-sm font-semibold text-[#FFB000]">NO HISTORICAL BARS AVAILABLE FOR {ticker} ({timeframe})</span>
          <span class="text-2xs text-[#5E6D82] mt-1">No simulated fallback bars rendered. Verify ticker symbol or switch to 1D.</span>
        {:else}
          <span class="text-sm font-semibold text-[#FF3344]">ENGINE DAEMON OFFLINE — NO DATA FOR {ticker}</span>
          <span class="text-2xs text-[#5E6D82] mt-1">Connect live Python engine on ws://127.0.0.1:8194 to render real OHLCV candles.</span>
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .text-2xs {
    font-size: 0.6875rem; /* 11px */
    line-height: 0.95rem;
  }

  .chart-host {
    contain: layout style paint;
    touch-action: none;
  }

  .chart-host :global(.tv-lightweight-charts) {
    cursor: crosshair;
  }

  :global(#tv-attr-logo),
  :global(.tv-attr-logo),
  :global(a[href*="tradingview"]) {
    display: none !important;
    visibility: hidden !important;
    opacity: 0 !important;
    pointer-events: none !important;
  }
</style>
