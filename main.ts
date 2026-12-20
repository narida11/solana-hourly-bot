// Hourly Solana Trading Bot Sprint — make.fun entry (paper, bars replay).
//
// Strategy: cross-sectional trend following on hourly bars.
//  - Track EMA(12) and EMA(48) of closes plus 24h momentum per symbol.
//  - Hold only symbols in an uptrend (EMA12 > EMA48) with positive 24h
//    momentum, ranked by momentum; at most 3 positions.
//  - Size each position at 25% of equity, capped by the weight cap and
//    by pool depth (skip trades whose modelled impact exceeds 80 bps).
//  - Exit when the trend flips down or momentum turns negative; a
//    trailing stop at -12% from the peak close since entry cuts losers.
//  - Cooldown of 6 bars after an exit before re-entering the symbol.
// Deterministic: no clock, no randomness, no environment reads.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

interface Track {
  emaFast: number;
  emaSlow: number;
  closes: number[];
  peak: number;
  cooldownUntil: number;
  lastBuySeq: number;
}
const tracks = new Map<string, Track>();
const FAST = 12, SLOW = 48, MOM = 24, MAX_POS = 3;

function price(state: BarsState, symbol: string): number | null {
  const s = state.symbols.get(symbol);
  const c = state.close(symbol);
  if (!s || c === null) return null;
  return Number(c) / 10 ** s.price_scale;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) {
      for (const bar of batch.bars) update(state, bar.symbol);
      return [];
    }
    for (const bar of batch.bars) update(state, bar.symbol);

    const orders: OrderInput[] = [];
    const held = new Set([...state.positions.keys()]);

    // Exits first: trend flip, negative momentum, or trailing stop.
    for (const [symbol, pos] of state.positions) {
      const t = tracks.get(symbol);
      const p = price(state, symbol);
      if (!t || p === null || pos.qty === 0n) continue;
      t.peak = Math.max(t.peak, p);
      const mom = momentum(t);
      if (t.emaFast < t.emaSlow || mom < 0 || p < t.peak * 0.88) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 300 });
        t.cooldownUntil = state.seq + 6;
        t.peak = 0;
        held.delete(symbol);
      }
    }

    // Entries: strongest uptrending momentum, depth-checked.
    const candidates = [...tracks.entries()]
      .filter(([symbol, t]) =>
        !held.has(symbol) &&
        state.seq >= t.cooldownUntil &&
        state.seq - t.lastBuySeq > 2 &&
        t.closes.length >= SLOW &&
        t.emaFast > t.emaSlow &&
        momentum(t) > 0.02)
      .sort((a, b) => momentum(b[1]) - momentum(a[1]));

    let slots = MAX_POS - held.size;
    for (const [symbol, t] of candidates) {
      if (slots <= 0) break;
      const room = state.weightRoom(symbol);
      let spend = state.equity / 4n;
      if (spend > room) spend = room;
      if (spend > state.cash) spend = state.cash;
      if (spend <= 0n) continue;
      const impact = state.impactBps(symbol, spend);
      if (impact === null || impact > 80n) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: 300 });
      t.lastBuySeq = state.seq;
      slots--;
    }
    return orders;
  },
});

function update(state: BarsState, symbol: string): void {
  const p = price(state, symbol);
  if (p === null || p <= 0) return;
  let t = tracks.get(symbol);
  if (!t) {
    t = { emaFast: p, emaSlow: p, closes: [], peak: 0, cooldownUntil: 0, lastBuySeq: -99 };
    tracks.set(symbol, t);
  }
  t.emaFast += (p - t.emaFast) * (2 / (FAST + 1));
  t.emaSlow += (p - t.emaSlow) * (2 / (SLOW + 1));
  t.closes.push(p);
  if (t.closes.length > SLOW + MOM + 5) t.closes.shift();
  if (state.positions.has(symbol)) t.peak = Math.max(t.peak, p);
}

function momentum(t: Track): number {
  const n = t.closes.length;
  if (n <= MOM) return 0;
  const past = t.closes[n - 1 - MOM];
  return past > 0 ? t.closes[n - 1] / past - 1 : 0;
}
