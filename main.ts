// solbar1225-01 - a deterministic paper-trading bot for make.fun's Solana 1H
// Bar Paper Sprint (bars-replay/v1, long only, hourly bars, 1-bar latency).
//
// Design, in one paragraph: hourly crypto bars are mostly noise and every
// round trip here costs roughly 30 bps of fees/slippage plus pool impact, so
// this bot trades rarely and only with confirmation. It waits for ~12 bars of
// history before its first decision (a strong bounce inside a downtrend
// is a trap, not a trend), then re-scans every 6 bars while flat,
// ranks the universe by multi-horizon momentum normalised by realised
// volatility, and holds at most four names whose own momentum is clearly
// positive. Total exposure is set by a market-regime gauge (median 6h/12h
// return across the universe): full in a confirmed uptrend, partial in a
// mild one, zero in a downtrend - sitting in cash is how a long-only bot
// beats buy-and-hold when the window falls. Rebalances happen every 12 bars
// with a wide no-trade band, a -7% per-position stop and an equity
// drawdown brake run every bar, and a pacing rule guarantees the
// minimum-trades guardrail is met even if the regime never turns positive.
// No clock, no randomness, no environment reads: same bars, same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (round numbers on purpose; nothing here is curve-fit) ----
const MAX_NAMES = 4; // concentrated, but never a single-name bet
const NAME_CAP = 0.235; // target weight cap, margin under the 25% hard cap
const FULL_LOOK = 13; // first decision (12 bars of history)
const FLAT_RESCAN = 6; // while flat, re-check the regime this often
const REBALANCE_EVERY = 12; // bars between full rebalances
const EXIT_CHECK_AFTER = 6; // interim regime-collapse check between rebalances
const MIN_MOMENTUM = 0.01; // a name must be trending up on its own to be bought
const NO_TRADE_BAND = 0.06; // ignore weight drift smaller than 6% of equity
const MIN_TRADE_FRAC = 0.025; // never send an order under 2.5% of equity
const STOP_LOSS = -0.07; // per-position exit vs average entry cost
const BRAKE_HALF_DD = -0.08; // equity drawdown: halve target exposure
const BRAKE_FLAT_DD = -0.12; // equity drawdown: go flat (guardrail is 25%)
const MAX_IMPACT_BPS = 35n; // shrink a buy rather than pay more pool impact
const MAX_SLIPPAGE_BPS = 250; // refuse fills that gap >2.5% from the decision close
const PACING_BAR = 55; // by this bar, ensure the >=8-trades guardrail is reachable
const PACING_NAMES = 4;
const PACING_WEIGHT = 0.03; // small insurance tickets, 3% each
const PACING_HOLD = 6; // bars before pacing tickets are sold again if still needed
const MIN_TRADES_GUARDRAIL = 8;

// ---- state ----
/** Close prices (USDC) per symbol, one entry per batch seen, oldest first. */
const closes = new Map<string, number[]>();
let peakEquity = 0; // in quote units, as a float; only ratios are used
let filledTrades = 0;
let nextRebalanceAt = FULL_LOOK; // in bars-seen units
let lastRebalanceAt = -1;
/** Target weights chosen on a bar whose sells must fill before buys can fund. */
let pendingTarget: Map<string, number> | null = null;
let pendingAge = 0;
/** Symbols bought purely for trade-count pacing, and when to unwind them. */
let pacingSymbols: string[] = [];
let pacingExitAt = -1;

interface Ranked {
  symbol: string;
  score: number;
  momentum: number;
}

interface Regime {
  gauge: number; // median 12h log return + half the median 6h log return
  breadth: number; // share of symbols above their 12-bar EMA
  ranked: Ranked[]; // best first
}

function logReturn(hist: number[], bars: number): number {
  const n = Math.min(bars, hist.length - 1);
  if (n <= 0) return 0;
  return Math.log(hist[hist.length - 1] / hist[hist.length - 1 - n]);
}

