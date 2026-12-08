// BTC Ledger bot: per-asset slow-trend filter with hysteresis.
//
// Strategy (see STRATEGY.md): for each of ETH, SOL, RAY, stay out of the asset
// until its close trades at least 1% above its 48-candle simple moving average,
// then buy 33% of total holdings; stay in until its close falls at least 1%
// below that average, then sell everything. No position is ever re-entered
// while the close is inside the band, so the bot trades only a handful of
// times per window and pays almost no fees.
//
// Determinism: all prices and money are exact integers (BigInt, pBTC and
// 10^-12 units). No floats, no randomness, no clock, no I/O besides the two
// streams, so two runs on the same candles answer every line identically.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line in, one JSON
// decision line out, in lockstep, until stdin ends. Prices are decimal integer
// strings in pBTC per whole unit; volume is always "0".
//
// Ledger: the bot replays the engine's own rules so it always knows its BTC
// balance, its positions, and total holdings E exactly enough to size orders:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle (the next step, t + 15 minutes). When the asset's next line
//     closes at exactly t + 15 minutes the order filled; when the next line is
//     later the order was rejected (no candle) and nothing changed.
//   - Buy N: spend = floor(E * N / 100); qty = floor(floor(spend * 9970 /
//     10000) * 10^12 / next open); BTC falls by the spend at the fill.
//   - Sell N: amount = floor(floor(E * N / 100) * 10^12 / latest close), or
//     the whole position when that is as much or more; proceeds =
//     floor(value(qty, next open) * 9970 / 10000); BTC rises by the proceeds.
//   - A buy is only sent when its spend fits in the BTC balance minus the
//     spend of buys still waiting to fill, so a sent buy is never rejected
//     for insufficient BTC. A sell is only sent when a position is held.
//   - E = BTC balance + every position valued at its latest close.
//     Positions are valued at the latest close seen for that asset, so a fill
//     that lands on another asset's line in the same step is applied when that
//     asset's own line arrives; E then differs from the engine's by at most
//     the fee and the one-candle move on that fill, which only ever sizes an
//     order a fraction of a percent off and can never cause a rejection.

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000_000_000n; // 10^12: pBTC per BTC, and 10^-12 units per unit
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;
const SMA_N = 48; // 48 fifteen-minute candles = 12 hours
const BAND_NUM = 101n; // enter above SMA * 101/100, exit below SMA * 99/100
const BAND_DEN = 100n;
const BUY_PCT = 33; // percent of total holdings per asset: 3 x 33% = 99% max
const HOLD = { action: 'hold' } as const;

interface AssetView {
  closes: bigint[]; // closes seen, oldest first (this asset's own candles only)
  sum48: bigint; // sum of the last SMA_N closes (0 while fewer than SMA_N seen)
  inTrend: boolean; // true once entered, until the exit band is crossed
  pos: bigint; // quantity held, in 10^-12 units
  latestClose: bigint; // latest close seen, 0 until the first line
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
}

const views = new Map<string, AssetView>();
let btc = START_PBTC;

function viewFor(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { closes: [], sum48: 0n, inTrend: false, pos: 0n, latestClose: 0n, pending: null };
    views.set(asset, v);
  }
  return v;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = btc;
  for (const v of views.values()) {
    if (v.pos > 0n && v.latestClose > 0n) e += (v.pos * v.latestClose) / SCALE;
  }
  return e;
}

/** Spend of buys still waiting to fill (their BTC is still in the balance). */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const v of views.values()) {
    if (v.pending !== null && v.pending.side === 'buy') s += v.pending.amount;
  }
  return s;
}

/**
 * Apply this asset's pending order if it filled at this candle's open: the
 * fill happens only when this line closes exactly one step after the line the
 * order was decided on. A buy whose quantity floors to 0 takes no BTC.
 */
function applyPending(v: AssetView, t: number, open: bigint): void {
  const p = v.pending;
  v.pending = null;
  if (p === null || t !== p.t + STEP_MS) return; // rejected (no candle) or never filled
  if (p.side === 'buy') {
    if (p.amount > btc) return; // rejected (insufficient BTC); never sent, guard only
    const qty = ((p.amount * FEE_NUM) / FEE_DEN) * SCALE / open;
    if (qty <= 0n) return; // rejected (zero quantity); takes no BTC
    v.pos += qty;
    btc -= p.amount;
  } else {
    const qty = p.amount <= v.pos ? p.amount : v.pos;
    if (qty <= 0n) return; // rejected (no position); nothing sold
    const proceeds = ((qty * open) / SCALE) * FEE_NUM / FEE_DEN;
    v.pos -= qty;
    btc += proceeds;
  }
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const o = BigInt(open);
  const k = BigInt(close);
  if (o <= 0n || k <= 0n) return HOLD;
  const v = viewFor(asset as string);
  applyPending(v, t as number, o);
  v.latestClose = k;
  // Maintain the 48-candle window: drop the oldest close when the window is full.
  v.closes.push(k);
  if (v.closes.length > SMA_N) v.closes.shift();
  if (v.closes.length === SMA_N) {
    // Recompute the window sum from the window itself: 48 additions per line
    // is trivial, and it can never drift the way an incremental sum could.
    let s = 0n;
    for (const x of v.closes) s += x;
    v.sum48 = s;
  } else {
    return HOLD; // no signal until 48 closes of history exist (12 hours in)
  }
  // A buy that was rejected (no candle at the next step, insufficient BTC,
  // zero quantity) leaves the bot in-trend with no position: re-arm, so the
  // asset can be entered again instead of being stuck out for the window.
  if (v.inTrend && v.pos === 0n) v.inTrend = false;
  // Enter above SMA * 101/100, exit below SMA * 99/100:
  //   c > sum/48 * 101/100  <=>  c * 4800 > sum * 101
  //   c < sum/48 *  99/100  <=>  c * 4800 < sum * 99
  const lhs = k * BigInt(SMA_N * 100);
  if (!v.inTrend && lhs > v.sum48 * BAND_NUM) {
    v.inTrend = true;
    if (v.pos === 0n) {
      const e = totalHoldings();
      const spend = (e * BigInt(BUY_PCT)) / 100n;
      if (spend > 0n && spend <= btc - pendingBuySpend()) {
        v.pending = { side: 'buy', amount: spend, t: t as number };
        return { action: 'buy', pct: BUY_PCT };
      }
    }
    return HOLD;
  }
  if (v.inTrend && lhs < v.sum48 * (2n * BAND_DEN - BAND_NUM)) {
    v.inTrend = false;
    if (v.pos > 0n) {
      // Sell 100%: amount = floor(E * 10^12 / latest close), capped at the
      // position (the engine sells the whole position when that is as much
      // or more), so the pending amount is the position itself.
      const e = totalHoldings();
      const amount = (e * SCALE) / k;
      const qty = amount >= v.pos ? v.pos : amount;
      if (qty > 0n) {
        v.pending = { side: 'sell', amount: qty, t: t as number };
        return { action: 'sell', pct: 100 };
      }
    }
    return HOLD;
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
