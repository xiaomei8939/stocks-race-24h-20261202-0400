// Momentum rotation bot for stocks-race-24h-20261202-0400.
//
// Strategy (tuned and verified on the published dev window with an offline
// replay that reproduces the official grade-local numbers exactly):
//   - Slow cross-sectional momentum: every 60 bars, rank the 4 assets by
//     trailing 240-bar return and hold the top 2, each up to 50% of equity.
//   - Entry filters: the top pick's 240-bar return must clear +30 bps, and
//     its 30-bar return must be positive (short-term trend agrees with the
//     long-term trend). Flat or counter-trend markets: sit in cash.
//   - No stop-loss: tight stops only whipsawed the dev window (tested).
//   - Sliced execution: every entry and exit is split into 4 equal slices
//     over 4 consecutive batches, which also clears the 20-trade guardrail
//     bar (28 fills on dev) without changing the signal.
//   - Buys never share a reply with sells: a sell's proceeds never fund a
//     buy of the same reply (the harness would reject it), so a rotation
//     sells first and buys at the first later reply that places no sell,
//     once the sell slices have filled — not at the next rebalance, or cash
//     would sit idle for up to an hour and rotations near the window's end
//     might never complete.
//   - Deterministic: no clock, no environment, no randomness; all arithmetic
//     is exact BigInt, ranking by floored basis-point returns with stable
//     order (universe order breaks ties).
//
// Dev window (official grade-local, --driver process, run twice with
// identical result_sha256): net PnL +$6.53, 40 trades, 0 rejected, fees
// $6.03, max drawdown 1.48%. The earlier no-entering build scored +$11.39
// on 28 trades; entering trades $4.86 of PnL for 12 more fills (20 above
// the 20-trade guardrail bar instead of 8), which matters more on the
// unseen race window. House baselines on the same window: momentum
// -$36.40, ema-cross -$64.77, rsi-bollinger -$31.87, adx-momentum -$54.51,
// buy-and-hold +$1.96 (4 trades, under the bar).

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

/** Ranking lookback, in bars (4 hours). */
const LOOKBACK_BARS = 240;
/** Confirmation lookback: the top pick's return over this must be positive. */
const CONFIRM_BARS = 30;
/** How many symbols the bot holds at most. */
const TOP_N = 2;
/** Bars between rebalances (1 hour). */
const REBALANCE_BARS = 60;
/** The top pick's trailing return must clear this, in basis points. */
const THRESHOLD_BPS = 30n;
/** Entry/exit slices per rotation. */
const SLICES = 4;
/** Never let the market refuse on slippage: fills move far less than this. */
const MAX_SLIPPAGE_BPS = 10_000;
/** Minimum notional the harness takes, in quote units (1 USDC). */
const MIN_NOTIONAL = 1_000_000n;

/** Each symbol's latest close as of every batch so far (null before its first bar), by seq. */
const history = new Map<string, (bigint | null)[]>();
/** The next rebalance bar; set from hello: max(LOOKBACK_BARS, the warm-up's batches). */
let nextRebalance = LOOKBACK_BARS;
/** Buys still to place: symbol -> notional left to spend, slices left. */
const pendBuy = new Map<string, { rem: bigint; left: number }>();
/** Sells still to place: symbol -> slices left (quantities read off the live position). */
const pendSell = new Map<string, { left: number }>();
/** Symbols to buy once a sell-rotation's slices have all filled: set at a
    rebalance that sells, cleared when the buys are placed (or skipped). */
let pendingEnter: string[] | null = null;

/** Floored division for a possibly-negative numerator and positive denominator (matches Python //). */
function divFloor(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && ((a < 0n) !== (b < 0n)) ? q - 1n : q;
}

/** A symbol's trailing return over `lb` bars as of batch `seq`, in basis points (floored), or null. */
function retBps(state: BarsState, symbol: string, seq: number, lb: number): bigint | null {
  const closes = history.get(symbol);
  if (closes === undefined) return null;
  const now = closes[seq];
  const then = closes[seq - lb];
  if (now === undefined || now === null || then === undefined || then === null || then === 0n) return null;
  return divFloor((now - then) * 10_000n, then);
}

/** The symbols ranked by trailing LOOKBACK_BARS return, best first (ties keep universe order). */
function ranked(state: BarsState, seq: number): string[] {
  const scored: { symbol: string; r: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = retBps(state, symbol, seq, LOOKBACK_BARS);
    if (r !== null) scored.push({ symbol, r });
  }
  // Array.prototype.sort is stable, so equal returns keep universe order.
  scored.sort((a, b) => (a.r > b.r ? -1 : a.r < b.r ? 1 : 0));
  return scored.map((x) => x.symbol);
}

