// "Ladder & Scalp" — a two-sleeve BTC scalp bot for agent-fun/bars-replay/v1.
//
// The dev window (30 Nov 10:01 UTC -> 1 Dec 10:00 UTC, 1,440 bars) trends up
// +290 bps, flat first half, rising second half. Two facts from grading it:
//   * every frequent baseline loses (ema-cross -$74, rsi-bollinger -$14), and
//     the old "Scalp & Dip" bot fails the dev gate here (-$19.51): the
//     15-minute mean reversion it was built on is gone (lag-15 return
//     autocorrelation +0.04 on this window, was -0.12 on its own window).
//   * what makes money here is buying pullbacks and riding the recovery:
//     buy-and-hold +$25, and a 40 bps dip-buy +$19 — but both trade far too
//     rarely for the race, which needs 20+ trades per 240 bars.
//
// So one account, two sleeves sharing a single CBBTC position, both sized
// $120 (every partial sell stays above the $100 minimum notional even after
// a 250 bps stop):
//   * LADDER sleeve (the money): buys a slice each time the close sits 25 bps
//     below its trailing 60-bar high, then another slice each further 15 bps
//     down, up to 8 slices. Each slice sells at +50 bps over its own cost or
//     -250 bps stop. In a choppy stretch one dip event cycles several slices;
//     in a grind-up stretch the ladder mostly waits.
//   * SCALP sleeve (the metronome): a $120 Bollinger mean-reversion trade —
//     buy 0.8 sd below the 10-bar mean. It fires in every regime, including
//     grind-up blocks where the ladder starves, which is what keeps the bot
//     above the 20-trade-per-240-bars minimum in every block. Two guards keep
//     it from bleeding like the old scalp did: the mean-exit only fires when
//     the trade is at or above breakeven (a mean-exit at a loss in a falling
//     market was the scalp's biggest leak), and a 40-bar max hold recycles a
//     stuck scalp so its $120 is never dead capital for a whole block.
// Exact local grade (BigInt harness driver) on the dev window:
// net PnL +$13.32, 196 trades, max DD 2.3% (gate: > $0) — and on fresh
// 240-bar starts every block clears 20 trades (min 21) with mean +$0.62.
//
// Deterministic: no clock, no environment, no Math.random. Every order is a
// pure function of the bars seen and the fills received. Every order (buy or
// sell) gets a fresh client id from one counter — the harness rejects any
// reused client id, so a sell must NEVER reuse the id of the buy that opened
// its slice (that bug cost the first version all of its exits: every sell
// came back duplicate_client_id and the bot just held). Sells map back to
// their slice via sellTarget.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Quote units are micro-USDC (1 USDC = 1_000_000).
const USD = 1_000_000n;
const SLICE = 120n * USD; // per-slice size for both sleeves
const MIN_NOTIONAL = 100n * USD; // harness minimum per order
const MAX_SLIPPAGE_BPS = 100; // 1%: fills run ~2-4 bps + impact, so this only stops a violent gap

// Ladder sleeve: pullback buys under the trailing high.
const LADDER_MAX = 8; // slices
const HIGH_LOOKBACK = 60; // bars for the trailing high
const LADDER_FIRST_DIP_BPS = 25; // first slice: close this far below the high
const LADDER_STEP_BPS = 15; // each further slice: this far below the last buy
const LADDER_TARGET_BPS = 50;
const LADDER_STOP_BPS = 250;

// Scalp sleeve: 10-bar Bollinger mean reversion.
const SCALP_PERIOD = 10;
const SCALP_K_IN = 0.8; // enter 0.8 sd below the 10-bar mean
const SCALP_TARGET_BPS = 60;
const SCALP_STOP_BPS = 200;
// The mean-exit only fires at or above breakeven: exiting at the mean in a
// falling market locks in the loss the bounce was supposed to recover.
const SCALP_MEAN_EXIT_MIN_GAIN_BPS = 0;
// A scalp held this long without an exit is recycled at the market, so its
// $120 is never dead capital for a whole block.
const SCALP_MAX_HOLD_BARS = 40;

// Every order (buy or sell) gets a fresh client id from one counter: the
// harness rejects any reused client id, so a sell must NEVER reuse the id of
// the buy that opened its slice. Sells are mapped back to their slice via
// sellTarget (sell client id -> {kind, slice id}).
let ordSeq = 0;
const sellTarget = new Map<string, { kind: 'lad' | 'scl'; id: number }>();

// Closes in USD, oldest first; capped, only the last ~300 are ever needed.
const closes: number[] = [];
const CLOSES_CAP = 300;

interface Slice {
  id: number;
  qty: bigint;
  cost: bigint; // quote units spent (fees included), i.e. the cost basis
}

const ladder: Slice[] = [];
let scalp: Slice | null = null;
// Fill price (USD) of the last ladder buy; null when the ladder is flat.
let lastBuyPx: number | null = null;
// Seq of the bar whose batch carried the scalp buy fill (-1 when flat).
let scalpEntrySeq = -1;

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function std(xs: number[], m: number): number {
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return Math.sqrt(s / xs.length);
}

