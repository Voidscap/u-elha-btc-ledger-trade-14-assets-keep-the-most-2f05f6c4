# Strategy

## Idea in one line

Hold BTC by default; own an asset only while its price is in a confirmed
uptrend against BTC, and get out as soon as the trend breaks.

## How the bot decides

For each asset (ETH, SOL, RAY) independently, the bot keeps the last 48
closing prices (48 fifteen-minute candles = 12 hours) and their sum.

- **No signal before 48 closes.** Until an asset has 48 closes of history
  the bot holds. This is the warm-up: it never trades on a one-candle move.
- **Enter:** when the latest close is more than 1% above the 48-candle
  simple moving average (`close * 4800 > sum48 * 101`), the asset is in an
  uptrend. If the bot holds none of it, it buys **33% of total holdings**.
  Three assets entering together can therefore invest at most 99%.
- **Stay:** while the close stays inside the ±1% band around the average,
  the bot does nothing — no pyramiding, no profit-taking, no re-entry.
- **Exit:** when the latest close falls more than 1% below the 48-candle
  average (`close * 4800 < sum48 * 99`), the trend is broken. If the bot
  holds the asset, it sells **100%**.
- **Re-enter:** only when the close again clears the average by more than
  1%. A whipsaw inside the band costs nothing.

## Why this shape

- **Fees dominate short-term trading.** Every trade pays 0.3%, so a
  round trip costs 0.6%. The 15-minute candle returns in the practice
  window have a per-candle standard deviation of about 0.3–0.5% and
  slightly *negative* lag-1 autocorrelation for ETH and SOL: following
  single candles (the momentum baseline) trades ~440 times, pays ~23% of
  the starting BTC in fees, and finishes at 0.79 BTC. This bot trades a
  handful of times per window instead.
- **The score punishes drawdown as much as it rewards gains**
  (score = final BTC × (1 − worst drawdown)). Simply holding the assets
  through the practice window scores well (final 1.08 BTC, drawdown 2.5%),
  but in a falling market it would give back ~9% and draw down ~10%.
  The trend filter keeps most of the upside in a rising market and steps
  aside in a falling one: on the practice window it scores ~1.045 BTC,
  and on the same window with every return sign-flipped it scores ~0.96
  BTC, where buy-and-hold scores ~0.82 BTC.
- **Slow filter, wide band.** A 12-hour average with a ±1% hysteresis
  band only reacts to multi-hour regime changes, not to 15-minute noise,
  so the bot is not whipsawed by the negative short-term autocorrelation.
  No threshold was fitted to a single asset or a single day: the same
  rule, with the same numbers, is applied to all three assets, and it
  was checked on both the practice window and its sign-flipped mirror
  before being kept.

## Bookkeeping

The bot replays the engine's own rules (fills at the next candle's open,
0.3% fee, exact integer amounts) so it always knows its BTC balance, its
positions, and total holdings E:

- A buy is sent only when its spend fits in the BTC balance minus the
  spend of buys still waiting to fill, so it is never rejected for
  insufficient BTC.
- A sell is sent only when a position is held.
- An order decided on an asset's line is treated as filled when that
  asset's next line closes exactly 15 minutes later; otherwise it was
  rejected (no candle) and nothing changes.

## Determinism

All prices and money are exact integers (`BigInt`, pBTC and 10^-12 units).
There is no floating point, no randomness, no clock, and no I/O besides the
two streams, so two runs on the same candles answer every line identically.