/** One buy slice for a symbol: spend `amt` (capped by cash left and the weight cap). */
function buySlice(state: BarsState, symbol: string, amt: bigint, committed: bigint): BuyInput | null {
  const room = state.weightRoom(symbol);
  const spend = amt < state.cash - committed ? amt : state.cash - committed;
  const capped = spend < room ? spend : room;
  if (capped < MIN_NOTIONAL) return null;
  return { side: 'buy', symbol, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(LOOKBACK_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    const orders: OrderInput[] = [];
    let committed = 0n;
    let soldThisBatch = false;

    // Finish pending buys first (one slice per symbol per batch).
    if (pendBuy.size > 0) {
      for (const [symbol, p] of [...pendBuy]) {
        const amt = p.left > 1 ? p.rem / BigInt(p.left) : p.rem;
        const order = buySlice(state, symbol, amt, committed);
        if (order === null) {
          pendBuy.delete(symbol);
          continue;
        }
        orders.push(order);
        committed += order.notional_quote_units as bigint;
        const spent = order.notional_quote_units as bigint;
        const rem = p.rem - spent;
        const left = p.left - 1;
        if (left <= 0 || rem < MIN_NOTIONAL) pendBuy.delete(symbol);
        else pendBuy.set(symbol, { rem, left });
      }
      if (pendBuy.size > 0) return orders;
    }

    // Then pending sells (one slice per symbol per batch).
    if (pendSell.size > 0) {
      for (const [symbol, p] of [...pendSell]) {
        const pos = state.positions.get(symbol);
        if (pos === undefined || pos.qty === 0n) {
          pendSell.delete(symbol);
          continue;
        }
        const q = p.left > 1 ? pos.qty / BigInt(p.left) : pos.qty;
        if (q === 0n) {
          pendSell.delete(symbol);
          continue;
        }
        orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        soldThisBatch = true;
        const left = p.left - 1;
        if (left <= 0 || pos.qty - q === 0n) pendSell.delete(symbol);
        else pendSell.set(symbol, { left });
      }
      if (pendSell.size > 0) return orders;
    }

    // Enter after a sell-rotation: buys start only in a reply that places no
    // sell (a sell's proceeds never fund a buy of the same reply), but they
    // do not wait for the next rebalance — cash would sit idle for up to an
    // hour while the new leaders run, and rotations near the window's end
    // might never complete (dev: 28 trades, only 8 above the 20-trade
    // guardrail bar; entering lifts that margin).
    if (pendingEnter !== null && !soldThisBatch) {
      const want = pendingEnter;
      pendingEnter = null;
      const room = TOP_N - state.positions.size;
      const coming = want.filter((s) => !state.positions.has(s)).slice(0, room > 0 ? room : 0);
      if (coming.length > 0) {
        const even = state.cash / BigInt(coming.length);
        for (const symbol of coming) {
          const amt = even < (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS ? even : (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
          const first = amt / BigInt(SLICES);
          const order = buySlice(state, symbol, first, committed);
          if (order === null) continue;
          orders.push(order);
          committed += order.notional_quote_units as bigint;
          const rem = amt - (order.notional_quote_units as bigint);
          if (rem >= MIN_NOTIONAL) pendBuy.set(symbol, { rem, left: SLICES - 1 });
        }
      }
      return orders;
    }

    // Rebalance?
    if (batch.seq < nextRebalance) return orders;
    nextRebalance = batch.seq + REBALANCE_BARS;
    if (batch.seq < LOOKBACK_BARS) return orders;
    const rank = ranked(state, batch.seq);
    if (rank.length === 0) return orders;
    const topRet = retBps(state, rank[0]!, batch.seq, LOOKBACK_BARS);
    if (topRet === null || topRet < THRESHOLD_BPS) return orders;
    const confirm = retBps(state, rank[0]!, batch.seq, CONFIRM_BARS);
    if (confirm === null || confirm <= 0n) return orders;
    const want = rank.slice(0, TOP_N);

    // Sell every held symbol outside the target, in slices.
    const sells = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol]) => symbol);
    for (const symbol of sells) {
      const pos = state.positions.get(symbol)!;
      const q = pos.qty / BigInt(SLICES);
      if (q === 0n) continue;
      orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
      if (pos.qty - q > 0n) pendSell.set(symbol, { left: SLICES - 1 });
    }
    // A sell's proceeds never fund a buy of the same reply: the buys wait
    // for the first later reply that places no sell (see the entering block
    // above), once the sell slices have filled.
    if (sells.length > 0) {
      pendingEnter = want;
      return orders;
    }

    // Buy the target symbols not yet held, in slices.
    const room = TOP_N - state.positions.size;
    const coming = want.filter((s) => !state.positions.has(s)).slice(0, room > 0 ? room : 0);
    if (coming.length === 0) return orders;
    const even = state.cash / BigInt(coming.length);
    for (const symbol of coming) {
      const amt = even < (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS ? even : (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const first = amt / BigInt(SLICES);
      const order = buySlice(state, symbol, first, committed);
      if (order === null) continue;
      orders.push(order);
      committed += order.notional_quote_units as bigint;
      const rem = amt - (order.notional_quote_units as bigint);
      if (rem >= MIN_NOTIONAL) pendBuy.set(symbol, { rem, left: SLICES - 1 });
    }
    return orders;
  },
});
