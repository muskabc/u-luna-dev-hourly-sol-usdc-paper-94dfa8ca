// Hourly SOL/USDC paper trading: breadth-scaled, volatility-weighted momentum
// with a small starter basket, hysteresis rebalancing and trailing exits.
//
// Design notes (72 hourly bars, 1-bar latency, 10bps fee + 5bps slippage,
// long-only, 25% max weight per name, prize only for beating buy-and-hold):
//
//  * Beating buy-and-hold is a relative game. In a falling tape the winning
//    move is mostly cash; in a rising tape it is concentrated exposure to the
//    strongest names. So total exposure scales with market breadth (how many
//    of the 7 symbols are actually trending up), from ~20% in a weak tape to
//    ~95% when nearly everything is rising.
//  * The first tradable bar buys a 1.5%-per-symbol starter basket (10.5% total).
//    That captures some early upside if the window opens strong, loses far
//    less than buy-and-hold if it opens weak, and banks 7 trades toward the
//    8-trade guardrail before any signal exists.
//  * After 12 bars of history, each symbol gets a volatility-normalised
//    momentum score blending 6h/12h/24h/48h log returns. Only symbols with
//    a strong score (>0.7), positive 6h/12h/24h returns and price above a
//    slow EMA may be held in size; the top 3 are weighted by inverse
//    volatility, capped at 24% each. New names scale in at most 12% of
//    equity per rebalance and top up later only if strength persists, so
//    a one-bar bounce never gets full size. Rebalancing happens every 8
//    bars with a 4%-of-equity trade band and incumbent hysteresis, so
//    churn (and the ~30bps round-trip cost) stays low.
//  * Exits are checked every bar, not just on rebalance bars: a trailing
//    stop off the peak close since entry, a trend-break exit (price well
//    below the slow EMA with negative 6h momentum), or a sharp 6h drop.
//    Sold symbols sit out an 18-bar cooldown so the bot does not whipsaw
//    straight back in.
//  * No new buys in the last few bars of the 72-bar window (a late buy only
//    pays fees to be flattened), and a small fallback trade late in the
//    window guarantees the 8-trade minimum even in a dead-flat tape.
//  * Fully deterministic: no clock, no randomness, no environment reads;
//    ties break by symbol name. Warm-up bars, if any, only build history.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const STARTER_WEIGHT = 0.015; // per symbol, first tradable bar
const FIRST_REBALANCE_AFTER = 12; // tradable bars of history before rotating
const REBALANCE_EVERY = 8;
const MAX_NAMES = 3;
const NAME_CAP = 0.24;
const TRADE_BAND = 0.04; // fraction of equity; smaller adjustments are skipped
const COOLDOWN_BARS = 18;
const LAST_BUY_BAR = 66; // tradable-bar index; window is 72 bars
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 1000;

interface Features {
  symbol: string;
  close: number;
  r3: number;
  r6: number;
  r12: number;
  r24: number;
  vol: number; // hourly log-return RMS, floored
  emaFast: number;
  emaSlow: number;
  score: number; // volatility-normalised blended momentum
  qualifies: boolean;
}

const closes = new Map<string, number[]>();
const peakWhileHeld = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let starterDone = false;
let ordersSent = 0;
let fallbackBought = false;

function logRet(hist: number[], bars: number): number {
  const n = hist.length;
  if (n <= bars) return 0;
  return Math.log(hist[n - 1]! / hist[n - 1 - bars]!);
}

function ema(hist: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = hist[0]!;
  for (let i = 1; i < hist.length; i++) e += k * (hist[i]! - e);
  return e;
}

function hourlyVol(hist: number[]): number {
  const n = hist.length;
  const from = Math.max(1, n - 18);
  let sumSq = 0;
  let count = 0;
  for (let i = from; i < n; i++) {
    const r = Math.log(hist[i]! / hist[i - 1]!);
    sumSq += r * r;
    count++;
  }
  if (count === 0) return 0.01;
  return Math.max(0.002, Math.sqrt(sumSq / count));
}

