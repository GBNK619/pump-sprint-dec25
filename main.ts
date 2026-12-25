// pump-sprint-dec25 — paper-only selective-momentum bot for make.fun's
// Pump.fun 6H Paper Sprint (Dec 24 Alpha), harness pumpfun-replay/v2.
//
// Paper money only: no keys, no funds, no network. Deterministic — the
// event stream and harness state are the only inputs (no clock/random/env).
//
// "Real quote" discipline: every liquidity and flow decision uses the
// curve's REAL quote reserves and each trade's actual quote_amount (real
// SOL that moved), never the virtual reserves that start near 30 SOL on a
// fresh curve and would make any liquidity filter meaningless. Orders are
// sized as a small fraction of real quote reserves so the harness fill
// (bonding-curve quote, 2-slot latency, ~1.25% fees) is never a fantasy
// mid-price fill; slippage caps reject entries the curve has run away from.
//
// v2 (after v1 grade-local timed out at 600s on the 128k-event dev set):
// candidate evaluation is event-driven — only mints that traded in the
// current batch are scored, stale ledgers are pruned, and no full-universe
// scan or sort happens per batch. Entry filters loosened slightly so the
// >=20 distinct-coin guardrail is comfortably reachable in a 6h window.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";

const CFG = {
  minAgeSlots: 45,
  maxAgeSlots: 2400,
  // Real quote reserves band (SOL actually committed by traders).
  minRealQuoteSol: 2.0,
  maxRealQuoteSol: 25,
  minBuys: 12,
  minUniqueBuyers: 8,
  lifetimeBuySellRatio: 2.2,
  maxSingleBuyerShareBps: 3500,
  // Recency: flow inside the last `windowSlots` must still be buy-led —
  // a curve that pumped earlier and is now sold into is a rug pattern.
  windowSlots: 300,
  minWindowBuys: 4,
  windowBuySellRatio: 1.8,
  minRunUp: 0.15,
  maxRunUp: 1.2,
  maxPullbackFromPeak: 0.18,
  // Sizing: 0.6% of real quote reserves, clamped [0.011, 0.025] SOL,
  // always under the harness 1%-of-real-reserve order cap.
  stakeBpsOfRealQuote: 60,
  minStakeLamports: (LAMPORTS_PER_SOL * 11n) / 1000n,
  maxStakeLamports: (LAMPORTS_PER_SOL * 25n) / 1000n,
  maxConcurrentPositions: 5,
  maxTotalBuys: 70,
  buySlippageBps: 800,
  // Drawdown brake: equity (cash + position cost) this far below peak
  // stops new entries; exits keep running.
  equityBrakeDrawdown: 0.06,
  takeProfitGain: 0.28,
  stopLossGain: -0.12,
  trailingArmGain: 0.18,
  trailingDrawdown: 0.09,
  maxHoldSlots: 1200,
  minRealQuoteSolToHold: 1.0,
  sellSlippageBps: 2000,
} as const;

type Order =
  | { side: "buy"; mint: string; quote_lamports: bigint; max_slippage_bps: number }
  | { side: "sell"; mint: string; token_amount: bigint; max_slippage_bps: number };

interface RecentTrade { slot: number; isBuy: boolean; quote: bigint }

interface Ledger {
  createdSlot: number;
  creator: string;
  buys: number;
  uniqueBuyers: Set<string>;
  buyQuote: bigint;
  sellQuote: bigint;
  volumeByBuyer: Map<string, bigint>;
  largestBuyer: bigint;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  creatorSold: boolean;
  bought: boolean;
  recent: RecentTrade[];
}

interface Anchor { entryPrice: number; entrySlot: number; peakPrice: number }

const ledgers = new Map<string, Ledger>();
const anchors = new Map<string, Anchor>();
let totalBuys = 0;
let peakEquityLamports = 0n;
let lastPruneSlot = -1;

const priceOf = (vq: bigint, vt: bigint): number =>
  vt > 0n && vq > 0n ? Number(vq) / Number(vt) : 0;
const sol = (l: bigint): number => Number(l) / Number(LAMPORTS_PER_SOL);
const minB = (a: bigint, b: bigint): bigint => (a < b ? a : b);
function amt(v: unknown): bigint {
  try { const p = BigInt(v as string); return p > 0n ? p : 0n; } catch { return 0n; }
}

function ledgerFor(mint: string, slot: number, creator: string): Ledger {
  let l = ledgers.get(mint);
  if (!l) {
    l = {
      createdSlot: slot, creator, buys: 0, uniqueBuyers: new Set(),
      buyQuote: 0n, sellQuote: 0n, volumeByBuyer: new Map(), largestBuyer: 0n,
      firstPrice: 0, lastPrice: 0, peakPrice: 0, creatorSold: false,
      bought: false, recent: [],
    };
    ledgers.set(mint, l);
  }
  return l;
}

