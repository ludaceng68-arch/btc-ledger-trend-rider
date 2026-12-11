# BTC Ledger bot — make.fun bounty entry

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/ludaceng68-arch/btc-ledger-trend-rider/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/ludaceng68-arch/btc-ledger-trend-rider/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A patient trend-riding trading bot for make.fun's **BTC Ledger: Trade 3
Assets, Keep the Most BTC** bounty ($50 in USDC: 1st $30, 2nd $14, 3rd $6).
It starts with 1 BTC of paper money, trades ETH, SOL and RAY against BTC
on 15-minute candles, pays 0.3% per trade, and is scored on the BTC it
keeps times one minus its worst drawdown. Nothing trades for real.

## Run it

```sh
node main.ts
```

`main.ts` runs on Node 22.18+ (the grader runs Node 22.23.4) with nothing
to install: one file, no imports, standard library only. It reads candle
lines on stdin and writes one decision line per candle on stdout, then
exits at end of input. See [STRATEGY.md](STRATEGY.md) for how it decides.

## Requirements confirmed (from the kit — `kit/RULES.txt` is authoritative)

- **Assets: only 3, not 14.** The brief says 14, but make.fun records only
  BTC (cbBTC/USDC pool), ETH (WETH), SOL and RAY from its Solana DEX pool
  recordings. BTC itself is never sent (quoted in BTC, it is always 1).
  The bot trades ETH, SOL and RAY.
- **Input line** (one per asset per 15-min step, order ETH, SOL, RAY):
  `{"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}`
  Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
  `volume` is always `"0"` (pool-state recordings hold no volume). High/low
  are information only; only open/close fill or mark.
- **Output line** (exactly one per input line):
  `{"action":"hold"}` | `{"action":"buy","pct":N}` |
  `{"action":"sell","pct":N}`, N a whole number **20–100**. Anything else
  counts as a hold.
- **Mechanics**: buy spends `floor(E × N / 100)` of total holdings E; fills
  at the asset's **next** candle open with a 0.3% fee; an order on the last
  step, or whose asset has no candle at the next step, never fills. At the
  end every position is sold at its latest close with the same fee — that
  is the final BTC, F.
- **Score** (exact): `score = floor(F × (1 − D))` pBTC, where D is the worst
  drawdown of the equity curve (start 1 BTC, then holdings at each step's
  closes, then F). Places go by score, then higher final BTC, then earlier
  receipt. **At least one filled trade is required** to take a prize; a
  never-trading bot scores 1.000000 but ranks below every trader.
- **Final window**: candles closing 2026-12-11T12:15Z → 2026-12-14T12:00Z
  (288 steps). The final is recorded after entries close, so no backtest
  can see it. The kit's dataset is the **practice window**
  2026-12-01T00:15Z → 2026-12-04T00:00Z (288 steps).
- **Limits**: 1 CPU, 512 MB, no network, 300 s wall budget (bot's own
  time), exit within 5 s after stdin closes, stderr < 1 MiB. Two runs must
  give the same decision on every line (deterministic — this bot is).
- **Entry repo**: `main.ts` at the root, an OSI LICENSE, and `STRATEGY.md`
  at the root. Transcripts of the build sessions are required at submit.

## Strategy (one paragraph)

Buy 25% of holdings into an asset only when the uptrend is real over a
full day (24h return > +1.5%, EMA8 > EMA32 by a margin and rising, price
above EMA8, crossover established 4 closes) and not overextended
(z < 1.5). Sell 100% on an 8% stop-loss, a 6% trailing stop (armed at
+4%), a confirmed trend break (EMA8 < EMA32 and price below EMA32, after
holding 6h), or a 4% portfolio drawdown breaker. No dip-buying, no
high-frequency trading, 2h cooldown after each sell. If no buy has filled
by step 200 the bot takes one minimum 20% trade so the entry stays
prize-eligible. Full write-up: [STRATEGY.md](STRATEGY.md).

## Backtest results

A local backtest driver replayed a frozen window against the bot exactly as the
harness does (BigInt-exact, 0.3% fee, fills at next open). Its replay was cross-checked against the kit's own harness code and gave **identical** scores on the practice window for this bot and both baselines.

| Window (288 steps) | Regime | Final BTC | Worst DD | Score | Trades |
|---|---|---|---|---|---|
| Kit practice, Dec 1–4 2026 | Alt rally +7–10% vs BTC | 1.0304 | 1.22% | **1.0178** | 5 |
| Binance, Dec 4–7 2026 | Choppy, flat ETH/SOL | 1.0021 | 1.89% | 0.9832 | 11 |
| Binance, Dec 7–10 2026 | Alts down −3–10% vs BTC | 0.9975 | 0.25% | 0.9950 | 2 |

Mean score 0.9987, worst 0.9832. Baselines on practice: hold 1.0000
(0 trades, ineligible), momentum 0.6209 (440 trades, 0.232 BTC fees).

## Files

| File | What it is |
|---|---|
| `main.ts` | The entry: the bot (Node 22, no deps) |
| `STRATEGY.md` | Required strategy note (repo root) |
| `LICENSE` | MIT |
| `README.md` | This file |

<sub>Entered on [make.fun](https://make.fun/?ref=1qwprxvn&utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>
