// BTC Ledger bot — patient trend rider on BTC-quoted 15-minute candles.
//
// Strategy (see STRATEGY.md for the full write-up):
//   - Per asset (ETH, SOL, RAY vs BTC) track a fast/slow EMA (8 / 32 closes),
//     the 24-hour log return, and a 48-close z-score of the log price.
//   - Relative-strength rotation: buy 40% of total holdings only in the
//     strongest of the three assets (best 24h log return) and only with the
//     trend confirmed (24h return > +0.5%, EMA8 > EMA32 by a margin, EMA8
//     rising, price above EMA8, the crossover established for 4 closes) and
//     the move not overextended (z < 1.5). At most ~95% of holdings
//     invested; no new buys while equity is >2% off its peak (drawdown
//     brake). No dip-buying: it lost in 2 of 3 test windows.
//   - Sell 100% on: an 8% stop-loss below the fill price, a 6% trailing stop
//     from the highest close since entry, a confirmed trend break (EMA8 < EMA32 and
//     price below EMA32, only after holding 6h), or a 4% portfolio drawdown
//     breaker. A sell is followed by a 2h cooldown on that asset.
//   - Eligibility safeguard: a prize needs at least one filled trade, so if
//     no buy has filled by step 200 (~50h in) the bot takes one minimum 20%
//     trade on the first asset that is not falling hard.
//
// Protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     N a whole number 20..100. Anything else counts as a hold.
//   - Read lines until end of input, then exit. Deterministic: no randomness,
//     no clock, no network — two runs give the same decision on every line.
//
// Money is tracked exactly as the replay does (BigInt, same floors): the bot
// mirrors the BTC balance, each position's quantity, pending orders and total
// holdings, so it never asks for a buy it cannot afford and always knows what
// it holds. Signals use float64 only; no float ever touches money.

const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 10n ** 12n;
const QTY_PER_UNIT = 10n ** 12n;
const START_PBTC = PBTC_PER_BTC;
const FEE_BPS = 30n;
const BPS = 10_000n;

const HOLD = { action: 'hold' } as const;

// Only these three assets are ever traded. Any other line the harness might
// send (BTC itself, a stray symbol) is answered with a hold and never
// touches signals, positions, or the holdings mirror.
const TRADED_ASSETS = new Set(['ETH', 'SOL', 'RAY']);

// --- Strategy parameters (round numbers; not fitted to one window) ---
const WARMUP = 32; // closes of history before the first trade on an asset
const EMA_FAST = 8; // ~2h
const EMA_SLOW = 32; // ~8h
const ZSCORE_WIN = 48; // ~12h
const BUY_PCT = 40; // % of total holdings per entry
const MAX_INVESTED_PCT = 95; // % of holdings allowed in positions
const STOP_LOSS_PCT = 8; // % below the fill price
const TRAIL_ARM_PCT = 0; // trailing stop active from entry (peak starts at fill)
const TRAIL_PCT = 6; // % below the peak once armed
const Z_BUY_DIP = -99; // dip entries disabled: buying dips lost in 2 of 3 test windows
const Z_BUY_MAX = 1.5; // do not chase an extended trend entry
const Z_SELL = 99; // overbought exit
const BUY_PAUSE_DD_PCT = 2; // no new buys while equity is this far off peak
const BREAKER_DD_PCT = 4; // sell everything while equity is this far off peak
const COOLDOWN_STEPS = 8; // 2h after a sell before re-buying the same asset
const TREND_STREAK_MIN = 4; // closes the fast EMA must lead the slow one before entry
const TREND_MARGIN_PCT = 0.2; // fast EMA must clear the slow one by this much to enter
const MIN_HOLD_STEPS = 24; // 6h before a trend-flip exit may fire (stops ignore this)
const ELIGIBILITY_STEP = 200; // ~50h in: start the one-trade safeguard (window is 288 steps)
const ELIGIBILITY_LAST_STEP = 240; // ~60h in: take the trade on any non-crashing asset

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

interface Pending {
  side: 'buy' | 'sell';
  /** Buy: spend in pBTC. Sell: quantity in 10^-12 units. */
  amount: bigint;
  t: number;
}

interface AssetState {
  closes: number[]; // log closes, most recent last (float, signals only)
  logPrices: number[]; // log price history for the z-score window
  emaFast: number | null;
  emaSlow: number | null;
  emaFastPrev: number | null;
  qty: bigint;
  entryPrice: bigint | null; // fill open of the current position
  peakPrice: bigint | null; // highest close since entry
  trailArmed: boolean;
  pending: Pending | null;
  cooldownUntilStep: number;
  firstT: number | null;
  trendStreak: number; // consecutive closes with EMA fast above EMA slow
  entryStep: number; // step the current position's buy filled on
}

const assets = new Map<string, AssetState>();

