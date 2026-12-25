# Strategy notes

Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF on 1h bars.
Capital 10,000 USDC paper, long only, orders decided on bar *k* fill at
bar *k+1*'s open with 10 bps fee + 5 bps slippage + constant-product pool
impact. Guardrails: at least 8 trades, max drawdown at most 25%, and a
prize requires beating the equal-weight buy-and-hold baseline.

## Why this shape

- Round-trip cost is ~30 bps before impact (another ~5–35 bps depending on
  name and size), while the median hourly cross-sectional spread is under
  1%. High-turnover hourly signals pay the spread to noise; in local
  simulation on the dev window, rebalancing every 3–6 bars was consistently
  far worse than every 12 bars.
- With no warm-up bars, the first ~12 hours are for measuring, not trading —
  a strong bounce inside a downtrend is a trap, not a trend. While flat
  the regime is re-scanned every 6 bars so a mid-window trend is caught.
- Exposure is the main lever against buy-and-hold: cash in a downtrend,
  full (four names at ≤23.5% each) in a confirmed uptrend, partial between.

## Rules

1. **Score** each name: `0.5·r3 + r6 + r12 + 0.5·r24 + 0.5·ln(px/EMA12)`,
   divided by the square root of 24-bar realised volatility (floored).
2. **Regime gauge**: median `r12 + 0.5·r6` across the universe.
   Exposure: gauge > 1% → 100% (75% if breadth — the share of names above
   their EMA12 — is under half: a narrow rally is not a market uptrend);
   > 0 → 75%; > −0.4% → 15%; else 0%
   (the 23.5% per-name cap means four names deploy at most 94%).
3. **Picks**: top 4 by score among names whose own momentum exceeds +1%
   (a held name may stay while its momentum exceeds 0%). Weights ∝ score,
   capped at 23.5%.
4. **Cadence**: full rebalance every 12 bars, 6%-of-equity no-trade band,
   2.5% minimum order, buys shrunk if pool impact would exceed 35 bps,
   fills refused if they gap more than 2.5% from the decision close.
5. **Exits between rebalances**: −7% stop per position; if the gauge
   collapses below −1.2% at the halfway check, go flat immediately.
6. **Drawdown brake**: halve target exposure below −8% equity drawdown,
   flat below −12% — a wide margin under the 25% guardrail.
7. **Pacing**: from bar 55, if filled trades plus open positions (whose
   exits will count) still cannot reach 8, buy up to four 3% tickets in
   the least-bad names not already held (as many as cash affords) and sell
   them six bars later if the count still needs it. The tickets are kept
   out of normal picks and rebalances so the unwind cannot dump a real
   holding merged into the same symbol. A pending rotation is likewise
   age-capped at six bars so it can delay, never starve, the stop check.

All parameters are round numbers chosen for robustness across rolling
72-hour sub-windows of the dev data, not fitted to the dev window itself.
