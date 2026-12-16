// Kestrel Hourly Rotation — make.fun solana-bars-1h entry.
//
// Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF on hourly bars,
// long-only, 25% max weight per symbol, orders decided on bar k fill at
// bar k+1's open, sell proceeds never fund a buy in the same reply.
//
// Idea, in one paragraph: the house buy-and-hold baseline deploys equally
// into all seven symbols on the first bar and never moves. To beat it over
// a 72h forward window a bot needs two edges and must not give them back
// to churn: (1) concentration — hold the four strongest names near the
// weight cap instead of diluting into the three laggards; (2) regime
// gating — when the median symbol is trending down with weak breadth, or
// the tape crashes over 3-6h, step aside to cash entirely, and only come
// back on a confirmed surge or the next scheduled rotation. Everything
// else (vol-normalised momentum score, incumbent bonus, no-trade band,
// 12h rotation cadence) exists to keep turnover — and therefore the
// 15bps-per-side cost — low enough that those two edges survive.
//
// Schedule: deploy 77% equally on the first tradable bar (participate
// immediately like the baseline, keep a cash buffer so the first rotation
// can buy before its sells settle), first rotation at hour 12 once 3/6/12/24h
// momentum is measurable, then rotate every 12h. Between rotations only
// three hourly guards may act: crash exit, surge re-entry, trailing stop.
//
// Deterministic: no clock, no environment, no randomness. History is built
// only from bars the harness sends (warm-up bars included, orders during
// warm-up suppressed).

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning
const INIT_GROSS = 0.77; // equal-weight deployment on the first tradable bar
const FIRST_ROTATION = 12; // tradable bars before the first scored rotation
const ROTATION_EVERY = 12; // hours between scheduled rotations
const CHASE_BARS = 3; // bars spent walking toward a fresh target (sell, then buy)
const TOP_K = 4; // concentrated leaders, each near the 25% cap
const MAX_NAME = 0.235; // per-symbol target ceiling (cap is 0.25; leave fill headroom)
const GROSS_BULL = 0.94; // median 12h > 0 and breadth >= 4/7
const GROSS_MID = 0.94; // 6h median or 24h median still positive
const GROSS_WEAK = 0.60; // neither bull nor bear: partial exposure
const GROSS_BEAR = 0.0; // median 12h < -1% and breadth <= 3/7: cash
const BEAR_MED12 = -0.01;
const CRASH_MED3 = -0.018; // median symbol down 1.8% in 3h -> exit
const CRASH_MED6 = -0.03; // ... or 3% in 6h
const SURGE_MED3 = 0.012; // median up 1.2% in 3h with 6h confirming -> re-enter
const TRAILING_STOP = 0.08; // exit a name 8% below its peak close since entry
const BAND_FRAC = 0.012; // no-trade band: ignore gaps under 1.2% of equity
const INCUMBENT_BONUS = 0.2; // score bonus for names already held (anti-churn)
const DIP_BONUS = 0.4; // washed-out (-7% / 24h) but stabilising (+0.2% / 3h)
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;
const EXIT_SLIPPAGE_BPS = 1000; // crash/stop exits must fill

// Momentum score weights over 3/6/12/24h returns, vol-normalised below.
// Short horizons dominate: on a 72h window a 24h trend is already old news,
// but it still breaks ties toward names with a real move behind them.
const W3 = 1.0;
const W6 = 1.5;
const W12 = 0.5;
const W24 = 0.25;

// ------------------------------------------------------------------- state
const closes = new Map<string, number[]>(); // per-symbol close history (scaled)
let tradable = -1; // count of non-warm-up batches seen, 0-based
let desired = new Map<string, number>(); // target weights (fraction of equity)
let chaseUntil = -1; // last tradable index that may trade toward `desired`
let lastDecision = -99; // tradable index of the last rotation/exit/entry
let started = false;
const peakClose = new Map<string, number>();
const stoppedOut = new Set<string>(); // names barred until the next rotation

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

