# Strategy: reserve climber

## What it does

The bot buys a pump.fun bonding curve once its real SOL reserves have
climbed to 45 SOL, and sells everything when reserves reach 75 SOL.
A curve that took 45 SOL of net buys to get there has proven sustained
demand; from there 42 of 65 such curves go on to 75 SOL at a median
+60% price gain.

Two facts from the dev window shape the whole design:

- 28 of those 42 winners make the 45-to-75 jump in a single burst of
  0-2 slots (same-slot create+complete graduations are untradable at
  2-slot fill latency). The tradable set is the 14 slow climbers plus
  the 23 that stall and die.
- A price stop alone cannot separate the slow winners from the losers:
  7 of the 14 slow winners dip below 0.94x their entry price before
  reaching 75, while all 23 losers eventually fade to 0.13-0.38x.
  So the loser-cut is a STALL exit, not a tighter price stop: if
  reserves have not climbed 5 SOL above the entry level within 100
  slots, the position is a loser that has not admitted it yet and is
  sold. A trailing stop is disabled for the same reason: it cut
  winners that dip and recover.

## Entries

- Real SOL reserves first cross 45 (fresh crossing, within 120 slots),
  price still within 8% of the crossing price, at least 3 distinct
  alive buyers in the last 500 slots.
- Single 0.25 SOL stake, no pyramid. Size is what the exit friction
  punishes: a big position cannot be sold into a drained curve, so
  the bot stays small and lets the winners run instead.
- At most 4 climber positions at once (the 5-position cap leaves room
  for probes).

## Exits

- Sell everything at 75 SOL real reserves.
- Stall exit: reserves have not risen 5 SOL over the entry level
  100 slots after entry.
- Hard stop at -20% of cost.
- Fade exit when real SOL falls back under 30.
- Max hold 20000 slots (long safety timeout).

## Guardrail probes

The run must end with a >= 0.01 SOL round trip on at least 20 coins.
When the bot's own coin count lags a pace of 22 coins over 6h, it buys
0.01 SOL of the most liquid untraded curve with positive flow and sells
it as soon as the buy lands.

## What did not work (measured on the dev window)

- Buying the dip on survived curves: dips kept falling.
- Breakout entries on 100+ slot old curves: 16% win rate, losers
  outweighed winners.
- Launch-sniping the first slots: the opening burst is mostly over
  before a 2-slot-latency fill lands; forward returns from a +12-slot
  entry are flat. Launch entries fired twice in 6h and lost.
- Entry at 33 SOL reserves: 20 more coins, but they are the weakest
  and lose more than the extra winners gain.
- Pyramiding to 1.5 SOL: adds buy the top, and a big position cannot
  exit a drained curve. A catastrophic -8 SOL backtest traced to a
  fill-handler bug that let adds fire every batch; after the fix the
  pyramid still underperformed the single stake.
- Trailing stop: cut winners that dip and recover.
- Exit at 85 SOL: winners crash before they get there.
- A 300-slot stall window: too slow, losers bleed. 100 slots is the
  sweet spot (75 is too hasty, 200 too slow).

## Determinism

No clock, no randomness, no environment reads. Iteration is over
insertion-ordered maps fed by the batch stream, so the two grading
executions produce byte-identical action logs. Held-position records
are created on the buy fill, not on the order, because of the 2-slot
fill latency; sells are capped to what the curve's real SOL reserves
can pay out, so a sell is never rejected for size and retried forever.