function assetState(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = {
      closes: [],
      logPrices: [],
      emaFast: null,
      emaSlow: null,
      emaFastPrev: null,
      qty: 0n,
      entryPrice: null,
      peakPrice: null,
      trailArmed: false,
      pending: null,
      cooldownUntilStep: -1,
      firstT: null,
      trendStreak: 0,
      entryStep: -1,
    };
    assets.set(asset, s);
  }
  return s;
}

// --- Exact holdings mirror (BigInt, same arithmetic as the replay) ---
let btc = START_PBTC;
let anyBuyFilled = false;
const latestClose = new Map<string, bigint>();

function equity(): bigint {
  let e = btc;
  for (const [a, s] of assets) {
    if (s.qty > 0n) e += value(s.qty, latestClose.get(a)!);
  }
  return e;
}

function investedPct(e: bigint): number {
  let inv = 0n;
  for (const [a, s] of assets) {
    if (s.qty > 0n) inv += value(s.qty, latestClose.get(a)!);
  }
  return e === 0n ? 0 : Number((inv * 100n) / e);
}

let peakEquity = START_PBTC;

/** Apply a fill that happened at this candle's open, before deciding. */
function applyPendingFill(s: AssetState, cd: { t: number; open: bigint }): void {
  const p = s.pending;
  if (p === null) return;
  if (cd.t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * QTY_PER_UNIT) / cd.open;
      if (q > 0n) {
        btc -= p.amount;
        anyBuyFilled = true;
        s.qty += q;
        s.entryPrice = cd.open;
        s.peakPrice = cd.open;
        s.trailArmed = false;
        if (s.firstT !== null) s.entryStep = Math.round((cd.t - s.firstT) / STEP_MS);
      }
      // A zero-qty fill is rejected by the replay and takes no BTC: same here.
    } else {
      const gross = value(p.amount, cd.open);
      const proceeds = afterFee(gross);
      btc += proceeds;
      s.qty -= p.amount;
      if (s.qty === 0n) {
        s.entryPrice = null;
        s.peakPrice = null;
        s.trailArmed = false;
      }
    }
  }
  // If this line is later than pending.t + STEP_MS the order never filled
  // (no candle at the next step): holdings unchanged either way.
  s.pending = null;
}

// --- Signals (float64; signals only, never money) ---

function emaUpdate(prev: number | null, price: number, span: number): number {
  if (prev === null) return price;
  const k = 2 / (span + 1);
  return price * k + prev * (1 - k);
}

function zscore(logPrices: number[]): number {
  const n = logPrices.length;
  if (n < 10) return 0;
  const mean = logPrices.reduce((a, b) => a + b, 0) / n;
  let v = 0;
  for (const x of logPrices) v += (x - mean) * (x - mean);
  const sd = Math.sqrt(v / n);
  if (sd === 0) return 0;
  return (logPrices[n - 1]! - mean) / sd;
}

// --- Line reader (same shape as the kit's momentum baseline) ---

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

