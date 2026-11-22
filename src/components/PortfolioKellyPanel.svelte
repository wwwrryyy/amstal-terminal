<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { ipcService } from "../lib/ipc";
  import {
    calcAdjustedKellyAllocPct,
    calcExpectedGrowthPct,
    formatExecutionRationale,
    resolveMacroKappa,
  } from "../lib/terminalMath";
  import type { ColorChannel, QARESignalFrame } from "../lib/types";

  let {
    ticker = "NVDA",
    channel = "AMBER",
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

  let signal = $state.raw<QARESignalFrame | null>(null);
  let connState = $state<string>(ipcService.connectionState);
  let kellyMultiplier = $state<number>(0.5); // Half-Kelly default (institutional standard)
  let isLoading = $state<boolean>(false);
  let activeRequestSeq = 0;
  let unsubscribeIpc: (() => void) | null = null;
  let unsubscribeStatus: (() => void) | null = null;

  $effect(() => {
    const sym = (ticker ?? "").trim().toUpperCase();
    const connected = connState === "CONNECTED";
    if (sym) {
      const reqId = ++activeRequestSeq;
      const cached = ipcService.getSignal(sym);
      signal = cached;
      if (connected) {
        if (!cached) isLoading = true;
        ipcService
          .fetchSignal(sym)
          .then((freshSig) => {
            if (reqId === activeRequestSeq && freshSig && freshSig.ticker.toUpperCase() === sym) {
              signal = freshSig;
            }
          })
          .finally(() => {
            if (reqId === activeRequestSeq) isLoading = false;
          });
      } else {
        isLoading = false;
      }
    } else {
      activeRequestSeq += 1;
      signal = null;
      isLoading = false;
    }
  });

  onMount(() => {
    unsubscribeStatus = ipcService.subscribeStatus((st) => {
      connState = st;
    });

    unsubscribeIpc = ipcService.subscribe((frame) => {
      const sym = (ticker ?? "").trim().toUpperCase();
      if (!sym) {
        signal = null;
        return;
      }
      if (frame.signals && frame.signals[sym]) {
        signal = frame.signals[sym];
      } else {
        const cached = ipcService.getSignal(sym);
        if (cached) signal = cached;
      }
    });
  });

  onDestroy(() => {
    activeRequestSeq += 1;
    if (unsubscribeIpc) unsubscribeIpc();
    if (unsubscribeStatus) unsubscribeStatus();
  });

  // Derived Kelly calculations strictly from live QARE-MM signal
  let normAction = $derived(signal?.execution_recommendation?.action?.trim().toUpperCase() ?? "");
  let hasRecommendation = $derived(normAction === "BUY" || normAction === "SELL" || normAction === "HOLD");
  let isUnreadySignal = $derived(
    Boolean(signal?.execution_mode?.includes("UNREADY") || signal?.winning_engine === "NONE")
  );
  let displayAction = $derived(
    !signal ? "—" : isUnreadySignal ? "HOLD" : !hasRecommendation ? "UNAVAILABLE" : normAction
  );
  let displayConviction = $derived(
    !signal || !hasRecommendation ? "—" : signal.execution_recommendation!.conviction_tier
  );
  let unconstrainedKelly = $derived(signal?.execution_recommendation?.unconstrained_kelly_pct ?? 0);
  let l1NormBase = $derived(signal?.execution_recommendation?.l1_normalized_portfolio_allocation_pct ?? 0);
  let kappa = $derived(resolveMacroKappa(signal?.macro_regime));
  let isBuyAction = $derived(displayAction === "BUY");

  // Scales engine L1 weight by fractional multiplier relative to Half-Kelly (0.50), capped at 15% PRD hard cap
  let finalAllocPct = $derived.by(() => {
    if (!signal || !hasRecommendation) return 0.0;
    return calcAdjustedKellyAllocPct(
      l1NormBase,
      displayAction,
      kellyMultiplier,
      signal.execution_mode ?? "LONG_ONLY"
    );
  });

  // Clear execution rationale explaining why action is BUY, SELL, or HOLD
  let executionRationale = $derived.by(() => {
    if (!signal) return "";
    const rec = signal.execution_recommendation;
    const cp = signal.calibration?.calibrated_probabilities;
    return formatExecutionRationale({
      action: normAction || rec?.action,
      hasRecommendation: Boolean(rec),
      winningEngine: signal.winning_engine,
      executionMode: signal.execution_mode,
      unconstrainedKellyPct: unconstrainedKelly,
      pBuy: cp?.outperform_buy,
      pSell: cp?.underperform_sell,
      frictionBps: rec?.estimated_round_trip_cost_bps ?? 15,
      kappa,
    });
  });

  function formatPosteriorPct(val: number | undefined | null): string {
    return typeof val === "number" && Number.isFinite(val) ? `${(val * 100).toFixed(1)}%` : "—";
  }

  function formatSignedGrowth(pct: number | null): string | null {
    if (pct === null || !Number.isFinite(pct)) return null;
    const rounded = +pct.toFixed(2);
    return `${rounded >= 0 ? "+" : ""}${rounded.toFixed(2)}%`;
  }

  function computeGrowthForWeight(weightPct: number): string | null {
    if (!signal || signal.execution_mode?.includes("UNREADY") || signal.winning_engine === "NONE") {
      return null;
    }
    const rec = signal.execution_recommendation;
    const cp = signal.calibration?.calibrated_probabilities;
    if (!rec || !cp) return null;
    return formatSignedGrowth(
      calcExpectedGrowthPct({
        entryPrice: rec.entry_price,
        takeProfit: rec.dynamic_take_profit,
        stopLoss: rec.dynamic_stop_loss,
        pBuy: cp.outperform_buy,
        pHold: cp.neutral_hold,
        pSell: cp.underperform_sell,
        frictionBps: rec.estimated_round_trip_cost_bps ?? 15,
        horizonDays,
        weightPct,
        priorProbs: signal.calibration?.prior_probabilities,
      })
    );
  }

  // Concave multi-outcome expected log-wealth growth g(f)
  let horizonDays = $derived(signal?.horizon_days || 10);

  let expectedSleeveGrowth = $derived.by<string | null>(() => {
    if (!signal || !hasRecommendation || isUnreadySignal) {
      return null;
    }
    const rec = signal.execution_recommendation;
    let activeSleevePct = 0;
    if (normAction === "BUY") {
      activeSleevePct = Math.abs(unconstrainedKelly);
    } else if (signal.execution_mode === "LONG_SHORT" && normAction === "SELL") {
      activeSleevePct = -Math.abs(unconstrainedKelly);
    }
    return computeGrowthForWeight(activeSleevePct);
  });

  let missingModalities = $derived(signal?.data_integrity?.missing_modalities ?? []);

  let expectedPortfolioGrowth = $derived.by<string | null>(() => {
    if (!signal || !hasRecommendation || isUnreadySignal) {
      return null;
    }
    return finalAllocPct === 0 ? "+0.00%" : computeGrowthForWeight(finalAllocPct);
  });

  let factorEntries = $derived(signal?.signal_breakdown ? Object.entries(signal.signal_breakdown) : []);

  // Factor breakdown formatted definitions: all centered on 0 (-1 to 1) for strict diverging symmetry
  const factorLabels: Record<string, { label: string; group: string; min: number; max: number }> = {
    residual_momentum_20d_rank: { label: "Residual Momentum (20D)", group: "Technical / Momentum", min: -1, max: 1 },
    overnight_return_rank: { label: "Overnight Return Rank", group: "Technical / Momentum", min: -1, max: 1 },
    intraday_return_rank: { label: "Intraday Return Rank", group: "Technical / Momentum", min: -1, max: 1 },
    closing_power_rank: { label: "Closing Power Rank", group: "Technical / Momentum", min: -1, max: 1 },
    amihud_illiquidity_rank: { label: "Amihud Illiquidity Z-Rank", group: "Market Microstructure", min: -1, max: 1 },
    decayed_finbert_sentiment: { label: "Decayed FinBERT Sentiment", group: "NLP / Alternative Alpha", min: -1, max: 1 },
    decayed_form4_insider_cluster: { label: "Form 4 Insider Cluster", group: "NLP / Alternative Alpha", min: -1, max: 1 },
    decayed_pead_shock: { label: "PEAD Earnings Shock Drift", group: "Fundamental & Filing", min: -1, max: 1 },
    decayed_10q_legal_risk_delta: { label: "10-Q Legal Risk Delta", group: "Fundamental & Filing", min: -1, max: 1 },
    decayed_mda_catalyst_score: { label: "MD&A Catalyst Alpha", group: "Fundamental & Filing", min: -1, max: 1 },
    peer_gat_spillover: { label: "Peer GAT Graph Spillover", group: "Network & Alternative", min: -1, max: 1 },
    smart_money_divergence_pos: { label: "Smart Money Div (+) Pos", group: "Network & Alternative", min: -1, max: 1 },
    smart_money_divergence_neg: { label: "Smart Money Div (-) Neg", group: "Network & Alternative", min: -1, max: 1 },
  };
</script>

<div class="flex flex-col h-full w-full bg-[#0C111B] border border-[#172033] rounded select-none overflow-hidden">
  <!-- Panel Subheader -->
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
      <span class="font-bold text-[#FFB000]">PORT &lt;GO&gt;</span>
      <span class="text-[#E6EDF5] font-semibold">{ticker} US</span>
    </div>

    <div class="flex items-center gap-2">
      <!-- Kelly Multiplier Controls -->
      <div class="flex items-center bg-[#06090F] rounded border border-[#172033] p-0.5 text-2xs font-mono">
        <button
          onclick={() => (kellyMultiplier = 0.25)}
          class="px-2 py-0.5 rounded transition-colors {kellyMultiplier === 0.25 ? 'bg-[#151D2E] text-[#FFB000] font-bold' : 'text-[#5E6D82] hover:text-[#E6EDF5]'}"
        >
          1/4 KELLY
        </button>
        <button
          onclick={() => (kellyMultiplier = 0.5)}
          class="px-2 py-0.5 rounded transition-colors {kellyMultiplier === 0.5 ? 'bg-[#151D2E] text-[#FFB000] font-bold' : 'text-[#5E6D82] hover:text-[#E6EDF5]'}"
        >
          1/2 KELLY
        </button>
        <button
          onclick={() => (kellyMultiplier = 1.0)}
          class="px-2 py-0.5 rounded transition-colors {kellyMultiplier === 1.0 ? 'bg-[#151D2E] text-[#FFB000] font-bold' : 'text-[#5E6D82] hover:text-[#E6EDF5]'}"
        >
          FULL KELLY
        </button>
      </div>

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

  <!-- Main Split Layout: Top Kelly Sizer Card, Bottom Factor Breakdown -->
  <div class="flex-1 min-h-0 flex flex-col overflow-y-auto overflow-x-hidden p-2 gap-2 text-xs">
    {#if isLoading && !signal}
      <div class="flex-1 flex flex-col items-center justify-center p-6 text-center font-mono">
        <span class="text-xs font-bold text-[#00D2FF]">COMPUTING LIVE QARE-MM SIGNAL &amp; KELLY SIZING FOR {ticker}…</span>
        <span class="text-2xs text-[#5E6D82] mt-1">Evaluating factor residuals, HMM kappa haircut, and calibrated posteriors.</span>
      </div>
    {:else if !signal}
      <div class="flex-1 flex flex-col items-center justify-center p-6 text-center font-mono">
        <span class="text-xs font-bold text-[#FFB000]">
          {connState === "CONNECTED" ? `SIGNAL UNAVAILABLE FOR ${ticker}` : "ENGINE DAEMON OFFLINE — NO SIMULATED SIGNAL"}
        </span>
        <span class="text-2xs text-[#5E6D82] mt-1 max-w-md">
          Connect live QARE-MM Python daemon on ws://127.0.0.1:8194 to run fractional Kelly portfolio optimization and factor scoring.
        </span>
      </div>
    {:else}
    <!-- Kelly Execution Summary Tile with Rationale Bar -->
    <div class="flex flex-col p-2 bg-[#06090F] border border-[#172033] rounded gap-1.5 shrink-0">
      <div class="grid grid-cols-4 gap-2">
        <!-- Action & Conviction -->
        <div class="flex flex-col justify-between border-r border-[#172033] pr-2">
          <span class="text-2xs text-[#5E6D82]">EXECUTION ACTION</span>
          <div class="flex items-center gap-2 mt-1">
            <span
              class="px-2 py-0.5 text-xs font-bold rounded {displayAction === 'BUY'
                ? 'bg-[#00FF66]/20 text-[#00FF66] border border-[#00FF66]/40'
                : displayAction === 'SELL'
                  ? 'bg-[#FF3344]/20 text-[#FF3344] border border-[#FF3344]/40'
                  : displayAction === 'UNAVAILABLE'
                    ? 'bg-[#5E6D82]/20 text-[#8B98A5] border border-[#5E6D82]/40'
                    : 'bg-[#FFB000]/20 text-[#FFB000] border border-[#FFB000]/40'}"
            >
              {displayAction}
            </span>
            <span class="text-2xs font-semibold text-[#00D2FF]">
              {displayConviction}
            </span>
          </div>
          <span class="text-2xs text-[#5E6D82] mt-1 font-mono">
            ENGINE: {signal.winning_engine}
          </span>
        </div>

        <!-- Kelly Weights -->
        <div class="flex flex-col justify-between border-r border-[#172033] pr-2">
          <span class="text-2xs text-[#5E6D82]">ALLOCATION WEIGHT</span>
          <div class="flex items-baseline gap-1 mt-1 font-mono">
            <span class="text-sm font-bold text-[#FFB000]">{finalAllocPct}%</span>
            <span class="text-2xs text-[#5E6D82]">(L1 Norm)</span>
          </div>
          <div class="text-2xs text-[#5E6D82] font-mono">
            Unconstrained: <strong class="text-[#E6EDF5]">{unconstrainedKelly}%</strong>
          </div>
        </div>

        <!-- Calibrated Probabilities -->
        <div class="flex flex-col justify-between border-r border-[#172033] pr-2">
          <span class="text-2xs text-[#5E6D82]">CALIBRATED POSTERIOR (T={signal.calibration?.temperature ?? "—"})</span>
          <div class="flex items-center gap-1.5 mt-1 font-mono text-2xs">
            <span class="text-[#00FF66]">P(B): {formatPosteriorPct(signal.calibration?.calibrated_probabilities?.outperform_buy)}</span>
            <span class="text-[#5E6D82]">|</span>
            <span class="text-[#FFB000]">P(H): {formatPosteriorPct(signal.calibration?.calibrated_probabilities?.neutral_hold)}</span>
            <span class="text-[#5E6D82]">|</span>
            <span class="text-[#FF3344]">P(S): {formatPosteriorPct(signal.calibration?.calibrated_probabilities?.underperform_sell)}</span>
          </div>
          <div class="w-full bg-[#121824] h-1.5 rounded-full overflow-hidden flex mt-1">
            <div style="width: {(signal.calibration?.calibrated_probabilities?.outperform_buy ?? 0) * 100}%" class="bg-[#00FF66] h-full"></div>
            <div style="width: {(signal.calibration?.calibrated_probabilities?.neutral_hold ?? 0) * 100}%" class="bg-[#FFB000] h-full"></div>
            <div style="width: {(signal.calibration?.calibrated_probabilities?.underperform_sell ?? 0) * 100}%" class="bg-[#FF3344] h-full"></div>
          </div>
        </div>

        <!-- Growth & Friction -->
        <div class="flex flex-col justify-between">
          <span class="text-2xs text-[#5E6D82]">EXPECTED GROWTH g(f)</span>
          <div class="flex items-baseline gap-1 mt-1 font-mono">
            <span class="text-sm font-bold {expectedPortfolioGrowth === null ? 'text-[#8B98A5]' : expectedPortfolioGrowth.startsWith('-') ? 'text-[#FF3344]' : 'text-[#00FF66]'}">
              {expectedPortfolioGrowth !== null ? expectedPortfolioGrowth : "N/A"}
            </span>
            <span class="text-2xs text-[#5E6D82]">port. ann.</span>
          </div>
          <div class="text-3xs text-[#5E6D82] font-mono truncate">
            Sleeve: <strong class="text-[#00D2FF]">{expectedSleeveGrowth !== null ? expectedSleeveGrowth : "N/A"}</strong> | Fric: <strong class="text-[#E6EDF5]">{signal.execution_recommendation?.estimated_round_trip_cost_bps ?? 15} bps</strong>
          </div>
        </div>
      </div>

      <!-- Dedicated One-Line Rationale Strip -->
      <div class="pt-1.5 border-t border-[#172033] flex items-center justify-between text-2xs font-mono">
        <div class="flex items-center gap-1.5">
          <span class={displayAction === 'BUY' ? 'text-[#00FF66]' : displayAction === 'SELL' ? 'text-[#FF3344]' : 'text-[#FFB000]'}>●</span>
          <span class="text-[#E6EDF5] font-semibold">{executionRationale}</span>
        </div>
        <div class="text-[#5E6D82] text-3xs">
          EXECUTION: {signal.execution_mode}
        </div>
      </div>

      {#if missingModalities.length > 0}
        <div class="pt-1 border-t border-[#172033]/70 flex items-center flex-wrap gap-1.5 text-3xs font-mono">
          <span class="text-[#FFB000] font-bold">MISSING MODALITIES:</span>
          {#each missingModalities as mod}
            <span class="px-1.5 py-0.2 rounded bg-[#FFB000]/10 border border-[#FFB000]/30 text-[#FFB000]">
              {mod}
            </span>
          {/each}
        </div>
      {/if}
    </div>

    <!-- Factor Ranks Breakdown Table (Fully unclipped with min-h-0 and smooth scrolling) -->
    <div class="flex-1 min-h-0 flex flex-col bg-[#06090F] border border-[#172033] rounded overflow-hidden relative">
      <div class="flex items-center justify-between px-3 py-1 bg-[#090D16] text-2xs font-bold text-[#5E6D82] border-b border-[#172033] shrink-0">
        <span class="w-1/3">ALPHA FACTOR</span>
        <span class="w-1/4">CATEGORY</span>
        <span class="w-1/6 text-right">RAW SCORE</span>
        <span class="w-1/4 pl-4">NORMALIZED RANK / DISPERSION</span>
      </div>

      <div class="flex-1 min-h-0 overflow-y-auto divide-y divide-[#172033]/60 pb-2 custom-scrollbar">
        {#if factorEntries.length === 0}
          <div class="p-4 text-center text-2xs text-[#5E6D82] font-mono">
            No factor breakdown features emitted (model unready or insufficient history).
          </div>
        {:else}
          {#each factorEntries as [key, val]}
            {@const meta = factorLabels[key] || { label: key, group: "General", min: -1, max: 1 }}
            <div class="flex items-center justify-between px-3 py-[3px] text-2xs hover:bg-[#0C111B] transition-colors">
              <span class="w-1/3 font-semibold text-[#E6EDF5] truncate" title={meta.label}>
                {meta.label}
              </span>
              <span class="w-1/4 text-[#5E6D82] truncate">
                {meta.group}
              </span>
              <span class="w-1/6 text-right font-mono {val >= 0 ? 'text-[#00FF66]' : 'text-[#FF3344]'}">
                {val >= 0 ? "+" : ""}{val.toFixed(2)}
              </span>

              <div class="w-1/4 pl-4 flex items-center">
                <div class="w-full h-2 bg-[#121824] rounded flex relative">
                  <div class="absolute left-1/2 top-0 bottom-0 w-px bg-[#5E6D82]/50"></div>
                  {#if val >= 0}
                    <div
                      style="left: 50%; width: {Math.min(50, Math.abs(val) * 50)}%"
                      class="absolute top-0 bottom-0 {key.includes('smart_money') ? 'bg-[#00D2FF]' : 'bg-[#00FF66]'} rounded-r"
                    ></div>
                  {:else}
                    <div
                      style="right: 50%; width: {Math.min(50, Math.abs(val) * 50)}%"
                      class="absolute top-0 bottom-0 bg-[#FF3344] rounded-l"
                    ></div>
                  {/if}
                </div>
              </div>
            </div>
          {/each}
        {/if}
      </div>

      <!-- Polished bottom fade gradient -->
      <div class="pointer-events-none absolute bottom-0 left-0 right-0 h-4 bg-gradient-to-t from-[#06090F] to-transparent"></div>
    </div>
    {/if}
  </div>
</div>

<style>
  .text-2xs {
    font-size: 0.6875rem; /* 11px */
    line-height: 0.95rem;
  }

  .custom-scrollbar::-webkit-scrollbar {
    width: 4px;
  }
  .custom-scrollbar::-webkit-scrollbar-track {
    background: #06090F;
  }
  .custom-scrollbar::-webkit-scrollbar-thumb {
    background: #23314B;
    border-radius: 2px;
  }
  .custom-scrollbar::-webkit-scrollbar-thumb:hover {
    background: #00D2FF;
  }
</style>