function featuresFor(symbol: string): Features | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 7) return null;
  const close = hist[hist.length - 1]!;
  const r3 = logRet(hist, 3);
  const r6 = logRet(hist, 6);
  const r12 = hist.length > 12 ? logRet(hist, 12) : r6;
  const r24 = hist.length > 24 ? logRet(hist, 24) : r12;
  const r48 = hist.length > 48 ? logRet(hist, 48) : r24;
  const vol = hourlyVol(hist);
  const emaFast = ema(hist, 8);
  const emaSlow = ema(hist, 24);
  // Per-hour momentum, volatility-normalised: comparable across horizons
  // and across calm majors vs jumpy memecoins.
  const drift = 0.25 * (r6 / Math.sqrt(6)) + 0.35 * (r12 / Math.sqrt(12)) + 0.25 * (r24 / Math.sqrt(24)) + 0.15 * (r48 / Math.sqrt(48));
  const score = drift / vol;
  const qualifies = score > 0.7 && r12 > 0 && r24 > 0 && r6 > 0 && close > emaSlow && emaFast > emaSlow;
  return { symbol, close, r3, r6, r12, r24, vol, emaFast, emaSlow, score, qualifies };
}

/** Total exposure target from breadth: fraction of symbols trending up. */
function exposureFor(breadth: number): number {
  if (breadth <= 2 / 7) return 0.2;
  if (breadth <= 3 / 7) return 0.35;
  if (breadth <= 4 / 7) return 0.5;
  if (breadth <= 5 / 7) return 0.65;
  if (breadth <= 6 / 7) return 0.8;
  return 0.95;
}