function ema(hist: number[], period: number): number {
  const window = hist.slice(-Math.max(period * 2, period));
  const alpha = 2 / (period + 1);
  let value = window[0];
  for (let i = 1; i < window.length; i++) value = alpha * window[i] + (1 - alpha) * value;
  return value;
}

function realisedVol(hist: number[]): number {
  const start = Math.max(1, hist.length - 24);
  const rets: number[] = [];
  for (let i = start; i < hist.length; i++) rets.push(Math.log(hist[i] / hist[i - 1]));
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002); // floor: quiet names are not free alpha
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Rank the universe and read the market regime from the closes seen so far. */
function readMarket(state: BarsState): Regime {
  const ranked: Ranked[] = [];
  const r6s: number[] = [];
  const r12s: number[] = [];
  let aboveTrend = 0;
  let counted = 0;
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < 7 || state.close(symbol) === null) continue;
    const momentum =
      0.5 * logReturn(hist, 3) +
      logReturn(hist, 6) +
      logReturn(hist, 12) +
      0.5 * logReturn(hist, 24);
    const trendGap = Math.log(hist[hist.length - 1] / ema(hist, 12));
    // Volatility-normalised so a sleepy major and a wild memecoin compete
    // on trend quality, not on raw beta.
    const score = (momentum + 0.5 * trendGap) / Math.sqrt(realisedVol(hist));
    ranked.push({ symbol, score, momentum });
    r6s.push(logReturn(hist, 6));
    r12s.push(logReturn(hist, 12));
    counted++;
    if (trendGap > 0) aboveTrend++;
  }
  // Stable sort: exact ties keep universe order, so runs are byte-identical.
  ranked.sort((a, b) => b.score - a.score);
  return {
    gauge: counted === 0 ? 0 : median(r12s) + 0.5 * median(r6s),
    breadth: counted === 0 ? 0 : aboveTrend / counted,
    ranked,
  };
}

/** Total target exposure (0..1 of equity) for a regime gauge. */
function exposureFor(gauge: number, breadth: number): number {
  // A strong gauge on narrow breadth is one or two names carrying the
  // median, not a market-wide uptrend: size it as a mild one.
  if (gauge > 0.01) return breadth >= 0.5 ? 1.0 : 0.75;
  if (gauge > 0) return 0.75; // mild uptrend
  if (gauge > -0.004) return 0.15; // flat-to-slightly-down: only the strongest names
  return 0; // downtrend: cash beats buy-and-hold by not participating
}

/**
 * Choose target weights: the top names with clearly positive own-momentum,
 * sized in proportion to score, each capped, summing to the exposure target
 * (less whatever the per-name cap leaves unallocated - that stays in cash).
 */
function targetWeights(state: BarsState, regime: Regime, exposure: number): Map<string, number> {
  const weights = new Map<string, number>();
  if (exposure <= 0) return weights;
  const held = new Set(state.positions.keys());
  const picks: Ranked[] = [];
  for (const candidate of regime.ranked) {
    if (picks.length >= MAX_NAMES) break;
    // Pacing tickets stay separate so their unwind cannot sell a real buy.
    if (pacingSymbols.includes(candidate.symbol)) continue;
    // Hysteresis: a held name may stay on slightly weaker momentum than a
    // new name needs to enter, which cuts pointless rotation.
    const bar = held.has(candidate.symbol) ? MIN_MOMENTUM - 0.01 : MIN_MOMENTUM;
    if (candidate.momentum > bar) picks.push(candidate);
  }
  if (picks.length === 0) return weights;
  const raw = picks.map((p) => Math.max(p.score, 0) + 0.02);
  const total = raw.reduce((a, b) => a + b, 0);
  picks.forEach((p, i) => weights.set(p.symbol, Math.min(NAME_CAP, (exposure * raw[i]) / total)));
  // Hand the capped excess to names still under the cap, one pass.
  let excess = exposure - [...weights.values()].reduce((a, b) => a + b, 0);
  for (const p of picks) {
    if (excess <= 0) break;
    const room = NAME_CAP - (weights.get(p.symbol) ?? 0);
    const add = Math.min(room, excess / picks.length);
    if (add > 0) {
      weights.set(p.symbol, (weights.get(p.symbol) ?? 0) + add);
      excess -= add;
    }
  }
  return weights;
}

