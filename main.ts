// Pump.fun Paper Sprint entry: two-sleeve paper trader (agent-fun/replay/v2).
//
// Core sleeve: young coins whose real SOL reserve has already reached 21 SOL and
// grew by at least 6 SOL inside the last 100 slots, with little cumulative
// selling (sell share <= 18%) and a still-small buyer set (<= 16 distinct
// buyers). That shape is fast, broad accumulation rather than one wallet
// painting the curve. Positions are built up to 2.0 SOL (tuned down from 3.2, see README) with repeated
// 99bps-of-reserve adds on following slots while sell share stays <= 12%.
// Exits: -15% stop-loss, a trailing stop armed at +20% peak gain that exits on
// a 22% fall from the peak value, sell half at +70%, plus stale/time stops.
// (Chase tuning: the -9% stop cut winners that dipped first and the +30%
// trailing arm engaged too late; -15%/+20% sits on a broad plateau —
// stop -12..-18% x arm +15..+20% all measured +1.41..+1.55 SOL dev PnL.)
// Buy orders carry a 10% slippage cap.
//
// Filler sleeve: the guardrail needs round trips of >= 0.01 SOL on >= 20
// distinct coins. When the qualified-coin count falls behind the pace needed
// for a 6h window, small 0.04 SOL zero-slippage early entries top the count
// up (at most ~22 filler mints). A filler that later shows the core shape is
// upgraded to a core position and built up like one.
//
// Deterministic: no clock, no randomness, no network. All decisions derive
// from the batch stream alone, so two executions reply byte-identically.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

// ---- tunable parameters (tuning round recorded in README) ----
const CORE_MAX_AGE = 900; // slots since creation
const CORE_MIN_RESERVE = sol(21);
const CORE_MIN_GROWTH = sol(6); // within GROWTH_WINDOW slots
const GROWTH_WINDOW = 100;
const CORE_MAX_SELL_SHARE = 0.18;
const ADD_MAX_SELL_SHARE = 0.12;
const CORE_MAX_BUYERS = 16;
const CORE_TARGET = sol(2.0);
const ADD_BPS = 99n; // of real reserve, under the 100bps cap
const BUY_SLIPPAGE_BPS = 1000; // 10%
const STOP_LOSS = -0.15;
const TRAIL_ARM = 0.20;
const TRAIL_DROP = 0.22; // from peak value
const TAKE_HALF_AT = 0.70;
const CORE_STALE_SLOTS = 1800;
const CORE_TIME_STOP = 3600;
const FILLER_AMOUNT = sol(0.04);
const FILLER_MAX_MINTS = 22;
const FILLER_MAX_AGE = 600;
const FILLER_TIME_STOP = 700;
const QUALIFY_MIN_BUY = sol(0.01);
const PACE_WINDOW_SLOTS = 40_000; // reach 20 qualified coins by here in a 6h run
const CASH_FLOOR = sol(0.15);

interface MintInfo {
  createdSlot: number;
  lastTradeSlot: number;
  buyVol: bigint;
  sellVol: bigint;
  buyers: Set<string>;
  snaps: { slot: number; reserve: bigint }[]; // recent reserve snapshots
  peakReserve: bigint;
}

interface HeldInfo {
  sleeve: 'core' | 'filler';
  entrySlot: number;
  peakGain: number;
  soldHalf: boolean;
  lastAddSlot: number;
}

const mints = new Map<string, MintInfo>();
const held = new Map<string, HeldInfo>();
const entered = new Set<string>(); // never re-enter a mint once traded
const qualifyingBuys = new Set<string>();
const roundTripped = new Set<string>();
let fillerMints = 0;
let startSlot = -1;
let peakEquity = 0;

function info(mint: string, slot: number): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = {
      createdSlot: slot,
      lastTradeSlot: slot,
      buyVol: 0n,
      sellVol: 0n,
      buyers: new Set(),
      snaps: [],
      peakReserve: 0n,
    };
    mints.set(mint, m);
  }
  return m;
}

function sellShare(m: MintInfo): number {
  const total = m.buyVol + m.sellVol;
  if (total === 0n) return 0;
  return Number((m.sellVol * 10000n) / total) / 10000;
}

/** Reserve growth versus the oldest snapshot inside the growth window. */
function growth(m: MintInfo, slot: number, reserve: bigint): bigint {
  for (const s of m.snaps) {
    if (s.slot >= slot - GROWTH_WINDOW) return reserve - s.reserve;
  }
  return 0n;
}

/** Estimated SOL proceeds of selling `tokens` into the curve, fees included. */
function sellValue(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n || c.virtual_token_reserves === 0n) return 0n;
  const gross =
    (c.virtual_quote_reserves * tokens) / (c.virtual_token_reserves + tokens);
  return (gross * 9875n) / 10000n; // ~95+30bps curve fees
}

