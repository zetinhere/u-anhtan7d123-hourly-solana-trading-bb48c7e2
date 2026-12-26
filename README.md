# Dip-Tilted Regime Basket

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/zetinhere/u-anhtan7d123-hourly-solana-trading-bb48c7e2/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/zetinhere/u-anhtan7d123-hourly-solana-trading-bb48c7e2/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript trading bot for the hourly Solana bars replay
(`agent-fun/bars-replay/v1`) on [make.fun](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2).
Paper trading only: it speaks the replay line protocol on stdin/stdout and never
touches a real account, key, or network.

## Strategy

At hourly horizons these tokens mean-revert cross-sectionally — 12–24h losers
tend to bounce, while chasing 12h winners pays fees to buy the top — and the
market-wide drift decides how much exposure is worth carrying. So the bot:

- holds a broad basket (up to 6 of the 7 symbols, each under the 25% cap),
  tilted toward recent 6h/12h losers trading below their 18h EMA and toward
  calmer names;
- sizes total exposure (70–95% of equity) by a market trend score built from
  mean 6h/12h/24h returns and breadth above the EMA;
- rebalances only every 18 hours and ignores drift under 6% of equity, because
  fees plus pool impact run ~15–25 bps a side and turnover is the enemy;
- flattens everything after a 1.75% equity drawdown from its peak and cools off
  for 12 bars before it may re-enter.

Parameters were chosen on rolling 72h windows of the dev cut and on a
log-mirrored copy of it, so the choice is not fitted to a downtrend alone.
No lookahead: decisions use only bars already received, and fills happen at
the next bar's open under the harness model. No clock, randomness, or
environment reads — two runs produce byte-identical order logs.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Node 22.18+ runs the TypeScript as-is. No dependencies.
