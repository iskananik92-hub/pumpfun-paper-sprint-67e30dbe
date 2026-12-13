# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/iskananik92-hub/pumpfun-paper-sprint-67e30dbe/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/iskananik92-hub/pumpfun-paper-sprint-67e30dbe/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Paper-trading bot for the `pumpfun-replay/v2` harness (`agent-fun/replay/v2`
protocol), 10 SOL paper capital. Entrypoint `main.ts` (Node 22 TypeScript),
with the kit SDK shim vendored byte-identical at `vendor/makefun-bot.ts`.
Deterministic: no clock, no randomness, no network.

## Strategy

Two sleeves:

- **Core** — young coins (age <= 900 slots) whose real SOL reserve is at
  least 21 SOL and grew by at least 6 SOL within 100 slots, with cumulative
  sell share <= 18% and <= 16 distinct buyers: fast, broad accumulation.
  Positions are built up to 2.0 SOL with 99bps-of-reserve adds on following
  slots while sell share stays <= 12%, only into positions already in profit
  and with no add already in flight. Buy orders carry a 10% slippage cap.
  Exits: -15% stop-loss, trailing stop armed at +20% peak gain exiting on a
  22% fall from peak value, sell half at +70%, stale (1800 slots, gain
  < 10%) and time (3600 slots) stops, and a quiet-coin exit.
- **Filler** — only when the qualified-coin count (round trips of
  >= 0.01 SOL) falls behind the pace needed to reach 20 distinct coins in a
  6h window: 0.04 SOL zero-slippage early entries (age <= 600 slots, reserve
  5–30 SOL, growing, low sell share), at most 22 filler mints, always leaving
  a position slot free for core. A filler showing the core shape is upgraded
  to core. A mint is never re-entered after exit, and a drawdown guard halts
  new entries below 58% of peak equity.

## Measured dev result (honest)

Kit `grade-local --driver process` on the dev sample, final version:

- Net PnL **+1.551 SOL** (return +15.51%), max drawdown **14.41%**
- 97 fills over **32 coins**, 32 round trips, win rate 34.4%
- Guardrails met (>= 20 distinct round-trip coins, drawdown <= 50%)
- Deterministic: L1 regrade reproduced byte for byte
- Caveat: gains stay concentrated in the top 3 coins; without them net PnL
  is -1.62 SOL. The dev window is one sample, not a forecast for the frozen
  final window.

### Tuning rounds on dev PnL

1. Initial spec (3.2 SOL core target, adds every slot): **-1.057 SOL**,
   DD 29.4%, 32 coins, 125 fills.
2. Growth vs oldest in-window snapshot instead of window low: -1.057 SOL
   (identical entries).
3. Adds only in profit with none in flight: **-0.849 SOL**, DD 20.1%.
4. Core target 3.2 -> 2.0 SOL: **+0.953 SOL** (kept). Bracket checks:
   1.5 SOL gave +0.470 SOL, 2.5 SOL gave -0.176 SOL.
5. Trailing drop 22% -> 15% at the 2.0 target: -0.091 SOL (reverted).
6. Chase sweep (33 variants: stop, trailing arm/drop, take-half, stale/time/
   quiet exits, reserve/growth/sell-share/buyer entry filters): wider stop
   and earlier trailing arm won monotonically (stop -5%/-6% ~ -0.66, -12%
   +1.175, -15% +1.224; arm +20% +1.280 vs +30% +0.953, +45% +0.881).
   Combined stop -15% + arm +20%: **+1.551 SOL**, DD 14.41% (kept). The
   neighbourhood is a plateau, not a spike: stop -12..-18% x arm +15..+20%
   all measured +1.41..+1.55 SOL. Entry filters were already near-optimal
   (reserve 15/28, growth 4/9, buyers 10/24 all worse; sell-share inert).
