# BTC scalp race — "Ladder & Scalp"

Entry for `btc-race-4h-20261201-1000` (BTC scalp race on 1-minute bars, $100,
top 50; entries close 2 Dec 2026 17:00 WIB, live race 17:15–21:15 WIB).

## Strategy

One account, two independent sleeves sharing a single CBBTC position, both
sized $120 (every partial sell stays above the $100 minimum notional even
after a 250 bps stop):

- **Ladder sleeve — the money.** Buys a slice each time the close sits 25 bps
  below its trailing 60-bar high, then another slice each further 15 bps
  down, up to 8 slices. Each slice sells at +50 bps over its own cost or
  -250 bps stop. In a choppy stretch one dip event cycles several slices;
  in a grind-up stretch the ladder mostly waits.
- **Scalp sleeve — the metronome.** A $120 Bollinger mean-reversion trade:
  buy 0.8 sd below the 10-bar mean, sell at the mean (+60 bps target /
  -200 bps stop). It fires in every regime, including grind-up blocks where
  the ladder starves, which is what keeps the bot above the 20-trade-per-
  240-bars minimum in every block. Two guards keep it from bleeding like
  the old scalp did: the mean-exit only fires at or above breakeven (a
  mean-exit at a loss in a falling market was the scalp's biggest leak),
  and a 40-bar max hold recycles a stuck scalp so its $120 is never dead
  capital for a whole block.

## Why this, and not the previous bots

The dev window (30 Nov 10:01 UTC → 1 Dec 10:00 UTC, 1,440 bars) trends up
+290 bps, flat first half, rising second half. On it:

- Every frequent baseline loses (ema-cross -$74, rsi-bollinger -$14).
- The previous "Scalp & Dip" bot fails the dev gate (-$19.51): the 15-minute
  mean reversion it was built on is gone here (lag-15 return autocorrelation
  +0.04, was -0.12 on its own window).
- The previous "Dip Hunter" passes the dev gate (+$9.89) but makes only
  2 trades — it would rank below every 20+-trade bot on the live race.

## Local grade (exact BigInt harness driver)

Dev window (1,440 bars, 2 runs, deterministic):

- **Net PnL: +$13.32** (gate: > $0) ✓
- **Trades: 196** ✓
- **Max drawdown: 1.51%** (limit 25%) ✓
- **Deterministic: two runs, byte-identical action logs** ✓

Per 240-bar block, fresh start (race-window robustness): trades 30, 37, 21,
30, 28, 28 — every block clears the 20-trade guardrail. PnL per block:
-1.15, -1.02, +3.15, -0.09, +1.01, +1.79 (mean +$0.62).

## Files

- `main.ts` — the bot (fresh code, erasable TypeScript, stdlib + vendored SDK only).
- `vendor/makefun-bars.ts` — the kit's own SDK shim, byte-for-byte.

## Notes

- No clock, no environment, no randomness: every order is a pure function of
  the bars seen and the fills received.
- Every order (buy or sell) gets a fresh client id from one counter: the
  harness rejects any reused client id, so a sell must never reuse the id of
  the buy that opened its slice. The first version of this bot reused slice
  ids for sells and every sell came back `duplicate_client_id` — the bot
  just held. Sells map back to their slice via `sellTarget`.
- `max_slippage_bps: 100` on every order (fills run ~2-4 bps + impact, so
  this only stops a violent 1-minute gap).
