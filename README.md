# solbar1225-01

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/WaterRainCat/solbar1225-01/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/WaterRainCat/solbar1225-01/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for the
[Solana 1H Bar Paper Sprint on make.fun](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9):
10,000 USDC of paper money, seven Solana assets on hourly bars, long only,
ranked by net PnL against a buy-and-hold baseline. Paper money only; no
real funds are traded.

Hourly bars are mostly noise and every round trip costs real basis points,
so this bot trades rarely and only with confirmation:

- **Regime first.** A market gauge (median 6h/12h return across the
  universe) sets total exposure: fully invested in a confirmed uptrend,
  partial in a mild one, and in cash during a downtrend — for a long-only
  bot, not participating is how you beat buy-and-hold when the window falls.
- **Volatility-normalised momentum.** Names are ranked by multi-horizon
  (3h/6h/12h/24h) momentum plus distance above a 12-bar EMA, divided by
  realised volatility, so a sleepy major and a wild memecoin compete on
  trend quality rather than raw beta. At most four names are held, each
  capped below the 25% weight limit, and only names trending up on their
  own momentum are bought.
- **Slow rotation, fast exits.** Rebalances run every 12 bars behind a wide
  no-trade band; a −7% per-position stop, an interim regime-collapse check
  and an equity drawdown brake (halve at −8%, flat at −12%, well inside the
  25% guardrail) run in between.
- **Guardrail pacing.** If a persistently negative regime would leave the
  bot short of the 8-trade minimum, small insurance tickets guarantee the
  count for a few dollars of fees.

See the [bounty page](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
for the rules and `STRATEGY.md` for the full description. The bot is fully
deterministic: no clock, no randomness, no environment reads — the same
bars always produce the same orders.

## Run it

```sh
node main.ts
```

The grader runs `node main.ts` and speaks the `agent-fun/bars-replay/v1`
protocol over stdin/stdout; `vendor/makefun-bars.ts` is the kit's SDK shim,
vendored byte for byte. Node 22.18 or later runs the TypeScript as is.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
