# Two Dollars, One Replay — Paper Bot

A paper trading bot for the make.fun `pumpfun-replay/v2` harness
(`agent-fun/replay/v2`). It trades 10 SOL of paper money on the house's replay
of pump.fun bonding-curve events. Standard library only, deterministic.

## Strategy — fresh-runner sniper

Buy a new curve in its first 2 slots only when the opening tape shows broad,
genuine demand:

- at least 4 distinct non-creator buyers and at least 4 buys,
- at least 0.2 SOL net inflow,
- the creator bought 0.005–3 SOL and has not sold,
- not a mayhem-mode launch.

One shot per mint, 0.06 SOL stake, at most 5 open positions. Exits: stop-loss
at −30%, trailing stop (arms at +15%, trails 12%), max hold 600 slots, and an
instant exit if the creator sells. No leverage, no shorts, no randomness, no
clock — insertion-ordered maps and BigInt arithmetic only, so the two harness
executions agree byte for byte.

## Run

The grader runs `node main.ts`; the bot speaks the harness JSONL protocol on
stdin/stdout (hello / batch / done, one reply line per batch).

## Files

- `main.ts` — the whole bot: protocol driver + strategy.
- `.makefun/freshness.json` — drand anchor for this competition.
- `.makefun/owner.json` — entrant wallet claim.