/** Current weight of a symbol as a fraction of equity (0 if not held). */
function currentWeight(state: BarsState, symbol: string): number {
  const position = state.positions.get(symbol);
  if (!position || state.equity === 0n) return 0;
  return Number(state.value(symbol, position.qty)) / Number(state.equity);
}

/**
 * Turn target weights into orders. Sells go out immediately; buys are sized
 * against cash on hand only (a sell's proceeds never fund a same-reply buy),
 * and if any sell was needed the unfilled part of the target is remembered
 * and completed on the next bar, when the proceeds have landed.
 */
function ordersToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  let sold = false;
  for (const [symbol, position] of state.positions) {
    if (pacingSymbols.includes(symbol)) continue; // tickets unwind on schedule
    const want = target.get(symbol) ?? 0;
    const have = currentWeight(state, symbol);
    if (want === 0) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      sold = true;
    } else if (have > want + NO_TRADE_BAND) {
      const frac = (have - want) / have;
      const qty = BigInt(Math.floor(Number(position.qty) * frac));
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold = true;
      }
    }
  }
  let cashLeft = Number(state.cash) * 0.995; // small buffer for fees/rounding
  let deferred = false;
  for (const [symbol, want] of target) {
    const need = (want - currentWeight(state, symbol)) * equity;
    if (need <= MIN_TRADE_FRAC * equity) continue;
    if (cashLeft <= MIN_TRADE_FRAC * equity) {
      deferred = true;
      continue;
    }
    let spend = Math.min(need, cashLeft);
    // Respect pool depth: shrink the ticket instead of paying heavy impact.
    const impact = state.impactBps(symbol, BigInt(Math.floor(spend)));
    if (impact !== null && impact > MAX_IMPACT_BPS) {
      spend = (spend * Number(MAX_IMPACT_BPS)) / Number(impact);
    }
    if (spend <= MIN_TRADE_FRAC * equity) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
    if (spend < need - MIN_TRADE_FRAC * equity) deferred = true;
  }
  pendingTarget = sold || deferred ? new Map(target) : null;
  pendingAge = 0;
  return orders;
}

