// cbbtc-race-4h-20261201 — a long-only cbBTC scalp bot for the make.fun BTC
// scalp race (agent-fun/bars-replay/v1, one-minute bars, $1,000 USDC start).
//
// Why this shape: a full-size round trip on this pool costs about 40 bps in
// fees, slippage and price impact (the bars' open depth is near $720k, so a
// $1,000 buy moves its own price ~14 bps a side), while a one-minute bar
// moves ~5 bps on average. Short trades only pay when they are small, and the
// money is in riding the trend. So the bot invests in two sleeves inside its
// single position:
//   - a core sleeve that buys half its cash at the first bar and the rest on
//     the first real dip below the window's open (or very late as a fallback),
//     then holds to the end of the window;
//   - a paced clip sleeve that trades $120 clips in the 10:15-14:15 UTC block
//     (the race window), entering on a small dip or a short momentum burst
//     that has just paused, and exiting at +30 / -20 bps or after 30 bars,
//     so the entry clears the 20-trade bar with margin. A clip is sized so its value at the stop is
//     still above the $100 minimum sell notional.
// Every decision is a pure function of the bars seen so far: no wall clock,
// no network, no environment reads, no randomness, so two runs agree exactly.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
const USD = 1_000_000n; // one USDC in quote units (micro-USDC)
const MIN_NOTIONAL = 100n * USD; // smallest buy the replay accepts

// Core sleeve: half the cash at the first bar, the rest on a dip.
const E1_NUM = 1n;
const E1_DEN = 2n;
const E2_DIP_BPS = 100n; // second half on a dip this far below the window open
const E2_FALLBACK_SEQ = 600; // ... or this late, whichever comes first
const E2_CLIP_RESERVE = 380n * USD; // cash kept back for clips until E2 fires

// Paced clip sleeve, 10:15-14:15 UTC block only.
const CLIP_SIZE = 120n * USD;
const CLIP_MIN = 110n * USD; // smallest clip worth buying
const CLIP_MIN_SELL_VALUE = 102n * USD; // never sell a clip worth less than this
const CLIP_DIP_BPS = 8n; // enter on a dip this far below the 10-bar high
const CLIP_MOM_BPS = 8n; // ... or a 3-bar rise this big while above the EMA8
const CLIP_TAKE_BPS = 30n;
const CLIP_STOP_BPS = 20n;
const CLIP_MAX_HOLD = 30; // bars
const BLOCK_START_MIN = 10 * 60 + 15; // 10:15 UTC
const BLOCK_END_MIN = 14 * 60 + 15; // 14:15 UTC
const MAX_SLIPPAGE_BPS = 100;

type Tag = 'core' | 'clip';
interface Lot { qty: bigint; cost: bigint; tag: Tag }

const minBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (a < b ? a : b));
const maxBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (a > b ? a : b));

// --- module state (declared before runBars: the callbacks close over it) ----

let closes: bigint[] = [];
let ema8: number | null = null;
let ref: bigint | null = null; // first scored bar's close (the window's open)
let e1done = false;
let e2done = false;
let clipEntrySeq = -1;
let lots: Lot[] = [];
let idCounter = 0;
const pending = new Map<string, { side: 'buy' | 'sell'; tag: Tag }>();

function buyOrder(notional: bigint, tag: Tag): OrderInput {
  const client_id = `${tag}-${++idCounter}`;
  pending.set(client_id, { side: 'buy', tag });
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id,
  };
}

function sellOrder(qty: bigint, tag: Tag): OrderInput {
  const client_id = `${tag}-${++idCounter}`;
  pending.set(client_id, { side: 'sell', tag });
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id,
  };
}

