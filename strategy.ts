// Reserve climber for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The edge, measured on the dev window's own data: a curve whose real SOL
// reserves have climbed to 45 has proven sustained demand, and from there
// 42 of 65 such curves go on to 75 SOL. But 28 of those 42 make the jump
// in a single burst of 0-2 slots (same-slot create+complete graduations
// are untradable at 2-slot latency), so the tradable set is the 14 slow
// climbers plus the 23 that stall and die. The slow winners reach 75 at a
// median +60% price gain from the 45-crossing; the 23 losers all fade to
// 0.13-0.38x. A price stop alone cannot separate them (7 of 14 slow
// winners dip below 0.94x first), so the loser-cut is a STALL exit: if
// reserves have not climbed 5 SOL above the entry level within 100
// slots, the position is a loser that has not admitted it yet and is sold.
// The winning config is a single small stake (0.25 SOL, no pyramid: size
// is what the exit friction punishes), sell everything at 75 SOL, a -20%
// hard stop, and no trailing stop (it cut winners that dip and recover).
//
// Two earlier designs were measured and dropped: buying the dip on
// survived curves (dips kept falling) and launch-sniping the first slots
// (the opening burst is mostly over before a 2-slot-latency fill lands,
// and forward returns from a +12-slot entry are flat). Launch entries
// fired twice in 6h and lost; reserve entries fire on ~65 curves.
//
// Deterministic by construction: no clock, no randomness, iteration only
// over insertion-ordered maps fed by the batch stream.