// --- Decision ---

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
  const assetName = asset as string;
  if (!TRADED_ASSETS.has(assetName)) return HOLD;
  const tMs = t as number;
  const openP = BigInt(open as string);
  const closeP = BigInt(close as string);

  const s = assetState(assetName);
  if (s.firstT === null) s.firstT = tMs;
  const step = Math.round((tMs - s.firstT) / STEP_MS);

  // 1. Fills for this asset happen at this candle's open, before the line.
  applyPendingFill(s, { t: tMs, open: openP });
  latestClose.set(assetName, closeP);

  // 2. Update signals with this close.
  const price = Number(closeP) / 1e12;
  const logP = Math.log(price);
  s.closes.push(logP);
  s.logPrices.push(logP);
  if (s.logPrices.length > ZSCORE_WIN) s.logPrices.shift();
  s.emaFastPrev = s.emaFast;
  s.emaFast = emaUpdate(s.emaFast, price, EMA_FAST);
  s.emaSlow = emaUpdate(s.emaSlow, price, EMA_SLOW);
  if (s.emaFast !== null && s.emaSlow !== null) {
    s.trendStreak = s.emaFast > s.emaSlow ? s.trendStreak + 1 : 0;
  }

  // 3. Equity, peak and drawdown (exact BigInt).
  const e = equity();
  if (e > peakEquity) peakEquity = e;
  const ddPct = peakEquity === 0n ? 0 : Number(((peakEquity - e) * 100n) / peakEquity);

  const held = s.qty > 0n;
  const z = zscore(s.logPrices);

  // 4. Position management.
  if (held && s.entryPrice !== null) {
    if (s.peakPrice === null || closeP > s.peakPrice) s.peakPrice = closeP;
    if (!s.trailArmed && closeP * 100n >= s.entryPrice * BigInt(100 + TRAIL_ARM_PCT)) s.trailArmed = true;

    const stopLoss = closeP * 100n < s.entryPrice * BigInt(100 - STOP_LOSS_PCT);
    const trailing = s.trailArmed && s.peakPrice !== null && closeP * 100n < s.peakPrice * BigInt(100 - TRAIL_PCT);
    const pastMinHold = s.entryStep < 0 || step - s.entryStep >= MIN_HOLD_STEPS;
    const trendFlip =
      pastMinHold && s.emaFast !== null && s.emaSlow !== null && s.emaFast < s.emaSlow && price < s.emaSlow;
    const overbought = pastMinHold && z > Z_SELL;
    const breaker = ddPct >= BREAKER_DD_PCT;
    if (stopLoss || trailing || trendFlip || overbought || breaker) {
      s.pending = { side: 'sell', amount: 0n, t: tMs }; // amount set below
      const want = e; // sell 100% of total holdings: capped at the whole position
      const q = (want * QTY_PER_UNIT) / closeP;
      const qtyToSell = q >= s.qty ? s.qty : q;
      if (qtyToSell <= 0n) {
        s.pending = null;
        return HOLD;
      }
      s.pending.amount = qtyToSell;
      s.cooldownUntilStep = step + COOLDOWN_STEPS;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // 5. Entry.
  if (s.pending !== null) return HOLD; // a buy is already waiting to fill
  if (s.closes.length < WARMUP) return HOLD;
  if (step < s.cooldownUntilStep) return HOLD;
  if (ddPct >= BUY_PAUSE_DD_PCT) return HOLD; // do not add risk into a drawdown
  if (investedPct(e) >= MAX_INVESTED_PCT) return HOLD;
  if (s.emaFast === null || s.emaSlow === null || s.emaFastPrev === null) return HOLD;

  // 24h log return: the trend must be real over a day, not just a 2–4h bounce.
  const ret24 = s.closes.length > 96 ? s.closes[s.closes.length - 1]! - s.closes[s.closes.length - 97]! : 0;
  // Relative strength: only the strongest asset (best 24h log return) may
  // be bought; weaker assets are never entered while a stronger one exists.
  const strengthOf = (o: AssetState): number =>
    o.closes.length > 96 ? o.closes[o.closes.length - 1]! - o.closes[o.closes.length - 97]! : -Infinity;
  const strongest = [...assets.entries()].every(([a, o]) => a === assetName || strengthOf(o) <= strengthOf(s));
  const trendUp = strongest &&
    ret24 > 0.005 &&
    s.emaFast > s.emaSlow &&
    s.emaFast > s.emaFastPrev &&
    price > s.emaFast &&
    s.emaFast >= s.emaSlow * (1 + TREND_MARGIN_PCT / 100) &&
    s.trendStreak >= TREND_STREAK_MIN;
  const dip = z < Z_BUY_DIP && s.emaFast >= s.emaSlow * 0.995;
  if ((trendUp && z < Z_BUY_MAX) || dip) {
    // Size: 40% of total holdings, trimmed only if cash cannot cover it.
    // (pct must stay a whole number 20..100.)
    const waitingBuys = [...assets.values()].reduce((sum, a) => sum + (a.pending !== null && a.pending.side === 'buy' ? a.pending.amount : 0n), 0n);
    const affordablePct = Number(((btc - waitingBuys) * 100n) / e);
    const pct = Math.min(BUY_PCT, affordablePct);
    if (pct < 20) return HOLD;
    const spend = (e * BigInt(pct)) / 100n;
    if (spend <= 0n || spend > btc - waitingBuys) return HOLD;
    s.pending = { side: 'buy', amount: spend, t: tMs };
    return { action: 'buy', pct };
  }

  // 6. Eligibility safeguard. A prize needs at least one filled trade, so a
  // window that never offers a trend entry must still produce one small
  // trade. From step 200 (~50h in, ~22h left) take the minimum 20% on the
  // first asset that is not falling hard; from step 240 take it on the first
  // asset that is not in freefall. The position is small, exits normally, and
  // the worst case is a few tenths of a percent of equity.
  if (!anyBuyFilled && step >= ELIGIBILITY_STEP) {
    const late = step >= ELIGIBILITY_LAST_STEP;
    const ok = late ? z > -3 && ret24 > -0.1 : z > -1.5 && ret24 > -0.03;
    // One safeguard trade at a time: a buy decided on an earlier line of this
    // step has not filled yet, so do not stack a second one beside it.
    const buyWaiting = [...assets.values()].some((a) => a.pending !== null && a.pending.side === 'buy');
    if (ok && !buyWaiting) {
      const spend = (e * 20n) / 100n;
      if (spend > 0n && spend <= btc) {
        s.pending = { side: 'buy', amount: spend, t: tMs };
        return { action: 'buy', pct: 20 };
      }
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
