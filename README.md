[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/afox63375-maker/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/afox63375-maker/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

# First-Light Ladder

A paper-trading bot for the pump.fun bonding-curve replay ("Two Dollars, One Replay").
It watches every curve from its CreateEvent and buys only launches whose opening tape
looks alive: the creator put in a little skin in the game (0.2–1 SOL) but did not buy
like a whale, several distinct wallets bought, and the price has not already mooned.
It buys small first (the per-reply cap is 1% of the real reserve) and ladders in only
while the reserve keeps growing and the price steps up. Every position is sold whole
on a take-profit, a trailing stop, a hard stop, or a 30-slot hold limit.

- `main.ts` — the strategy (TypeScript, Node 22 standard library only, deterministic:
  no clock, no environment, no randomness; the only state is what the hello and the
  batches carry in).
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte.

## Dev backtest (kit dataset, 24h, 1222 mints)

- Net PnL **+0.3168 SOL**, 275 fills, 120 coins, 120 round trips, 39 wins,
  max drawdown 1.11%. Still +0.1139 SOL at 2x fees.
- Two full runs produce byte-identical action logs (deterministic).

## Play on make.fun

https://make.fun/r/1hh4a8y6