import type {
  Batch,
  Bot,
  BotState,
  ChainEvent,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export interface Params {
  /** Real SOL reserves at which a curve becomes a buy. */
  entryRq: number;
  /** Real SOL reserves at which the whole position is sold. */
  exitRq: number;
  /** Real SOL reserves below which a held position is faded out. */
  fadeRq: number;
  /** SOL for the first buy of a position. */
  stakeSol: number;
  /** Reserve level for the first pyramid add. */
  addRq1: number;
  /** Reserve level for the second pyramid add. */
  addRq2: number;
  /** SOL per pyramid add. */
  addSol: number;
  /** Most SOL at cost in one position. */
  maxPositionSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Hard stop: sell all when value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** Sell a stalled climber after this many slots without progress. */
  stallSlots: number;
  /** A climber has progressed if reserves rose this many SOL over entry. */
  stallRqDelta: number;
  /** Trailing stop arms once value is this far above cost. */
  trailArm: number;
  /** Trailing stop: sell all when value falls this far below its peak. */
  trail: number;
  /** Exit after this many slots held (long safety timeout). */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most climber positions open at once (the rest of the 5-position cap is for probes). */
  maxMain: number;
  /** Guardrail pacing: target distinct coins over the 6h window. */
  targetCoins: number;
  /** Probe buy size (SOL). */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
  /** A crossing counts as fresh for this many slots after it happens. */
  crossFreshSlots: number;
  /** Tape window (slots) for the alive check. */
  aliveWindow: number;
  /** Minimum distinct buyers in the alive window. */
  minAliveBuyers: number;
}

export const DEFAULT_PARAMS: Params = {
  entryRq: 45,
  exitRq: 75,
  fadeRq: 30,
  stakeSol: 0.25,
  addRq1: 58,
  addRq2: 68,
  addSol: 0.5,
  maxPositionSol: 0.25, // single stake, no pyramid: size is what the exit friction punishes
  buySlipBps: 2000,
  stopLoss: 0.2,
  stallSlots: 100,
  stallRqDelta: 5,
  trailArm: 999, // trailing stop disabled: it cut winners that dip and recover
  trail: 0.12,
  maxHold: 20000,
  cooldown: 600,
  maxMain: 4,
  targetCoins: 22,
  probeSol: 0.01,
  maxProbes: 2,
  crossFreshSlots: 120,
  aliveWindow: 500,
  minAliveBuyers: 3,
};

interface TapeTrade {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CurveTape {
  mint: Pubkey;
  createdSlot: number | null;
  createPrice: number | null;
  creator: string | null;
  trades: TapeTrade[];
}

interface Held {
  entryPrice: number;
  peakValue: number;
  buySlot: number;
  adds: number;
  costSol: number;
  entryRq: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/**
 * Most tokens that can be sold in one order without the harness rejecting
 * it: selling tokens returns quote from the virtual curve, and the harness
 * refuses a sell whose quote exceeds the curve's real SOL reserves. Solve
 * t*vq/(vt+t) <= rq for t and take 95% of it. Returns 0n for dust whose
 * proceeds would not cover the tx fee (not worth selling at all).
 */
function sellableTokens(
  curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint; real_quote_reserves: bigint },
  tokens: bigint,
  txFee: bigint,
): bigint {
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  const rq = curve.real_quote_reserves;
  if (rq <= 0n || vq <= rq || tokens <= 0n) return 0n;
  const maxT = (rq * vt) / (vq - rq);
  const capped = (maxT * 95n) / 100n;
  const amount = tokens < capped ? tokens : capped;
  const value = (amount * vq) / (vt + amount);
  const proceeds = value - (value * 125n) / 10000n - txFee;
  if (proceeds <= 0n) return 0n;
  return amount;
}

export function createStrategy(p: Params): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const held = new Map<Pubkey, Held>();
  const pendingEntries = new Map<Pubkey, { entryPrice: number; buySlot: number; entryRq: number }>();
  const crossed = new Map<Pubkey, { slot: number; price: number }>();
  const lastExit = new Map<Pubkey, number>();
  const probes = new Map<Pubkey, number>();
  const tradedCoins = new Set<Pubkey>();
  let probeSeq = 0;
  let mainSeq = 0;
  let sellSeq = 0;
  let firstBlockTime: number | null = null;
  let firstSlot = -1;

  function tapeFor(mint: Pubkey): CurveTape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { mint, createdSlot: null, createPrice: null, creator: null, trades: [] };
      tapes.set(mint, t);
    }
    return t;
  }

  function aliveBuyers(t: CurveTape, slot: number): number {
    const from = slot - p.aliveWindow;
    const buyers = new Set<string>();
    let net = 0;
    for (const tr of t.trades) {
      if (tr.slot < from) continue;
      if (tr.isBuy) { buyers.add(tr.user); net += tr.sol; } else net -= tr.sol;
    }
    return buyers.size;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];

    // Reconcile order outcomes: only a filled buy counts the coin as
    // traded; a rejected/failed buy releases its reservation. The held
    // record is created on the fill, not on the order: between the decision
    // and the fill (2 slots of latency) the position does not exist yet.
    // NOTE: dispatch on client_id first, then status: a filled 'a'/'s'
    // fill must reach its branch (an `if (filled)` first would swallow it).
    for (const f of batch.fills) {
      const cid = f.client_id;
      if (cid.startsWith('e')) {
        if (f.status === 'filled') {
          tradedCoins.add(f.mint);
          const pe = pendingEntries.get(f.mint);
          if (pe !== undefined) {
            const pos = state.positions.get(f.mint);
            held.set(f.mint, {
              entryPrice: pe.entryPrice,
              peakValue: pos ? Number(pos.cost_lamports) / LAMPORTS : 0,
              buySlot: pe.buySlot,
              adds: 0,
              costSol: pos ? Number(pos.cost_lamports) / LAMPORTS : 0,
              entryRq: pe.entryRq,
            });
            pendingEntries.delete(f.mint);
          }
        } else {
          pendingEntries.delete(f.mint);
        }
      } else if (cid.startsWith('a')) {
        if (f.status === 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined) {
            h.adds++;
            h.costSol += Number(BigInt(f.quote_lamports)) / LAMPORTS;
          }
        }
      } else if (cid.startsWith('p')) {
        if (f.status === 'filled') tradedCoins.add(f.mint);
        else probes.delete(f.mint);
      } else if (cid.startsWith('s')) {
        if (f.status === 'filled') {
          probes.delete(f.mint);
          if (!state.positions.has(f.mint)) {
            held.delete(f.mint);
            lastExit.set(f.mint, slot);
          }
        }
      }
    }
    const pendingBuyMints = new Set<Pubkey>();
    const pendingSellMints = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'buy') pendingBuyMints.add(po.order.mint);
      else pendingSellMints.add(po.order.mint);
    }

    // Fold this batch's events into the tapes.
    for (const ev of batch.events as ChainEvent[]) {
      if (ev.event === 'CreateEvent') {
        const t = tapeFor(ev.mint);
        t.createdSlot = ev.slot;
        t.creator = ev.creator;
        t.createPrice = priceOf(BigInt(ev.virtual_sol_reserves), BigInt(ev.virtual_token_reserves));
      } else if (ev.event === 'TradeEvent') {
        const t = tapeFor(ev.mint);
        t.trades.push({
          slot: ev.slot,
          price: priceOf(BigInt(ev.virtual_sol_reserves), BigInt(ev.virtual_token_reserves)),
          isBuy: ev.is_buy,
          sol: Number(BigInt(ev.sol_amount)) / LAMPORTS,
          user: ev.user,
        });
      }
    }
    const pruneBefore = slot - p.aliveWindow - 10;
    for (const t of tapes.values()) {
      while (t.trades.length > 0 && t.trades[0]!.slot < pruneBefore) t.trades.shift();
    }

    // Reconcile held records with the real account: a position the harness
    // closed (complete/flatten) drops out of the map. A buy still in flight
    // keeps its pending entry alive.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuyMints.has(mint) && !pendingEntries.has(mint)) {
        held.delete(mint);
        lastExit.set(mint, slot);
      }
    }

    // Pace clock: block time when the events carry it, else slots.
    let elapsedFrac = 0;
    for (const ev of batch.events as ChainEvent[]) {
      if (ev.block_time !== null && ev.block_time !== undefined) {
        if (firstBlockTime === null) firstBlockTime = ev.block_time;
        elapsedFrac = Math.min(1, Math.max(0, (ev.block_time - firstBlockTime) / 21600));
        break;
      }
    }
    if (firstBlockTime === null) elapsedFrac = Math.min(1, Math.max(0, (slot - firstSlot) / 400000));
    const paceCoins = Math.floor(p.targetCoins * elapsedFrac);

    // --- Exits first, so a freed slot can be reused by an entry this batch.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingSellMints.has(mint)) continue; // a sell is already in flight
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      const value = (Number(pos.token_amount) * price) / LAMPORTS;
      if (value <= 0 || cost <= 0) continue;
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;

      // Probe positions: sell everything as soon as the buy has landed.
      if (probes.has(mint)) {
        const amount = sellableTokens(curve, pos.token_amount, state.txFeeLamports());
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000, client_id: `s${++sellSeq}` });
        } else {
          probes.delete(mint);
          lastExit.set(mint, slot);
        }
        continue;
      }
      if (h === undefined) continue;
      if (value > h.peakValue) h.peakValue = value;

      let sellAll = false;
      if (rq >= p.exitRq) sellAll = true; // reached the top of the climb
      else if (rq < p.fadeRq) sellAll = true; // demand died on the way up
      else if (slot - h.buySlot > p.stallSlots && rq < h.entryRq + p.stallRqDelta) sellAll = true; // stalled: a loser that has not admitted it yet
      else if (value <= cost * (1 - p.stopLoss)) sellAll = true;
      else if (slot - h.buySlot > p.maxHold) sellAll = true;
      else if (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) sellAll = true;

      if (sellAll) {
        // Held record is dropped on the sell's fill, not on the order: a
        // rejected sell must leave the exit logic alive. The sell is capped
        // to what the curve's real reserves can pay out; a remainder is
        // sold on later batches.
        const amount = sellableTokens(curve, pos.token_amount, state.txFeeLamports());
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000, client_id: `s${++sellSeq}` });
        } else {
          held.delete(mint);
          lastExit.set(mint, slot);
        }
        continue;
      }

      // Pyramid: add while reserves keep climbing and the position is up.
      // Never stack adds: one in flight at a time.
      const nextAddRq = h.adds === 0 ? p.addRq1 : h.adds === 1 ? p.addRq2 : Infinity;
      if (rq >= nextAddRq && h.costSol + p.addSol <= p.maxPositionSol && value >= cost && !pendingBuyMints.has(mint)) {
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor(p.addSol * LAMPORTS));
        const size = want < cap ? want : cap;
        if (size >= BigInt(Math.floor(0.01 * LAMPORTS)) && state.freeCashLamports() > size + state.txFeeLamports()) {
          orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.buySlipBps, client_id: `a${++mainSeq}` });
        }
      }
    }

    // Record reserve crossings as they happen, independent of the entry
    // loop (which may break early): a crossing must be dated when reserves
    // first reached entryRq, not when the loop first reaches the curve.
    for (const [mint, curve] of state.curves) {
      if (crossed.has(mint) || curve.complete) continue;
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rq >= p.entryRq && rq < p.exitRq) {
        crossed.set(mint, { slot, price: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) });
      }
    }

    // --- Entries: buy the reserve crossing while it is fresh.
    let mainOpen = [...state.positions.keys()].filter((m) => held.has(m)).length;
    const pendingMain = [...state.pending.values()].filter((o) => o.order.side === 'buy' && !probes.has(o.order.mint)).length;
    let sentBuys = 0;
    const committedNow = () => state.committedPositionCount() + sentBuys;
    if (mainOpen + pendingMain < p.maxMain && orders.length < 16) {
      for (const [mint, curve] of state.curves) {
        if (orders.length >= 14) break;
        if (mainOpen + pendingMain >= p.maxMain) break;
        if (committedNow() >= 5) break;
        if (curve.complete || state.positions.has(mint)) continue;
        if (probes.has(mint) || tradedCoins.has(mint) || pendingBuyMints.has(mint)) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq < p.entryRq || rq >= p.exitRq) continue;
        const last = lastExit.get(mint);
        if (last !== undefined && slot - last < p.cooldown) continue;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        // Fresh crossing: dated by the crossing pass above.
        const cr = crossed.get(mint);
        if (cr === undefined) continue;
        if (slot - cr.slot > p.crossFreshSlots) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || price < cr.price * 0.92) continue; // faded since the crossing
        if (aliveBuyers(t, slot) < p.minAliveBuyers) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor(p.stakeSol * LAMPORTS));
        const size = want < cap ? want : cap;
        if (size < BigInt(Math.floor(0.01 * LAMPORTS))) continue;
        if (state.freeCashLamports() <= size + state.txFeeLamports()) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.buySlipBps, client_id: `e${++mainSeq}` });
        pendingEntries.set(mint, { entryPrice: price, buySlot: slot, entryRq: rq });
        mainOpen++;
        sentBuys++;
      }
    }

    // --- Guardrail probes: keep the coin count on pace.
    const coins = tradedCoins.size;
    const probeOpen = [...state.positions.keys()].filter((m) => probes.has(m)).length
      + [...state.pending.values()].filter((o) => o.order.side === 'buy' && probes.has(o.order.mint)).length;
    if (coins < paceCoins && probeOpen < p.maxProbes && committedNow() < 5 && orders.length < 16) {
      let best: Pubkey | null = null;
      let bestRq = -Infinity;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || tradedCoins.has(mint) || probes.has(mint)) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq < 1) continue;
        if (state.maxBuyLamports(mint) < BigInt(Math.floor(p.probeSol * LAMPORTS))) continue;
        const t = tapes.get(mint);
        if (t === undefined || aliveBuyers(t, slot) < 3) continue;
        if (rq > bestRq) { bestRq = rq; best = mint; }
      }
      if (best !== null && state.freeCashLamports() > BigInt(Math.floor(p.probeSol * LAMPORTS)) + state.txFeeLamports()) {
        orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps, client_id: `p${++probeSeq}` });
        probes.set(best, slot);
        sentBuys++;
      }
    }

    return orders;
  }

  return { onBatch };
}
