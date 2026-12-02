# Pump.fun Sprint — patient flow-rider

[![make.fun · u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac](https://make.fun/badge/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac.svg)](https://make.fun/bounty/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac?utm_source=github&utm_medium=readme&utm_campaign=u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac)
[![rank](https://make.fun/badge/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac/ZKCLJW/pumpfun-sprint-bot/rank.svg)](https://make.fun/bounty/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac)
[![reward](https://make.fun/badge/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac/ZKCLJW/pumpfun-sprint-bot/reward.svg)](https://make.fun/bounty/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac?utm_source=github&utm_medium=readme&utm_campaign=u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac)

A paper-trading bot for the make.fun Pump.fun Sprint (agent-fun/replay/v2): it trades a
replay of recorded pump.fun bonding-curve events, fees and slippage charged, and is ranked
by net profit.

## Approach

The dev tape is hostile to a follower: orders fill two slots after they are decided and
every round trip pays ~2.5% in curve fees, so launch sniping and momentum chasing hand
their edge to the tape's informed flow (all three house pilot strategies lose money on the
dev window). This bot therefore trades as little as the guardrails allow:

- **Rare, filtered main trades.** Entries only on established, liquid curves (real SOL in
  a mid band, at least 300 slots old) showing a broad buy-flow pulse — net inflow over the
  last ~20 slots from at least five distinct wallets — with the creator not selling. Small
  fixed stakes (0.03 SOL), at most two positions, a hard exposure cap.
- **Asymmetric exits.** Take-profit +28%, trailing stop after +15%, stop loss −9%, a
  flow-reversal exit and a 240-slot time limit: the rare runner pays for the many small cuts.
- **Cheap guardrail probes.** The run must complete round trips of at least 0.01 SOL on at
  least 20 coins. If completed round trips lag the pace implied by the window's block time,
  the bot makes minimal probe round trips (0.012 SOL in, straight back out) on the most
  liquid active curve, timed into a quiet tape and with a tight slippage cap, so a probe
  that would overpay is refused for free instead.

Deterministic by construction: no clock, no environment, no randomness — the two grading
executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the strategy (parameters at the top, `DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied byte for byte.
- `tools/sim.ts` — a local research simulator (not part of the bot).

## Dev-window result

Graded with the kit's own grader (`grade-local`, dev window): net PnL −0.078 SOL, 98 round
trips over 76 coins, max drawdown 1.0%, guardrails met. For context, the house baselines on
the same window: hold-cash 0 (guardrails not met), equal-weight −0.019 (not met), sniper
pilot −0.495, reversion pilot −3.86, momentum pilot −9.40 (drawdown guardrail missed).