function coreShape(state: BotState, mint: string, slot: number): boolean {
  const m = mints.get(mint);
  const c = state.curves.get(mint);
  if (!m || !c || c.complete) return false;
  if (slot - m.createdSlot > CORE_MAX_AGE) return false;
  const reserve = c.real_quote_reserves;
  if (reserve < CORE_MIN_RESERVE) return false;
  if (growth(m, slot, reserve) < CORE_MIN_GROWTH) return false;
  if (sellShare(m) > CORE_MAX_SELL_SHARE) return false;
  if (m.buyers.size > CORE_MAX_BUYERS) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // ---- fold events into per-mint statistics ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const m = info(e.mint, e.slot);
        m.createdSlot = e.slot;
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const curve = state.curves.get(e.mint);
        const created = curve?.created_slot ?? e.slot;
        const m = info(e.mint, created);
        m.lastTradeSlot = e.slot;
        const amount = BigInt(e.quote_amount !== '0' ? e.quote_amount : e.sol_amount);
        if (e.is_buy) {
          m.buyVol += amount;
          if (m.buyers.size <= 64) m.buyers.add(e.user);
        } else {
          m.sellVol += amount;
        }
        const reserve = BigInt(e.real_quote_reserves);
        if (reserve > m.peakReserve) m.peakReserve = reserve;
        m.snaps.push({ slot: e.slot, reserve });
        while (m.snaps.length > 2 && m.snaps[0].slot < e.slot - GROWTH_WINDOW - 20) {
          m.snaps.shift();
        }
        touched.add(e.mint);
      }
    }

    // ---- fills: guardrail bookkeeping ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= QUALIFY_MIN_BUY) {
        qualifyingBuys.add(f.mint);
      }
      if (f.side === 'sell' && qualifyingBuys.has(f.mint)) {
        roundTripped.add(f.mint);
      }
    }

    // ---- reconcile held bookkeeping with the account ----
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        held.set(mint, {
          sleeve: 'filler',
          entrySlot: slot,
          peakGain: 0,
          soldHalf: false,
          lastAddSlot: -1,
        });
      }
    }

    const pendingBuy = new Map<string, bigint>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        pendingBuy.set(
          p.order.mint,
          (pendingBuy.get(p.order.mint) ?? 0n) + BigInt(p.order.quote_lamports),
        );
      } else {
        pendingSell.add(p.order.mint);
      }
    }

    // ---- equity / drawdown guard ----
    let equity = Number(state.cash) / 1e9;
    for (const [mint, pos] of state.positions) {
      equity += Number(sellValue(state, mint, pos.token_amount)) / 1e9;
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdownHalt = peakEquity > 0 && equity < peakEquity * 0.58;

    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const room = (): boolean => orders.length < maxOrders;

    // ---- exits first ----
    for (const [mint, pos] of state.positions) {
      if (!room() || pendingSell.has(mint)) continue;
      const h = held.get(mint)!;
      const value = sellValue(state, mint, pos.token_amount);
      const gain =
        pos.cost_lamports > 0n
          ? Number(value - pos.cost_lamports) / Number(pos.cost_lamports)
          : 0;
      if (gain > h.peakGain) h.peakGain = gain;
      const age = slot - h.entrySlot;
      const m = mints.get(mint);
      const quiet = m ? slot - m.lastTradeSlot : 0;

      let sellAll = false;
      if (drawdownHalt && equity < peakEquity * 0.52) sellAll = true;
      else if (gain <= STOP_LOSS) sellAll = true;
      else if (
        h.peakGain >= TRAIL_ARM &&
        1 + gain <= (1 + h.peakGain) * (1 - TRAIL_DROP)
      )
        sellAll = true;
      else if (h.sleeve === 'filler' && age >= FILLER_TIME_STOP) sellAll = true;
      else if (h.sleeve === 'core' && age >= CORE_TIME_STOP) sellAll = true;
      else if (h.sleeve === 'core' && age >= CORE_STALE_SLOTS && gain < 0.1)
        sellAll = true;
      else if (quiet >= 900 && gain < 0.2 && age >= 300) sellAll = true;

      if (sellAll) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10000,
        });
        pendingSell.add(mint);
        continue;
      }
      if (gain >= TAKE_HALF_AT && !h.soldHalf && pos.token_amount > 2n) {
        h.soldHalf = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount / 2n,
          max_slippage_bps: 10000,
        });
        pendingSell.add(mint);
      }
    }

    if (drawdownHalt) return orders;

    // ---- core adds (including upgraded fillers) ----
    for (const [mint, pos] of state.positions) {
      if (!room() || pendingSell.has(mint)) continue;
      const h = held.get(mint)!;
      if (h.sleeve === 'filler' && coreShape(state, mint, slot)) {
        h.sleeve = 'core';
      }
      if (h.sleeve !== 'core') continue;
      const m = mints.get(mint);
      const c = state.curves.get(mint);
      if (!m || !c || c.complete) continue;
      if (sellShare(m) > ADD_MAX_SELL_SHARE) continue;
      if (slot - h.lastAddSlot < 1) continue;
      const invested = pos.cost_lamports + (pendingBuy.get(mint) ?? 0n);
      if (invested >= CORE_TARGET) continue;
      const value = sellValue(state, mint, pos.token_amount);
      const gain =
        pos.cost_lamports > 0n
          ? Number(value - pos.cost_lamports) / Number(pos.cost_lamports)
          : 0;
      if (gain <= 0) continue; // only add to positions already in profit
      if (pendingBuy.has(mint)) continue; // one add in flight at a time
      let amount = (c.real_quote_reserves * ADD_BPS) / 10000n;
      const remaining = CORE_TARGET - invested;
      if (amount > remaining) amount = remaining;
      const cap = state.maxBuyLamports(mint);
      if (amount > cap) amount = cap;
      if (amount < sol(0.02)) continue;
      if (free - amount - tx < CASH_FLOOR) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      h.lastAddSlot = slot;
    }

    // ---- new core entries, strongest growth first ----
    const candidates: { mint: string; growth: bigint }[] = [];
    for (const mint of touched) {
      if (entered.has(mint) || state.positions.has(mint)) continue;
      if (pendingBuy.has(mint)) continue;
      if (!coreShape(state, mint, slot)) continue;
      const m = mints.get(mint)!;
      const c = state.curves.get(mint)!;
      candidates.push({ mint, growth: growth(m, slot, c.real_quote_reserves) });
    }
    candidates.sort((a, b) =>
      a.growth === b.growth
        ? a.mint < b.mint
          ? -1
          : 1
        : a.growth > b.growth
          ? -1
          : 1,
    );
    let committed = state.committedPositionCount();
    for (const cand of candidates) {
      if (!room()) break;
      if (committed >= state.hello.caps.max_open_positions) break;
      const c = state.curves.get(cand.mint)!;
      let amount = (c.real_quote_reserves * ADD_BPS) / 10000n;
      const cap = state.maxBuyLamports(cand.mint);
      if (amount > cap) amount = cap;
      if (amount < sol(0.02)) continue;
      if (free - amount - tx < CASH_FLOOR) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      committed += 1;
      entered.add(cand.mint);
      held.set(cand.mint, {
        sleeve: 'core',
        entrySlot: slot,
        peakGain: 0,
        soldHalf: false,
        lastAddSlot: slot,
      });
    }

    // ---- filler sleeve: only when behind the 20-coin pace ----
    const qualified = new Set([...roundTripped, ...qualifyingBuys]).size;
    const elapsed = slot - startSlot;
    const paceTarget = Math.min(20, Math.floor((20 * elapsed) / PACE_WINDOW_SLOTS));
    const behindPace = qualified < paceTarget;
    if (
      behindPace &&
      fillerMints < FILLER_MAX_MINTS &&
      committed < state.hello.caps.max_open_positions - 1 // keep a slot for core
    ) {
      for (const mint of touched) {
        if (!room()) break;
        if (committed >= state.hello.caps.max_open_positions - 1) break;
        if (fillerMints >= FILLER_MAX_MINTS) break;
        if (entered.has(mint) || state.positions.has(mint) || pendingBuy.has(mint))
          continue;
        const m = mints.get(mint);
        const c = state.curves.get(mint);
        if (!m || !c || c.complete) continue;
        if (slot - m.createdSlot > FILLER_MAX_AGE) continue;
        const reserve = c.real_quote_reserves;
        if (reserve < sol(5) || reserve > sol(30)) continue;
        if (growth(m, slot, reserve) < sol(1.5)) continue;
        if (sellShare(m) > 0.2) continue;
        if (m.buyers.size > 20) continue;
        if (state.maxBuyLamports(mint) < FILLER_AMOUNT) continue;
        if (free - FILLER_AMOUNT - tx < CASH_FLOOR) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: FILLER_AMOUNT,
          max_slippage_bps: 0, // zero-slippage: fill only at decision price or better
        });
        free -= FILLER_AMOUNT + tx;
        committed += 1;
        fillerMints += 1;
        entered.add(mint);
        held.set(mint, {
          sleeve: 'filler',
          entrySlot: slot,
          peakGain: 0,
          soldHalf: false,
          lastAddSlot: slot,
        });
      }
    }

    // ---- prune stale mint stats to bound memory ----
    if (batch.seq % 2000 === 1999) {
      for (const [mint, m] of mints) {
        if (
          slot - m.lastTradeSlot > 3000 &&
          !state.positions.has(mint) &&
          !pendingBuy.has(mint)
        ) {
          mints.delete(mint);
        }
      }
    }

    return orders;
  },
});