function observe(l: Ledger, price: number): void {
  if (price <= 0) return;
  if (l.firstPrice === 0) l.firstPrice = price;
  l.lastPrice = price;
  if (price > l.peakPrice) l.peakPrice = price;
}

/** Fold events; return held mints whose creator just sold + traded mints. */
function fold(state: any, events: any[]): { dumped: Set<string>; traded: string[] } {
  const dumped = new Set<string>();
  const tradedSet = new Set<string>();
  for (const ev of events) {
    if (!ev || typeof ev.mint !== "string") continue;
    if (typeof ev.is_buy === "boolean") {
      const l = ledgerFor(ev.mint, ev.slot ?? state.slot, ev.creator ?? "");
      if (!l.creator && typeof ev.creator === "string") l.creator = ev.creator;
      const quote = amt(ev.quote_amount); // real SOL that actually moved
      const slot = typeof ev.slot === "number" ? ev.slot : state.slot;
      l.recent.push({ slot, isBuy: ev.is_buy, quote });
      if (l.recent.length > 300) l.recent.splice(0, l.recent.length - 300);
      if (ev.is_buy) {
        l.buys += 1;
        l.uniqueBuyers.add(ev.user);
        l.buyQuote += quote;
        const t = (l.volumeByBuyer.get(ev.user) ?? 0n) + quote;
        l.volumeByBuyer.set(ev.user, t);
        if (t > l.largestBuyer) l.largestBuyer = t;
        tradedSet.add(ev.mint);
      } else {
        l.sellQuote += quote;
        if (l.creator !== "" && ev.user === l.creator) {
          l.creatorSold = true;
          if (state.positions.has(ev.mint)) dumped.add(ev.mint);
        }
      }
      observe(l, priceOf(amt(ev.virtual_quote_reserves), amt(ev.virtual_token_reserves)));
    } else if (typeof ev.creator === "string" && typeof ev.user === "string") {
      const l = ledgerFor(ev.mint, ev.slot ?? state.slot, ev.creator);
      l.createdSlot = ev.slot ?? l.createdSlot;
      l.creator = ev.creator;
    }
  }
  // Prune stale, never-bought ledgers occasionally to bound memory/time.
  if (state.slot - lastPruneSlot >= 2000) {
    lastPruneSlot = state.slot;
    for (const [mint, l] of ledgers) {
      if (!l.bought && state.slot - l.createdSlot > CFG.maxAgeSlots + 500 &&
          !state.positions.has(mint)) ledgers.delete(mint);
    }
  }
  return { dumped, traded: [...tradedSet] };
}

function windowFlow(l: Ledger, nowSlot: number): { buys: number; buyQ: bigint; sellQ: bigint } {
  let buys = 0, buyQ = 0n, sellQ = 0n;
  for (let i = l.recent.length - 1; i >= 0; i--) {
    const t = l.recent[i];
    if (nowSlot - t.slot > CFG.windowSlots) break;
    if (t.isBuy) { buys += 1; buyQ += t.quote; } else sellQ += t.quote;
  }
  return { buys, buyQ, sellQ };
}

function collectSells(state: any, dumped: Set<string>, budget: number): Order[] {
  const out: Order[] = [];
  const selling = new Set<string>();
  for (const p of (state.pending as Map<string, any>).values()) {
    if (p?.order?.side === "sell") selling.add(p.order.mint);
  }
  for (const [mint, pos] of state.positions as Map<string, any>) {
    if (out.length >= budget) break;
    if (selling.has(mint) || !pos || pos.token_amount <= 0n) continue;
    const curve = state.curves.get(mint);
    const price = curve
      ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
      : (ledgers.get(mint)?.lastPrice ?? 0);
    let a = anchors.get(mint);
    if (!a) { a = { entryPrice: price, entrySlot: state.slot, peakPrice: price }; anchors.set(mint, a); }
    if (price > a.peakPrice) a.peakPrice = price;
    const gain = a.entryPrice > 0 && price > 0 ? price / a.entryPrice - 1 : 0;
    const peakGain = a.entryPrice > 0 ? a.peakPrice / a.entryPrice - 1 : 0;
    const ddFromPeak = a.peakPrice > 0 ? 1 - price / a.peakPrice : 0;
    const realQ = curve ? sol(curve.real_quote_reserves) : null;
    const exit =
      dumped.has(mint) ||
      state.slot - a.entrySlot >= CFG.maxHoldSlots ||
      (realQ !== null && realQ < CFG.minRealQuoteSolToHold) ||
      gain >= CFG.takeProfitGain ||
      gain <= CFG.stopLossGain ||
      (peakGain >= CFG.trailingArmGain && ddFromPeak >= CFG.trailingDrawdown);
    if (!exit) continue;
    out.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: CFG.sellSlippageBps });
  }
  return out;
}

