# Kestrel Hourly Rotation

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/marzukymavlogig-cloud/u-kestrel-forge-free-solana-hourly-51dd9972/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/marzukymavlogig-cloud/u-kestrel-forge-free-solana-hourly-51dd9972/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for the make.fun bounty
[Free Solana Hourly Bars Sprint: 72h Net PnL](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972):
a long-only trading bot for the `solana-bars-1h` interface (FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH, WIF on hourly bars), scored on net PnL
over a 72-hour forward window against the house equal-weight
buy-and-hold baseline.

## Strategy

Two edges over buy-and-hold, protected from churn:

- **Concentration.** Instead of diluting equally into all seven symbols,
  hold the four strongest names near the 25% weight cap (23.5% each,
  94% gross). Strength is a volatility-normalised momentum score over
  3/6/12/24h returns (short horizons weighted most), with an incumbent
  bonus so a held name is not swapped out on noise, and a dip bonus for
  washed-out names that have started stabilising.
- **Regime gating.** Gross exposure follows the median symbol's trend
  and breadth: 94% when the tape is up or still positive, 60% when weak,
  and 0% (cash) when the median 12h return is below −1% with at most
  3 of 7 symbols positive. A crash guard exits everything if the median
  symbol drops 1.8% in 3h or 3% in 6h; re-entry needs a confirmed surge
  (median +1.2% in 3h with the 6h median positive) or the next rotation.
  Each held name also carries an 8% trailing stop from its peak close.

Mechanics that keep costs down: deploy 77% equally on the first tradable
bar (participate immediately, keep cash so the first rotation can buy
before its sells settle), first scored rotation at hour 12, then every
12h; a 1.2%-of-equity no-trade band; rotations walk to target over a
3-bar chase window because sell proceeds cannot fund buys in the same
reply. The bot is deterministic — no clock, environment, or randomness —
and builds history from warm-up bars when the harness supplies them.

## Run

Node 22, no dependencies. The grader runs it as `node /bot/main.ts`,
speaking `agent-fun/bars-replay/v1` (one JSON line per bar on stdin,
one reply per batch on stdout) via the vendored shim in
`vendor/makefun-bars.ts`:

```sh
node main.ts
```

Local grading against the kit's dev window:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver docker
```

## Local dev-window result

On the kit's frozen dev window (136 hourly bars, a falling tape),
graded locally with the kit CLI: net PnL **−515.01 USDC**, max drawdown
6.39%, 54 trades, 0 rejected orders, guardrails met — against the house
buy-and-hold baseline's **−869.34 USDC** and 10.92% drawdown on the same
window, a margin of +354.33 USDC. The final window is a separate 72h
forward window, so this is evidence about downside behaviour, not a
promise about the final score.