/** Return over the last n bars; falls back to since-first-bar when short. */
function ret(symbol: string, n: number): number {
  const h = history(symbol);
  if (h.length < 2) return 0;
  const back = h[Math.max(0, h.length - 1 - n)]!;
  const last = h[h.length - 1]!;
  return back > 0 ? last / back - 1 : 0;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function medianRet(symbols: string[], n: number): number {
  return median(symbols.map((s) => ret(s, n)));
}

/** Hourly log-return volatility over up to 24 bars, floored. */
function vol(symbol: string): number {
  const h = history(symbol);
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    if (h[i - 1]! > 0 && h[i]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function score(state: BarsState, symbol: string): number {
  const mom = W3 * ret(symbol, 3) + W6 * ret(symbol, 6) + W12 * ret(symbol, 12) + W24 * ret(symbol, 24);
  let s = mom / (vol(symbol) * Math.sqrt(12));
  if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) s += INCUMBENT_BONUS;
  if (ret(symbol, 24) < -0.07 && ret(symbol, 3) > 0.002) s += DIP_BONUS;
  return s;
}

/** Regime-gated target weights: top-K leaders, gross set by median trend + breadth. */
function rotationTargets(state: BarsState, symbols: string[]): Map<string, number> {
  const med12 = medianRet(symbols, 12);
  const med6 = medianRet(symbols, 6);
  const med24 = medianRet(symbols, 24);
  const breadth = symbols.filter((s) => ret(s, 12) > 0).length / symbols.length;

  let gross: number;
  if (med12 < BEAR_MED12 && breadth <= 3 / 7) gross = GROSS_BEAR;
  else if (med12 > 0 && breadth >= 4 / 7) gross = GROSS_BULL;
  else if (med6 > 0.003 || med24 > 0) gross = GROSS_MID;
  else gross = GROSS_WEAK;

  const targets = new Map<string, number>();
  if (gross <= 0) return targets;
  const ranked = [...symbols]
    .filter((s) => !stoppedOut.has(s))
    .sort((a, b) => score(state, b) - score(state, a));
  const picks = ranked.slice(0, TOP_K);
  if (picks.length === 0) return targets;
  const each = Math.min(MAX_NAME, gross / picks.length);
  for (const s of picks) targets.set(s, each);
  return targets;
}

/**
 * Orders that walk the book toward `desired`. Sells and buys go in the same
 * reply, but buys are capped by cash already on hand (sell proceeds settle
 * next bar), so a rotation typically sells on bar k and buys on k+1 while
 * the chase window is open. Gaps inside the no-trade band are ignored,
 * except full exits (target 0), which always sell the whole position.
 */
function ordersToward(state: BarsState, symbols: string[], urgent: boolean): OrderInput[] {
  const equity = Number(state.equity);
  if (!(equity > 0)) return [];
  const band = BAND_FRAC * equity;
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];

  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) continue;
    const value = Number(state.value(symbol, pos.qty));
    const target = (desired.get(symbol) ?? 0) * equity;
    if (target === 0 && value > minNotional) {
      orders.push({
        side: 'sell',
        symbol,
        qty: pos.qty,
        max_slippage_bps: urgent ? EXIT_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
      });
    } else if (value - target > band) {
      const sellValue = value - target;
      const qty = (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(value)));
      if (qty > 0n && sellValue > minNotional) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
  }

  let cash = Number(state.cash);
  // Largest gaps first, so scarce cash funds the strongest names.
  const gaps = symbols
    .map((symbol) => {
      const pos = state.positions.get(symbol);
      const value = pos === undefined ? 0 : Number(state.value(symbol, pos.qty));
      return { symbol, gap: (desired.get(symbol) ?? 0) * equity - value };
    })
    .filter((g) => g.gap > band)
    .sort((a, b) => b.gap - a.gap);
  for (const { symbol, gap } of gaps) {
    if (cash <= minNotional) break;
    const room = Number(state.weightRoom(symbol));
    const spend = Math.floor(Math.min(gap, cash * 0.995, room * 0.99));
    if (spend > minNotional) {
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(spend),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      cash -= spend;
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function grossNow(state: BarsState, symbols: string[]): number {
  const equity = Number(state.equity);
  if (!(equity > 0)) return 0;
  let held = 0;
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    if (pos !== undefined) held += Number(state.value(symbol, pos.qty));
  }
  return held / equity;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      history(bar.symbol).push(Number(bar.c) / 10 ** scale);
    }
    if (state.warmingUp) return [];
    tradable += 1;

    // Track peak closes for the trailing stop; forget names no longer held.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const h = history(symbol);
      const last = h[h.length - 1];
      if (pos !== undefined && pos.qty > 0n && last !== undefined) {
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? last, last));
      } else if (pos === undefined || pos.qty === 0n) {
        peakClose.delete(symbol);
      }
    }

    const priced = symbols.filter((s) => state.close(s) !== null);
    if (priced.length === 0) return [];

    if (!started) {
      started = true;
      lastDecision = tradable;
      chaseUntil = tradable + CHASE_BARS;
      const haveHistory = priced.every((s) => history(s).length >= 13);
      if (haveHistory) {
        // Warm-up supplied the history: rotate on evidence, not blind.
        desired = rotationTargets(state, priced);
      } else {
        desired = new Map(priced.map((s) => [s, INIT_GROSS / priced.length]));
      }
      return ordersToward(state, priced, false);
    }

    const sinceDecision = tradable - lastDecision;
    const scheduled =
      tradable >= FIRST_ROTATION && (tradable - FIRST_ROTATION) % ROTATION_EVERY === 0;

    if (scheduled) {
      stoppedOut.clear();
      desired = rotationTargets(state, priced);
      lastDecision = tradable;
      chaseUntil = tradable + CHASE_BARS;
      return ordersToward(state, priced, false);
    }

    // Hourly guard 1: crash exit. A median-symbol drop this fast has, in
    // the dev window, kept falling more often than it bounced; cash first,
    // re-entry needs a surge or the next rotation.
    const med3 = medianRet(priced, 3);
    const med6 = medianRet(priced, 6);
    if (
      sinceDecision >= 3 &&
      grossNow(state, priced) > 0.35 &&
      (med3 < CRASH_MED3 || med6 < CRASH_MED6)
    ) {
      desired = new Map();
      lastDecision = tradable;
      chaseUntil = tradable + CHASE_BARS;
      return ordersToward(state, priced, true);
    }

    // Hourly guard 2: surge re-entry after an exit, only when the 6h
    // median confirms the 3h jump (single-hour bounces are not enough).
    if (
      sinceDecision >= 2 &&
      grossNow(state, priced) < 0.5 &&
      med3 > SURGE_MED3 &&
      med6 > 0
    ) {
      desired = rotationTargets(state, priced);
      lastDecision = tradable;
      chaseUntil = tradable + CHASE_BARS;
      return ordersToward(state, priced, false);
    }

    // Hourly guard 3: per-name trailing stop. The stopped name stays out
    // until the next scheduled rotation re-scores it from scratch.
    let stopped = false;
    for (const symbol of priced) {
      const pos = state.positions.get(symbol);
      const h = history(symbol);
      const last = h[h.length - 1];
      const peak = peakClose.get(symbol);
      if (
        pos !== undefined &&
        pos.qty > 0n &&
        last !== undefined &&
        peak !== undefined &&
        peak > 0 &&
        last < peak * (1 - TRAILING_STOP)
      ) {
        desired.set(symbol, 0);
        stoppedOut.add(symbol);
        stopped = true;
      }
    }
    if (stopped) {
      chaseUntil = Math.max(chaseUntil, tradable + 1);
      return ordersToward(state, priced, true);
    }

    // Otherwise keep walking toward the current target while the chase
    // window is open (this is where rotation buys land after sells settle).
    if (tradable <= chaseUntil) return ordersToward(state, priced, false);
    return [];
  },
});
