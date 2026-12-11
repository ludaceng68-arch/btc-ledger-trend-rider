# STRATEGY.md — BTC Ledger bot

## What it does

A relative-strength trend rider on the three BTC-quoted assets (ETH, SOL, RAY).
It starts with 1 BTC of paper money and rotates into the strongest of the
three assets (best 24h log return) with 40% of total holdings per entry,
only when that asset's uptrend is confirmed, rides it with a wide 6%
trailing stop, and gets out on a confirmed trend break. It trades rarely,
so the 0.3% fee per trade stays small and the score's drawdown term stays
shallow. (v2: the first version was too conservative — 25% entries, 75%
max invested, +1.5% 24h gate — and left the practice rally under-owned.)

## Signals (per asset, float64 — signals only, never money)

- **EMA8 / EMA32** on closes (2h / 8h).
- **24h log return**: log close now minus log close 96 steps ago. The trend
  must be real over a day, not a 2–4h bounce inside a downtrend.
- **Z-score**: current log price vs the mean/std of the last 48 log closes
  (12h). Used only to avoid chasing an overextended move.
- **Position state**: entry (fill) price, highest close since entry, entry
  step, and a cooldown after each sell.

## Entry — buy 40% of total holdings when ALL hold

1. At least 32 closes of history on the asset.
2. It is the strongest asset (best 24h log return of ETH/SOL/RAY) and
   its 24h return > +0.5% (momentum positive).
3. EMA8 > EMA32 by ≥ 0.2%, EMA8 rising, close above EMA8, and EMA8 above
   EMA32 for at least 4 consecutive closes.
4. Z-score < 1.5 (not overextended).
5. Not in the 2h cooldown after a sell of this asset.
6. Equity no more than 2% below its peak (no adding risk into a drawdown).
7. Less than 95% of holdings already invested.
8. Cash covers the spend (size is trimmed to what the BTC balance allows,
   never below the 20% minimum).

No dip-buying: buying oversold dips lost money in 2 of 3 test windows, so
it is disabled (`Z_BUY_DIP = -99`).

## Exit — sell 100% (closes the whole position) when ANY fires

- **Stop-loss**: close 8% below the fill price.
- **Trailing stop**: sell if the close falls 6% below its highest close
  since entry (active from the fill; the peak starts at the fill price).
- **Trend break**: EMA8 < EMA32 *and* price below EMA32, only after
  holding at least 24 steps (6h) — a pullback in the first hours of a
  position does not shake it out.
- **Portfolio breaker**: equity 4% below its peak — sell whatever this
  line's asset holds.

A sell is followed by an 8-step (2h) cooldown on that asset.

## Eligibility safeguard

A prize needs at least one filled trade. If no buy has filled by step 200
(~50h into the 288-step window), the bot takes one minimum 20% trade on
the first asset that is not falling hard (z > −1.5, 24h return > −3%);
from step 240 it takes it on the first asset not in freefall. The
position is small, exits under the normal rules, and costs a few tenths
of a percent of equity at worst. This fired once in the Dec 7–10
downtrend backtest (2 trades total, score 0.995).

## Bookkeeping

The bot mirrors the replay exactly in BigInt (same floors as the rules):
BTC balance, each position's quantity, pending orders, latest closes, and
total holdings. A buy's spend is `floor(E × pct / 100)`; a fill happens at
the next candle's open with the 0.3% fee, so the bot knows its fill price
(the next line's open) and its stop/trailing levels from it. An order whose
asset has no candle at the next step never fills — the bot detects the
time gap (`t > pending.t + 15 min`) and drops the pending order without
changing holdings. Deterministic: no randomness, no clock, no network —
two runs give the same decision on every line.

## What it does NOT do

- No high-frequency trading: at most one decision per line, and entries
  need a full day of trend behind them.
- No leverage, no shorting, no BTC trading (BTC is the quote, always 1).
- No volume signal: the recordings carry no volume (`volume` is always
  `"0"`).
- No lookahead: each decision uses only candles up to the line it answers.

## Backtest summary

| Window (288 steps, 15 min) | Regime | Final BTC | Worst DD | Score | Trades |
|---|---|---|---|---|---|
| Kit practice, Dec 1–4 2026 | Alt rally (+7–10% vs BTC) | — | — | **1.0249** | — |
| Binance, Dec 4–7 2026 | Choppy, flat ETH/SOL | — | — | **1.0135** | — |
| Binance, Dec 7–10 2026 | Alts down −3–10% vs BTC | — | — | **0.9950** | — |

v1 scores on the same windows were 1.0178 / 0.9832 / 0.9950; v2 is ahead
or level on all three (mean 1.0111 vs 0.9987).

Score = final BTC × (1 − worst drawdown). Baselines on the practice
window: hold 1.0000 (0 trades — ineligible for prizes), momentum 0.6209
(440 trades). Mean score across the three windows: 1.0111; worst 0.9950.
The final window (Dec 11–14) is a new, unseen regime; these numbers are
evidence of robustness, not a promise.

## Parameters

All round numbers, chosen for robustness across the three windows rather
than fitted to any one: EMA 8/32, strongest-by-24h-return only, 24h return
> 0.5%, z < 1.5, buy 40%, max invested 95%, stop 8%, trail 6% from entry,
min hold 24 steps, cooldown 8 steps, buy-pause at 2% drawdown, breaker
at 4%.
