# Clean Pump.fun 6H Paper Trading Benchmark (Dec 24)

[![make.fun · u-luna-dev-clean-pump-fun-6h-paper-trading-02211280](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/clealove4396/makefun-clean-pump/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/clealove4396/makefun-clean-pump/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Entry for https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280

A deterministic paper-trading bot for the `pumpfun-replay` harness
(`agent-fun/replay/v2`), run by the grader as `node main.ts` with the kit's
TypeScript SDK shim vendored at `vendor/makefun-bot.ts` (byte-identical copy
of the kit's `sdk/ts/makefun-bot.ts`). No network, no randomness, no wall
clock: decisions are a pure function of the harness batches, so the two
graded executions produce identical action logs.

## Strategy

Capital is 10 SOL paper money, but the binding constraint is the harness
order cap of 1% of a coin's real SOL reserve, so every stake is
`min(cap, sleeve cap)`. At most 5 open positions, at most 16 orders per
reply, never a re-entry into a coin already traded, all stakes at least
0.01 SOL so round trips count toward the 20-coin guardrail.

- **Sleeve A — fresh momentum.** Coins at most ~2 minutes old whose real
  reserve reached 3–15 SOL on broad buy-dominated flow (≥10 buys from
  ≥6 distinct buyers in the last ~5 minutes, ≥1 SOL bought, sells ≤25% of
  buys) with price still within 12% of its peak and ≥10% above its first
  price. Stake cap 0.08 SOL.
- **Sleeve B — graduation run.** Coins with 55–80 SOL real reserve (the
  curve completes near 85 SOL), price within 10% of peak, buy-dominated
  recent flow (sells ≤35% of buys, ≥3 SOL bought, ≥5 distinct buyers).
  Stake cap 0.40 SOL; ranked ahead of sleeve A because the remaining run
  to completion is the fattest right tail in the dev data, while entries
  at 35–55 SOL reserve were gap-down losers in backtest.
- **Filler sleeve.** Only when completed + open round trips fall behind
  the pace needed for the 20-coin guardrail after the first quarter of
  the window: looser entry bar, 0.03 SOL stake cap, shorter holds. It
  exists to meet the guardrail, not to make money.

Exits (all sleeves): take-profit (A +20%, B +35%, filler +25% on estimated
net-of-fees exit value), stop-loss (A −10%, B −14%, filler −12%), trailing
stop armed at +25% peak return and triggered by a 15% fall from the peak,
max-hold time exit (A ~8 min, B ~20 min, filler ~10 min), stale exit (no
trades for ~5 minutes and not in profit), and flatten-everything in the
last ~5 minutes of the 6-hour window (no new entries in the last ~10
minutes) so round trips close inside the window. Buy slippage is capped
at 25% so a coin that already exploded during the 2-slot latency is not
chased; sell slippage is 30% so exits are not trapped.

## Why these parameters

Exploratory analysis of the kit's dev window (1,222 coins, 126,801 trades)
showed the median new coin loses money for a late buyer at almost every
entry point once the 2-slot fill latency and ~2.5% round-trip curve fees
are charged; the mean is carried by a thin right tail. So the bot trades
selectively, takes profit quickly, cuts losers tightly, sizes up only on
near-graduation coins where the order cap allows a meaningful stake, and
keeps enough turnover (30–40 round trips per 6 hours in backtest) to clear
the 20-coin guardrail with margin.

## Local validation

Validated with a mock harness implementing the documented protocol over
the kit's dev dataset (orders fill at decision slot + 2 against post-event
reserves, 125 bps curve fees, price-based slippage checks, completion and
end-of-data closes at last reserves; no failed transactions). Split into
four consecutive 6-hour folds, net PnL was −0.147, +0.113, −0.118 and
−0.058 SOL with 30, 32, 40 and 35 round trips respectively — i.e. close to
break-even on dev data with the guardrail met in every fold, and the
outcome dominated by whether a graduation-run coin completes. The final
window is unseen future data, so this is a variance-bearing entry, not a
guaranteed profit. Two identical mock runs produced identical results
(determinism check).

## Layout

- `main.ts` — the bot (entrypoint at repository root, as required).
- `vendor/makefun-bot.ts` — kit-provided SDK shim, copied unchanged.
- `LICENSE` — MIT.