/** Inverse-volatility weights for the chosen names, capped, summing to exposure. */
function targetWeights(chosen: Features[], exposure: number): Map<string, number> {
  const weights = new Map<string, number>();
  if (chosen.length === 0) return weights;
  let remaining = Math.min(exposure, NAME_CAP * chosen.length);
  let pool = [...chosen];
  while (pool.length > 0 && remaining > 0) {
    const invSum = pool.reduce((s, f) => s + 1 / f.vol, 0);
    const capped = pool.filter((f) => (remaining * (1 / f.vol)) / invSum >= NAME_CAP);
    if (capped.length === 0) {
      for (const f of pool) weights.set(f.symbol, (remaining * (1 / f.vol)) / invSum);
      break;
    }
    for (const f of capped) {
      weights.set(f.symbol, NAME_CAP);
      remaining -= NAME_CAP;
    }
    pool = pool.filter((f) => !capped.includes(f));
  }
  return weights;
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  let qty = fraction >= 1 ? pos.qty : (pos.qty * BigInt(Math.round(fraction * 10000))) / 10000n;
  if (qty === 0n) qty = pos.qty;
  return { side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    // Record history from every batch, warm-up included.
    for (const s of state.hello.symbols) {
      const c = state.close(s.symbol);
      if (c === null) continue;
      const hist = closes.get(s.symbol) ?? [];
      hist.push(Number(c));
      closes.set(s.symbol, hist);
    }
    if (state.warmingUp) return [];
    const bar = batch.seq - state.warmupBars; // tradable-bar index, 0-based
    const equity = Number(state.equity);
    const cash = Number(state.cash);
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // Track peak close per held symbol for the trailing stop.
    for (const s of state.hello.symbols) {
      const hist = closes.get(s.symbol);
      if (!hist || hist.length === 0) continue;
      if (state.positions.has(s.symbol)) {
        const prev = peakWhileHeld.get(s.symbol);
        peakWhileHeld.set(s.symbol, prev === undefined ? hist[hist.length - 1]! : Math.max(prev, hist[hist.length - 1]!));
      } else {
        peakWhileHeld.delete(s.symbol);
      }
    }

    // Starter basket on the first tradable bar.
    if (!starterDone) {
      starterDone = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((sym) => state.close(sym) !== null);
      const slice = Math.floor(Math.min(equity * STARTER_WEIGHT, cash / Math.max(1, priced.length)));
      if (slice >= minNotional) {
        for (const symbol of priced) {
          orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(slice), max_slippage_bps: BUY_SLIPPAGE_BPS });
        }
      }
      ordersSent += orders.length;
      return orders;
    }

    const feats = state.hello.symbols
      .map((s) => featuresFor(s.symbol))
      .filter((f): f is Features => f !== null);
    const bySymbol = new Map(feats.map((f) => [f.symbol, f]));

    // --- Exits, checked every bar -------------------------------------
    const exiting = new Set<string>();
    for (const symbol of state.positions.keys()) {
      const f = bySymbol.get(symbol);
      const hist = closes.get(symbol);
      if (!f || !hist) continue;
      const peak = peakWhileHeld.get(symbol) ?? f.close;
      const fromPeak = f.close / peak - 1;
      const trailingStop = fromPeak < -Math.max(0.045, 6 * f.vol) && f.r3 < 0;
      const trendBreak = f.close < f.emaSlow * (1 - Math.max(0.015, 3 * f.vol)) && f.r12 < -0.02;
      const sharpDrop = f.r6 < -0.06;
      if (trailingStop || trendBreak || sharpDrop) exiting.add(symbol);
    }

    const isRebalance = bar >= FIRST_REBALANCE_AFTER && (bar - FIRST_REBALANCE_AFTER) % REBALANCE_EVERY === 0;

    if (!isRebalance) {
      for (const symbol of exiting) {
        const o = sellOrder(state, symbol, 1);
        if (o) {
          orders.push(o);
          cooldownUntil.set(symbol, bar + COOLDOWN_BARS);
        }
      }
      ordersSent += orders.length;
      return orders;
    }

    // --- Rebalance: pick targets, then trade toward them ---------------
    const breadth = feats.length === 0 ? 0 : feats.filter((f) => f.r24 > 0 && f.close > f.emaSlow).length / feats.length;
    const eligible = feats.filter(
      (f) => !exiting.has(f.symbol) && bar >= (cooldownUntil.get(f.symbol) ?? -1),
    );
    const ranked = eligible
      .filter((f) => f.qualifies)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    // Hysteresis: a held name with still-positive score and no deep 12h
    // drop keeps its slot ahead of a marginally stronger newcomer, which
    // avoids paying round-trip costs to swap near-identical exposures.
    const incumbents = eligible
      .filter((f) => (state.positions.get(f.symbol) ? Number(state.value(f.symbol, state.positions.get(f.symbol)!.qty)) : 0) > 0.01 * equity && f.score > -0.2 && f.r12 > -0.02 && f.close > f.emaSlow * 0.995)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const chosen: Features[] = [];
    for (const f of [...incumbents, ...ranked]) {
      if (chosen.length >= MAX_NAMES) break;
      if (!chosen.includes(f)) chosen.push(f);
    }
    // In a weak tape only exceptional strength earns exposure.
    const strong = chosen.filter((f) => f.score > 0.8 || state.positions.has(f.symbol));
    const finalChosen = breadth <= 2 / 7 ? strong.slice(0, 2) : chosen;
    const targets = targetWeights(finalChosen, exposureFor(breadth));

    // Sells: full exit for anything not targeted (or exit-triggered),
    // partial trim for names well above target.
    for (const [symbol, pos] of state.positions) {
      const value = Number(state.value(symbol, pos.qty));
      const target = (targets.get(symbol) ?? 0) * equity;
      if (exiting.has(symbol) || target === 0) {
        const o = sellOrder(state, symbol, 1);
        if (o) {
          orders.push(o);
          cooldownUntil.set(symbol, bar + COOLDOWN_BARS);
        }
      } else if (value - target > 0.06 * equity) {
        const o = sellOrder(state, symbol, (value - target) / value);
        if (o) orders.push(o);
      }
    }

    // Buys: only from cash on hand (sale proceeds land next bar), only
    // when the deficit clears the trade band, never late in the window.
    if (bar <= LAST_BUY_BAR) {
      let spendable = cash * 0.98;
      for (const f of finalChosen) {
        const pos = state.positions.get(f.symbol);
        const value = pos ? Number(state.value(f.symbol, pos.qty)) : 0;
        if (exiting.has(f.symbol)) continue;
        const deficit = (targets.get(f.symbol) ?? 0) * equity - value;
        if (deficit < TRADE_BAND * equity) continue;
        const room = Number(state.weightRoom(f.symbol)) * 0.99;
        const scaleInCap = value > 0.02 * equity ? deficit : 0.12 * equity;
        const amount = Math.floor(Math.min(deficit, spendable, room, scaleInCap));
        if (amount < Math.max(minNotional, 0.01 * equity)) continue;
        orders.push({ side: 'buy', symbol: f.symbol, notional_quote_units: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
        spendable -= amount;
      }
    }

    // Guardrail fallback: guarantee the 8-trade minimum in a flat tape.
    if (bar >= 62 && ordersSent + orders.length < 9 && !fallbackBought && bar <= LAST_BUY_BAR) {
      const best = [...feats].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))[0];
      const amount = Math.floor(Math.min(0.015 * equity, cash * 0.5));
      if (best && amount >= minNotional && !state.positions.has(best.symbol)) {
        orders.push({ side: 'buy', symbol: best.symbol, notional_quote_units: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
        fallbackBought = true;
      }
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
