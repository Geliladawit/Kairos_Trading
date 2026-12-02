import {
  BuyIntent,
  DayBaseline,
  EngineState,
  PROFILE,
  Position,
  SellIntent,
} from "./types.js";
import { utcDayKey } from "./clock.js";

// ---------- Daily buckets ----------

export function ensureDay(state: EngineState, dayKey: string) {
  if (!state.daily[dayKey]) {
    state.daily[dayKey] = { dayKey, grossBuyDebitsCents: 0, filledBuyOrderIds: [] };
  }
  return state.daily[dayKey]!;
}

export function filledBuyOrderIdsForDay(state: EngineState, dayKey: string): Set<string> {
  return new Set(state.daily[dayKey]?.filledBuyOrderIds ?? []);
}

export function filledBuysOn(state: EngineState, dayKey: string): number {
  return state.daily[dayKey]?.filledBuyOrderIds.length ?? 0;
}

// Dated fill debit: purchase cost + entry fee attributed to the fill's exec day.
export function recordBuyDebit(state: EngineState, dayKey: string, cents: number) {
  ensureDay(state, dayKey).grossBuyDebitsCents += cents;
}

export function countFilledBuy(state: EngineState, dayKey: string, orderId: string): boolean {
  const bucket = ensureDay(state, dayKey);
  if (bucket.filledBuyOrderIds.includes(orderId)) return false;
  bucket.filledBuyOrderIds.push(orderId);
  return true;
}

// ---------- Cash & reservations ----------

export function activeBuyReservations(state: EngineState, contractId?: string): BuyIntent[] {
  return Object.values(state.buyIntents).filter(
    (b) =>
      (b.status === "PENDING" || b.status === "PARTIAL" || b.status === "UNKNOWN") &&
      (contractId == null || b.contractId === contractId),
  );
}

export function reservedCashCents(state: EngineState): number {
  return activeBuyReservations(state).reduce((s, b) => s + b.reservedCashCents, 0);
}

export function freeCashCents(state: EngineState): number {
  return state.cashCents - reservedCashCents(state);
}

export function pendingEntrySlots(state: EngineState): number {
  return activeBuyReservations(state).filter((b) => b.reservedSlot).length;
}

// ---------- Positions & exposure ----------

export function openPositions(state: EngineState): Position[] {
  return Object.values(state.positions).filter((p) => p.qty > 0 || p.exit !== "CLOSED");
}

export function activeContractSlots(state: EngineState): number {
  const ids = new Set<string>();
  for (const p of Object.values(state.positions)) {
    if (p.qty > 0 || p.exit !== "CLOSED" || p.pendingSellOrderId) ids.add(p.contractId);
  }
  for (const b of activeBuyReservations(state)) ids.add(b.contractId);
  return ids.size;
}

/** Exposure = remaining entry cost+fees of owned positions + the unresolved
 *  allowance of pending/unknown buys. A partial fill is owned cost plus the
 *  leftover reservation, never the original maximum stacked on the fill. */
export function exposureCents(state: EngineState): { total: number; perGame: Map<string, number> } {
  const perGame = new Map<string, number>();
  let total = 0;
  for (const p of Object.values(state.positions)) {
    if (p.qty <= 0) continue;
    total += p.costCents;
    perGame.set(p.gameId, (perGame.get(p.gameId) ?? 0) + p.costCents);
  }
  for (const b of activeBuyReservations(state)) {
    total += b.reservedCashCents;
    perGame.set(b.gameId, (perGame.get(b.gameId) ?? 0) + b.reservedCashCents);
  }
  return { total, perGame };
}

// ---------- Day baseline / frozen limits ----------

export function baselineFor(state: EngineState, dayKey: string): DayBaseline | null {
  return state.baselines[dayKey] ?? null;
}

export function ensureCurrentDay(state: EngineState, nowMs: number): string {
  const dayKey = utcDayKey(nowMs);
  state.currentDayKey = dayKey;
  return dayKey;
}

export function maxBuyDebitFor(baseline: DayBaseline): number {
  return Math.floor(baseline.D_cents * PROFILE.maxBuyDebitPctOfD);
}

export function lossHaltThresholdFor(baseline: DayBaseline): number {
  return Math.floor(baseline.E0_cents * PROFILE.lossHaltPctOfE0);
}

export function totalExposureCapFor(baseline: DayBaseline): number {
  return Math.floor(baseline.E0_cents * PROFILE.totalExposurePctOfE0);
}

export function perGameExposureCapFor(baseline: DayBaseline): number {
  return Math.floor(baseline.E0_cents * PROFILE.perGameExposurePctOfE0);
}

/** daily loss = max(0, E0 + F - C - L). Null when baseline or L is missing. */
export function dailyLossCents(state: EngineState, baseline: DayBaseline | null): number | null {
  if (!baseline || state.liquidationValueCents == null) return null;
  const F = baseline.externalFlowsCents;
  const loss = baseline.E0_cents + F - state.cashCents - state.liquidationValueCents;
  return Math.max(0, loss);
}

export function riskHaltActive(state: EngineState): boolean {
  return state.riskHalted;
}

// ---------- Position helpers ----------

export function positionFor(state: EngineState, contractId: string): Position | undefined {
  return state.positions[contractId];
}

export function contractHasOpenActivity(state: EngineState, contractId: string): boolean {
  const p = state.positions[contractId];
  if (p && (p.qty > 0 || p.exit !== "CLOSED" || p.pendingSellOrderId)) return true;
  return activeBuyReservations(state).some((b) => b.contractId === contractId);
}

export function verifiedOwnedQty(state: EngineState, contractId: string): number {
  return state.positions[contractId]?.qty ?? 0;
}

/** Proportional release of remaining entry cost+fees after a verified sale
 *  of sellQty out of qtyBefore contracts. */
export function releaseExposureProportional(p: Position, sellQty: number, qtyBefore: number) {
  if (qtyBefore <= 0 || sellQty <= 0) return;
  const release = Math.floor((p.costCents * sellQty) / qtyBefore);
  p.costCents = Math.max(0, p.costCents - release);
}

// ---------- Sell intents ----------

export function activeSellIntents(state: EngineState, contractId?: string): SellIntent[] {
  return Object.values(state.sellIntents).filter(
    (s) =>
      (s.status === "PENDING" || s.status === "PARTIAL" || s.status === "UNKNOWN") &&
      (contractId == null || s.contractId === contractId),
  );
}