function entryStake(state: any, mint: string, l: Ledger): bigint | null {
  if (l.bought || l.creatorSold) return null;
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return null;
  const age = state.slot - l.createdSlot;
  if (age < CFG.minAgeSlots || age > CFG.maxAgeSlots) return null;
  const realQ = sol(curve.real_quote_reserves); // real quote, never virtual
  if (realQ < CFG.minRealQuoteSol || realQ > CFG.maxRealQuoteSol) return null;
  if (l.buys < CFG.minBuys || l.uniqueBuyers.size < CFG.minUniqueBuyers) return null;
  if (Number(l.buyQuote) < CFG.lifetimeBuySellRatio * Number(l.sellQuote)) return null;
  if (l.buyQuote > 0n && l.largestBuyer * 10000n > l.buyQuote * BigInt(CFG.maxSingleBuyerShareBps)) return null;
  const w = windowFlow(l, state.slot);
  if (w.buys < CFG.minWindowBuys) return null;
  if (Number(w.buyQ) < CFG.windowBuySellRatio * Number(w.sellQ)) return null;
  // Refresh price from authoritative curve reserves before judging run-up.
  observe(l, priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves));
  if (l.firstPrice <= 0 || l.lastPrice <= 0) return null;
  const runUp = l.lastPrice / l.firstPrice - 1;
  if (runUp < CFG.minRunUp || runUp > CFG.maxRunUp) return null;
  if (l.peakPrice > 0 && 1 - l.lastPrice / l.peakPrice > CFG.maxPullbackFromPeak) return null;
  const byRealQuote = (curve.real_quote_reserves * BigInt(CFG.stakeBpsOfRealQuote)) / 10000n;
  const spendable = state.freeCashLamports() - state.txFeeLamports();
  const stake = minB(CFG.maxStakeLamports, minB(byRealQuote, minB(state.maxBuyLamports(mint), spendable)));
  return stake >= CFG.minStakeLamports ? stake : null;
}

function collectBuys(state: any, traded: string[], budget: number): Order[] {
  const out: Order[] = [];
  const cap = Math.min(CFG.maxConcurrentPositions, state.hello.caps.max_open_positions);
  let committed: number = state.committedPositionCount();
  if (budget <= 0 || committed >= cap || totalBuys >= CFG.maxTotalBuys) return out;
  let equity: bigint = state.cash;
  for (const p of (state.positions as Map<string, any>).values()) equity += p.cost_lamports ?? 0n;
  if (equity > peakEquityLamports) peakEquityLamports = equity;
  if (peakEquityLamports > 0n &&
      Number(peakEquityLamports - equity) / Number(peakEquityLamports) > CFG.equityBrakeDrawdown) return out;
  // Only mints that just traded can newly qualify; deterministic order by
  // recent buy dominance, mint tie-break.
  const scored: { mint: string; l: Ledger; score: number }[] = [];
  for (const mint of traded) {
    const l = ledgers.get(mint);
    if (!l || l.bought || l.creatorSold) continue;
    const w = windowFlow(l, state.slot);
    scored.push({ mint, l, score: w.sellQ > 0n ? Number(w.buyQ) / Number(w.sellQ) : Number(w.buyQ) });
  }
  scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const { mint, l } of scored) {
    if (out.length >= budget || committed >= cap || totalBuys >= CFG.maxTotalBuys) break;
    const stake = entryStake(state, mint, l);
    if (stake === null) continue;
    out.push({ side: "buy", mint, quote_lamports: stake, max_slippage_bps: CFG.buySlippageBps });
    l.bought = true;
    totalBuys += 1;
    committed += 1;
    anchors.set(mint, { entryPrice: l.lastPrice, entrySlot: state.slot, peakPrice: l.lastPrice });
  }
  return out;
}

await runBot({
  onBatch(state: any, batch: any): Order[] {
    const maxOrders: number = state.hello.caps.max_orders_per_batch;
    if (!Number.isFinite(maxOrders) || maxOrders <= 0) return [];
    const { dumped, traded } = fold(state, batch?.events ?? []);
    const sells = collectSells(state, dumped, maxOrders);
    const buys = collectBuys(state, traded, maxOrders - sells.length);
    return [...sells, ...buys];
  },
});