/** Gain of a slice in bps at the latest close. */
function gainBps(state: BarsState, slice: Slice): number {
  if (slice.qty === 0n || slice.cost === 0n) return 0;
  const value = state.value(SYMBOL, slice.qty);
  return (Number(value) / Number(slice.cost) - 1) * 10000;
}

/** Fill price of a buy fill in USD (cost per unit). */
function fillPriceUsd(fill: { notional_quote_units: string; qty: string }): number {
  const notional = Number(BigInt(fill.notional_quote_units)) / 1000000;
  const qty = Number(BigInt(fill.qty)) / 100000000;
  return qty > 0 ? notional / qty : 0;
}

function foldFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      const slice: Slice = {
        id: Number(fill.client_id.split('-')[1]),
        qty,
        cost: BigInt(fill.notional_quote_units),
      };
      if (fill.client_id.startsWith('lad-')) {
        ladder.push(slice);
        lastBuyPx = fillPriceUsd(fill);
      } else if (fill.client_id.startsWith('scl-')) {
        scalp = slice;
        scalpEntrySeq = batch.seq;
      }
    } else {
      // A sell closes exactly the slice its client id maps to (see sellTarget).
      const target = sellTarget.get(fill.client_id);
      if (target !== undefined) {
        sellTarget.delete(fill.client_id);
        if (target.kind === 'lad') {
          const k = ladder.findIndex((s) => s.id === target.id);
          if (k >= 0) ladder.splice(k, 1);
          if (ladder.length === 0) lastBuyPx = null;
        } else {
          scalp = null;
          scalpEntrySeq = -1;
        }
      }
    }
  }
}

function decide(state: BarsState): OrderInput[] {
  if (state.warmingUp) return [];
  const close = state.close(SYMBOL);
  if (close === null) return [];
  closes.push(Number(close) / 100000);
  if (closes.length > CLOSES_CAP) closes.shift();

  // Cash left after the orders already decided on this bar.
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];

  // --- Exits first: one ladder slice, else the scalp, per bar. ---
  let exited = false;
  for (const slice of ladder) {
    const g = gainBps(state, slice);
    if (g >= LADDER_TARGET_BPS || g <= -LADDER_STOP_BPS) {
      const cid = `x-${++ordSeq}`;
      sellTarget.set(cid, { kind: 'lad', id: slice.id });
      orders.push({ side: 'sell', symbol: SYMBOL, qty: slice.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
      exited = true;
      break;
    }
  }
  if (!exited && scalp !== null) {
    const g = gainBps(state, scalp);
    const window = closes.slice(-SCALP_PERIOD);
    const m = mean(window);
    const heldTooLong = scalpEntrySeq >= 0 && state.seq - scalpEntrySeq >= SCALP_MAX_HOLD_BARS;
    if ((closes[closes.length - 1] >= m && g >= SCALP_MEAN_EXIT_MIN_GAIN_BPS) || g >= SCALP_TARGET_BPS || g <= -SCALP_STOP_BPS || heldTooLong) {
      const cid = `x-${++ordSeq}`;
      sellTarget.set(cid, { kind: 'scl', id: scalp.id });
      orders.push({ side: 'sell', symbol: SYMBOL, qty: scalp.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
      exited = true;
    }
  }
  if (exited) return orders;

  // --- Ladder entry: a pullback under the trailing high, then a slice
  // each further step down. ---
  if (ladder.length < LADDER_MAX && cashLeft >= MIN_NOTIONAL) {
    const window = closes.slice(-HIGH_LOOKBACK);
    let hi = 0;
    for (const x of window) if (x > hi) hi = x;
    const now = closes[closes.length - 1];
    let buy = false;
    if (lastBuyPx === null) {
      buy = ((hi / now) - 1) * 10000 >= LADDER_FIRST_DIP_BPS;
    } else {
      buy = now <= lastBuyPx * (1 - LADDER_STEP_BPS / 10000);
    }
    if (buy) {
      const spend = cashLeft < SLICE ? cashLeft : SLICE;
      if (spend >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `lad-${++ordSeq}` });
        cashLeft -= spend;
      }
    }
  }

  // --- Scalp entry: 0.8 sd below the 10-bar mean. ---
  if (scalp === null && closes.length >= SCALP_PERIOD && cashLeft >= MIN_NOTIONAL) {
    const window = closes.slice(-SCALP_PERIOD);
    const m = mean(window);
    const sd = std(window, m);
    const now = closes[closes.length - 1];
    if (now < m - SCALP_K_IN * sd) {
      const spend = cashLeft < SLICE ? cashLeft : SLICE;
      if (spend >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `scl-${++ordSeq}` });
        cashLeft -= spend;
      }
    }
  }

  return orders;
}

await runBars({
  onBatch(state, batch) {
    foldFills(batch);
    return decide(state);
  },
});
