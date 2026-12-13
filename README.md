# u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/liuyue449-spec/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/liuyue449-spec/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A second-wave paper-trading bot for the pump.fun 6-hour free paper replay on
[make.fun](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).
It skips the creator-and-sniper scrum in a coin's first seconds and buys only
once at least seven distinct non-creator wallets have bought, sells are still
under 10% of traded SOL, the creator has not sold or loaded up, the price is
between creation and +40%, and the real SOL reserve is deep enough for a
meaningful ticket under the 1%-of-reserve order cap. One ticket per coin,
then a mechanical exit: +18% take-profit, −7% stop-loss, a trailing stop
after +8%, a 250-slot hold cap, a stale-tape exit, and an immediate exit if
the creator sells. Paper money only; no real funds traded.

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts` (Node 22); `main.ts` is erasable
TypeScript with no build step and no dependencies. It speaks
`agent-fun/replay/v2` on stdin/stdout through the vendored shim in
`vendor/makefun-bot.ts`: the harness sends a `hello` line (caps, fees,
capital), then one `batch` per slot (events, marks, fills), and the bot
answers each batch with its orders. Deterministic: no clock, no randomness,
no network, no I/O beyond the harness lines, so the replay's two executions
produce identical action logs.

## Dev-window result

Graded locally with the kit's own grader on the published dev window:
net **+0.0259 SOL** on 10 SOL paper capital, 43 coins with a qualifying
round trip, 83 fills, max drawdown **0.62%**, guardrails met. The 90%
bootstrap interval over coins contains breakeven, and the final is a fresh
6-hour window, so the dev score is a sanity check, not a forecast.