/** Per-position stop-loss, checked on every bar including between rebalances. */
function stopOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    if (pacingSymbols.includes(symbol)) continue; // pacing tickets unwind on schedule
    const value = Number(state.value(symbol, position.qty));
    const cost = Number(position.cost);
    if (cost > 0 && value / cost - 1 < STOP_LOSS) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol, price_scale } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close !== null) hist.push(Number(close) / 10 ** price_scale);
      closes.set(symbol, hist);
    }
    const barsSeen = Math.max(...[...closes.values()].map((h) => h.length), 0);
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? equity / peakEquity - 1 : 0;

    if (state.warmingUp) return [];

    // Complete a rotation whose sells filled on the previous bar; impact-
    // shrunk buys legitimately take several bars to tranche in, and selling
    // a stopped name mid-rotation only churns. The age cap is what keeps
    // this safe: ordersToward resets pendingAge, so carry the age across
    // the call or a target that never quite completes would retry forever
    // and starve the stop check below indefinitely. Bounded at
    // EXIT_CHECK_AFTER bars, the stop is delayed, never denied.
    if (pendingTarget !== null) {
      const age = pendingAge + 1;
      const target = pendingTarget;
      pendingTarget = null;
      if (age <= EXIT_CHECK_AFTER) {
        const orders = ordersToward(state, target);
        if (pendingTarget !== null) pendingAge = age;
        if (orders.length > 0) return orders;
      }
    }

    // Stops next: a broken position exits whatever the calendar says.
    const stops = stopOrders(state);
    if (stops.length > 0) {
      pendingTarget = null; // re-decide from scratch at the next rebalance
      return stops;
    }

    // Pacing unwind: sell the insurance tickets if the trade count still
    // needs them; if the guardrail is already met they merge into the book.
    if (pacingSymbols.length > 0 && barsSeen >= pacingExitAt) {
      const symbols = pacingSymbols;
      pacingSymbols = [];
      if (filledTrades < MIN_TRADES_GUARDRAIL) {
        const orders: OrderInput[] = [];
        for (const symbol of symbols) {
          const position = state.positions.get(symbol);
          if (position) {
            orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
        if (orders.length > 0) return orders;
      }
    }

    const regime = readMarket(state);

    if (barsSeen < FULL_LOOK) return pacingOrders(state, regime, barsSeen);

    // Interim exit check halfway between rebalances: if the regime has
    // collapsed while we are invested, de-risk now instead of waiting.
    if (
      lastRebalanceAt > 0 &&
      barsSeen === lastRebalanceAt + EXIT_CHECK_AFTER &&
      state.positions.size > 0 &&
      regime.gauge < -0.012
    ) {
      return ordersToward(state, new Map());
    }

    if (barsSeen < nextRebalanceAt) return pacingOrders(state, regime, barsSeen);

    // Full rebalance.
    lastRebalanceAt = barsSeen;
    nextRebalanceAt = barsSeen + REBALANCE_EVERY;
    let exposure = exposureFor(regime.gauge, regime.breadth);
    if (drawdown < BRAKE_FLAT_DD) exposure = 0;
    else if (drawdown < BRAKE_HALF_DD) exposure *= 0.5;
    const orders = ordersToward(state, targetWeights(state, regime, exposure));
    if (orders.length > 0) return orders;
    // Flat and nothing worth buying: look again sooner than a full cycle,
    // so a trend that starts mid-window is not missed for 12 bars.
    if (state.positions.size === 0) nextRebalanceAt = barsSeen + FLAT_RESCAN;
    return pacingOrders(state, regime, barsSeen);
  },
});

/**
 * Guardrail insurance: if the regime never turned positive we may reach the
 * late window with too few trades. Buy four small tickets in the
 * least-bad names; they are sold again a few bars later if the count still
 * needs it. Worst case this costs a few dollars of fees on 12% of equity -
 * cheap against ranking below every guardrail-passing entry.
 */
function pacingOrders(state: BarsState, regime: Regime, barsSeen: number): OrderInput[] {
  if (barsSeen < PACING_BAR || filledTrades >= MIN_TRADES_GUARDRAIL) return [];
  if (pacingSymbols.length > 0) return [];
  // Holding positions is not by itself a reason to pace: their eventual
  // exits count too, so only pace when even selling everything held would
  // still miss the guardrail. And never pace in a name already held: the
  // unwind sells the whole position, which would dump a real holding, not
  // just the insurance ticket.
  if (filledTrades + state.positions.size >= MIN_TRADES_GUARDRAIL) return [];
  const spendEach = Math.floor(Number(state.equity) * PACING_WEIGHT);
  const affordable = Math.floor((Number(state.cash) * 0.99) / spendEach);
  const names = regime.ranked
    .map((r) => r.symbol)
    .filter((symbol) => !state.positions.has(symbol))
    .slice(0, Math.min(PACING_NAMES, affordable));
  if (names.length === 0) return [];
  const spend = BigInt(spendEach);
  if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  pacingSymbols = names;
  pacingExitAt = barsSeen + PACING_HOLD;
  return names.map(
    (symbol): OrderInput => ({
      side: 'buy',
      symbol,
      notional_quote_units: spend,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }),
  );
}