await runBars({
  onHello(state) {
    // No per-hello setup needed: scales come from state.symbols at use time.
    void state;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // --- fold this batch's fills into the lot book -------------------------
    for (const f of batch.fills) {
      const p = pending.get(f.client_id);
      if (p === undefined) continue; // not one of ours (e.g. the harness's own close)
      pending.delete(f.client_id);
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        lots.push({ qty: BigInt(f.qty), cost: BigInt(f.price), tag: p.tag });
      } else {
        let rem = BigInt(f.qty);
        for (const lot of lots) {
          if (rem <= 0n) break;
          if (lot.tag !== p.tag) continue;
          const take = rem < lot.qty ? rem : lot.qty;
          lot.qty -= take;
          rem -= take;
        }
        if (rem > 0n) {
          for (const lot of lots) {
            if (rem <= 0n) break;
            const take = rem < lot.qty ? rem : lot.qty;
            lot.qty -= take;
            rem -= take;
          }
        }
        lots = lots.filter((l) => l.qty > 0n);
      }
    }

    // --- fresh bar? ---------------------------------------------------------
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // no CBBTC bar this minute: no decisions
    const close = BigInt(bar.c);
    closes.push(close);
    const sym = state.symbols.get(SYMBOL);
    const priceScale = sym === undefined ? 5 : sym.price_scale;
    const price = Number(close) / 10 ** priceScale;
    ema8 = ema8 === null ? price : price * (2 / 9) + ema8 * (7 / 9);

    // Warm-up batches build history only: no orders, no window-open reference.
    if (state.warmingUp) return [];
    if (ref === null) ref = close;

    const minuteOfDay = Math.floor(bar.t / 60000) % 1440;
    const inBlock = minuteOfDay >= BLOCK_START_MIN && minuteOfDay <= BLOCK_END_MIN;

    const orders: OrderInput[] = [];
    let planned = 0n; // notional already promised in this reply
    const room = (): bigint => state.weightRoom(SYMBOL) - planned;

    // --- core sleeve, first half -------------------------------------------
    if (!e1done) {
      e1done = true;
      const n = minBig((state.cash * E1_NUM) / E1_DEN, state.weightRoom(SYMBOL));
      if (n >= MIN_NOTIONAL) {
        orders.push(buyOrder(n, 'core'));
        planned += n;
      }
    }

    // --- core sleeve, second half: dip below the window open, or late -------
    if (!e2done) {
      const dip = ref > 0n ? ((ref - close) * BPS) / ref : 0n;
      if (dip >= E2_DIP_BPS || state.seq >= E2_FALLBACK_SEQ) {
        e2done = true;
        // Inside the race block, leave one clip's cash behind so the paced
        // sleeve keeps trading after E2; outside it, invest everything.
        const leave = inBlock ? CLIP_SIZE : 0n;
        const n = minBig(state.cash - planned - leave, room());
        if (n >= MIN_NOTIONAL) {
          orders.push(buyOrder(n, 'core'));
          planned += n;
        }
      }
    }

    // --- clip sleeve: exit first --------------------------------------------
    const clipQty = lots
      .filter((l) => l.tag === 'clip')
      .reduce((s, l) => s + l.qty, 0n);
    if (clipQty > 0n) {
      const clipLots = lots.filter((l) => l.tag === 'clip');
      const clipCost =
        clipLots.reduce((s, l) => s + l.qty * l.cost, 0n) / clipQty;
      const gain = ((close - clipCost) * BPS) / clipCost;
      const held = state.seq - clipEntrySeq;
      if (
        (gain >= CLIP_TAKE_BPS || gain <= -CLIP_STOP_BPS || held >= CLIP_MAX_HOLD) &&
        state.value(SYMBOL, clipQty) >= CLIP_MIN_SELL_VALUE
      ) {
        orders.push(sellOrder(clipQty, 'clip'));
      }
      return orders;
    }

    // --- clip sleeve: entry, block only --------------------------------------
    if (inBlock) {
      const reserve = e2done ? 0n : E2_CLIP_RESERVE;
      const budget = maxBig(0n, state.cash - planned - reserve);
      if (budget >= CLIP_MIN) {
        const prev = closes.slice(0, -1);
        const hi10 = prev.slice(-10).reduce((a, b) => (a > b ? a : b), 0n);
        const dip10 = hi10 > 0n ? ((hi10 - close) * BPS) / hi10 : 0n;
        const mom3 =
          closes.length >= 4
            ? ((close - closes[closes.length - 4]) * BPS) /
              closes[closes.length - 4]
            : 0n;
        // A momentum clip only fires once the burst has paused (last bar up
        // at most 2 bps): buying into the burst itself fills high.
        const lastRet =
          closes.length >= 2
            ? ((close - closes[closes.length - 2]) * BPS) /
              closes[closes.length - 2]
            : 0n;
        if (
          dip10 >= CLIP_DIP_BPS ||
          (mom3 >= CLIP_MOM_BPS &&
            ema8 !== null &&
            price > ema8 &&
            lastRet <= 2n)
        ) {
          const n = minBig(budget, CLIP_SIZE, room());
          if (n >= CLIP_MIN) {
            orders.push(buyOrder(n, 'clip'));
            clipEntrySeq = state.seq;
          }
        }
      }
    }
    return orders;
  },
});

// --- end of bot -------------------------------------------------------------
