// Cash-first dual-momentum paper-trading bot for hourly Solana bars (bars-replay/v1).
//
// Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF. Capital $10,000, 1-bar
// latency, 25% per-position cap, 10 bps fee + 5 bps slippage modelled by the harness.
// Guardrails: at least 8 trades, max drawdown <= 25%, final-72h net PnL must beat
// buy-and-hold — so the default state is cash, and exposure is earned by momentum.
//
// Strategy (deterministic: no clock, no environment, no randomness):
//   score = (0.65 * 18-bar momentum + 0.35 * 6-bar confirmation) / volatility,
//   where volatility is the stdev of the last 18 hourly log returns, scaled to the
//   18-bar horizon. Hold only the top-2 scoring symbols, 15% of equity each, and
//   only on a strict entry bar (score above 0.30, 18-bar momentum above +1.5%,
//   6-bar momentum still positive): weak signals mostly paid fees and exited on
//   the first momentum wobble, so they are no longer bought at all. Exit
//   symmetrically at +6% / -6% versus cost, or when momentum breaks
//   (6-bar momentum below -2%, score negative after 10 bars, out of the top-2
//   after 18 bars, or 24 bars held at most — the periodic rebalance that keeps
//   trade count up in the final 72 bars). A 6-bar cooldown follows every sale,
//   so a name just sold cannot be re-bought on the next noisy uptick.
//   If the median 18-bar momentum across the universe is negative, no new
//   normal buys: stay in cash while buy-and-hold bleeds. Only a small 5% probe
//   of the strongest relative name is allowed after 12 quiet bars, so the
//   minimum-trades guardrail is met even in a bear window. Target slice shrinks
//   as drawdown from peak equity grows (full size under 3% DD, 30% size past
//   10% DD, flat past 18% DD), which keeps portfolio drawdown far inside 25%
//   because at most ~30% of equity is ever invested.
//
// Mental validation, two regimes: (1) Trending up — top-2 momentum names are
// held in 15% slices, winners exit at +6% and rotate into the next leaders;
// cash drag is the cost, drawdown stays small. (2) Choppy/bear — median
// momentum turns negative, the bot sits in cash apart from 5% probes with the
// same symmetric exits, so it beats a falling buy-and-hold by mostly not
// participating, while still printing the required trades.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const UNIVERSE = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const MOM_LONG = 18;
const MOM_SHORT = 6;
const TOP_N = 2;
const SLICE = 0.15;
const PROBE_SLICE = 0.05;
const TAKE_PROFIT = 0.06;
const STOP_LOSS = -0.06;
const MAX_HOLD_BARS = 24;
const COOLDOWN_BARS = 6;
const QUIET_BARS_BEFORE_PROBE = 12;
const MAX_SLIPPAGE_BPS = 400;

const closes = new Map<string, number[]>();
const heldSince = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let lastOrderSeq = -1000;

interface Signal {
  symbol: string;
  momLong: number;
  momShort: number;
  score: number;
  rank: number;
}

function signalFor(symbol: string): Signal | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length < MOM_LONG + 1) return null;
  const last = h[h.length - 1]!;
  const momLong = last / h[h.length - 1 - MOM_LONG]! - 1;
  const momShort = last / h[h.length - 1 - MOM_SHORT]! - 1;
  const rets: number[] = [];
  for (let i = h.length - MOM_LONG; i < h.length; i++) {
    rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  const vol = Math.sqrt(variance) * Math.sqrt(MOM_LONG);
  const score = (0.65 * momLong + 0.35 * momShort) / (vol + 0.01);
  return { symbol, momLong, momShort, score, rank: 0 };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function sizeFactor(drawdown: number): number {
  if (drawdown < 0.03) return 1;
  if (drawdown < 0.06) return 0.75;
  if (drawdown < 0.1) return 0.5;
  return 0.3;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(BigInt(bar.c)));
      if (h.length > 64) h.shift();
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    for (const symbol of state.positions.keys()) {
      if (!heldSince.has(symbol)) heldSince.set(symbol, state.seq);
    }
    for (const symbol of [...heldSince.keys()]) {
      if (!state.positions.has(symbol)) heldSince.delete(symbol);
    }

    const signals: Signal[] = [];
    for (const symbol of UNIVERSE) {
      const s = signalFor(symbol);
      if (s !== null && state.latest.has(symbol)) signals.push(s);
    }
    if (signals.length === 0) return [];
    signals.sort((a, b) => b.score - a.score);
    signals.forEach((s, i) => {
      s.rank = i + 1;
    });
    const bySymbol = new Map(signals.map((s) => [s.symbol, s]));
    const medianMom = median(signals.map((s) => s.momLong));
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // ---- exits first; a sell's proceeds never fund a same-reply buy ----
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const held = state.seq - (heldSince.get(symbol) ?? state.seq);
      const sig = bySymbol.get(symbol);
      const momentumBroke =
        sig === undefined ||
        sig.momShort < -0.02 ||
        (held >= 10 && sig.score < 0) ||
        (held >= 18 && sig.rank > TOP_N);
      if (
        pnl >= TAKE_PROFIT ||
        pnl <= STOP_LOSS ||
        momentumBroke ||
        held >= MAX_HOLD_BARS ||
        drawdown > 0.18
      ) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
        heldSince.delete(symbol);
      }
    }
    if (orders.length > 0) {
      lastOrderSeq = state.seq;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // ---- entries: top-2 dual momentum, cash when the median name is falling ----
    const factor = sizeFactor(drawdown);
    const room = TOP_N - state.positions.size;
    let cashLeft = state.cash;
    const tryBuy = (sig: Signal, slice: number): boolean => {
      if (orders.length >= room || orders.length >= state.hello.caps.max_orders_per_bar) return false;
      if (state.positions.has(sig.symbol)) return false;
      if ((cooldownUntil.get(sig.symbol) ?? -1) > state.seq) return false;
      const target = BigInt(Math.floor(equity * slice * factor));
      const cap = (state.weightRoom(sig.symbol) * 98n) / 100n;
      let notional = target < cap ? target : cap;
      const cashCap = (cashLeft * 95n) / 100n;
      if (notional > cashCap) notional = cashCap;
      if (notional <= minNotional || notional <= 0n) return false;
      orders.push({
        side: 'buy',
        symbol: sig.symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= notional;
      return true;
    };

    if (medianMom >= 0 && drawdown <= 0.18) {
      for (const sig of signals.slice(0, TOP_N)) {
        if (sig.score > 0.3 && sig.momLong > 0.015 && sig.momShort > 0) {
          tryBuy(sig, SLICE);
        }
      }
    }

    // ---- quiet-window probe: keep the >=8-trades guardrail alive in cash regimes ----
    if (
      orders.length === 0 &&
      room > 0 &&
      state.seq - lastOrderSeq >= QUIET_BARS_BEFORE_PROBE &&
      drawdown <= 0.18
    ) {
      const best = signals.find(
        (s) => !state.positions.has(s.symbol) && s.momShort > -0.04 && s.score > -0.5,
      );
      if (best !== undefined) tryBuy(best, PROBE_SLICE);
    }

    if (orders.length > 0) lastOrderSeq = state.seq;
    return orders;
  },
});
