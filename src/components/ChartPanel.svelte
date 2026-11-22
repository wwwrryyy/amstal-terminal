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

  // Crosshair hover state
  let hoverData = $state<{
    time: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
  } | null>(null);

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

  function initChart() {
    if (!chartContainer) return;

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
          color: "#00D2FF",
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: "#121824",
        },
        horzLine: {
          color: "#00D2FF",
          width: 1,
          style: LineStyle.Dashed,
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

    // Crosshair hover listener with change guard to avoid unnecessary DOM diffing
    chart.subscribeCrosshairMove((param) => {
      if (!param || !param.time || !param.seriesData || !candleSeries) {
        if (hoverData !== null) hoverData = null;
        return;
      }
      const candle = param.seriesData.get(candleSeries) as any;
      if (candle) {
        const volEntry = volumeSeries ? (param.seriesData.get(volumeSeries) as any) : undefined;
        const barMatch = bars.find((b) => b.time === param.time);
        const volVal = typeof volEntry?.value === "number" ? volEntry.value : barMatch?.volume;
        const timeStr =
          typeof param.time === "number"
            ? new Date(param.time * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC"
            : String(param.time);
        if (
          !hoverData ||
          hoverData.time !== timeStr ||
          hoverData.close !== candle.close ||
          hoverData.open !== candle.open ||
          hoverData.volume !== volVal
        ) {
          hoverData = {
            time: timeStr,
            open: candle.open,
            high: candle.high,
            low: candle.low,
            close: candle.close,
            volume: volVal,
          };
        }
      }
    });

    // Resize observer with dimension change guard
    let lastWidth = 0;
    let lastHeight = 0;
    resizeObserver = new ResizeObserver((entries) => {
      if (!entries || entries.length === 0 || !chart) return;
      const { width, height } = entries[0].contentRect;
      if (width > 0 && height > 0 && (Math.abs(width - lastWidth) > 1 || Math.abs(height - lastHeight) > 1)) {
        lastWidth = width;
        lastHeight = height;
        chart.applyOptions({ width, height });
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

    if (bars.length === 0) {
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
      if (frame.ticks && frame.ticks[sym]) {
        const newTick = frame.ticks[sym];
        currentTick = newTick;
        if (candleSeries && bars.length > 0 && newTick.price > 0) {
          const prevLen = bars.length;
          const prevLast = bars[bars.length - 1];
          const nextBars = mergeLiveTickIntoBars(bars, newTick, timeframe, {
            snapshotTimestampMs: activeSnapshotMs > 0 ? activeSnapshotMs : undefined,
          });
          if (nextBars !== bars) {
            bars = nextBars;
            const updatedLast = bars[bars.length - 1];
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
      } else {
        // Re-check cached live bars atomically without discarding live intrabar extrema on fetchedAt-only refreshes
        const snap = ipcService.getCachedHistoricalCandlesSnapshot(sym, timeframe, 90);
        if (snap && snap.bars.length > 0) {
          isLoading = false;
          applySnapIfNewerOrChanged(snap.bars, snap.fetchedAt, snap.snapshotMs);
        }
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
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingCandleUpdate = null;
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

    <!-- Candlestick hover crosshair details (compact single line, no wrapping) -->
    {#if hoverData}
      <div class="flex items-center gap-2 text-[#5E6D82] whitespace-nowrap text-3xs pl-2">
        <span>DATE: <strong class="text-[#E6EDF5]">{hoverData.time}</strong></span>
        <span>O:<strong class="text-[#E6EDF5]">${hoverData.open.toFixed(2)}</strong></span>
        <span>H:<strong class="text-[#00FF66]">${hoverData.high.toFixed(2)}</strong></span>
        <span>L:<strong class="text-[#FF3344]">${hoverData.low.toFixed(2)}</strong></span>
        <span>C:<strong class="text-[#00D2FF]">${hoverData.close.toFixed(2)}</strong></span>
        <span>V:<strong class="text-[#E6EDF5]">{formatHoverVolume(hoverData.volume)}</strong></span>
      </div>
    {:else}
      <div class="text-[#5E6D82] text-3xs whitespace-nowrap hidden sm:block">
        {connState === "CONNECTED" ? "LIVE LAKEHOUSE" : "ENGINE OFFLINE — NO SIMULATED FEED"} &bull; TRIPLE BARRIER METHOD
      </div>
    {/if}
  </div>

  <!-- Lightweight Charts canvas container -->
  <div class="flex-1 relative w-full h-full min-h-[180px] bg-[#06090F]">
    <div bind:this={chartContainer} class="absolute inset-0 w-full h-full"></div>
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

  :global(#tv-attr-logo),
  :global(.tv-attr-logo),
  :global(a[href*="tradingview"]) {
    display: none !important;
    visibility: hidden !important;
    opacity: 0 !important;
    pointer-events: none !important;
  }
</style>
