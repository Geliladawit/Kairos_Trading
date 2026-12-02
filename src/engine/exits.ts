import {
  NormalizedBook,
  attemptFloorCents,
  bestYesBid,
  grossSellProceeds,
} from "./book.js";
import {
  activeBuyReservations,
  activeSellIntents,
  positionFor,
  releaseExposureProportional,
  verifiedOwnedQty,
} from "./ledger.js";
import { EngineState, PROFILE, Position } from "./types.js";

export function bookFromLevels(yesBids: { priceCents: number; qty: number }[], noBids: { priceCents: number; qty: number }[]): NormalizedBook {
  return {
    yesBids: [...yesBids].sort((a, b) => b.priceCents - a.priceCents),
    noBids: [...noBids].sort((a, b) => b.priceCents - a.priceCents),
  };
}

/** Entry reference proceeds for q contracts from the frozen pre-submission
 *  book. Same conservative depth convention as current B(q). */
export function entryProceedsFor(p: Position, qty: number): number {
  if (!p.entryBook) return 0;
  const book = bookFromLevels(p.entryBook[0]!, p.entryBook[1]!);
  return grossSellProceeds(book, qty);
}

/** Current full-quantity liquidation proceeds from a fresh book. */
export function currentProceedsFor(book: NormalizedBook, qty: number): number {
  return grossSellProceeds(book, qty);
}

/**
 * Evaluate the fixed stop for one contract against a fresh book.
 * Returns true when the stop latched on this evaluation.
 * Stale/missing books must not reach here (caller checks freshness).
 */
export function evaluateStop(
  state: EngineState,
  contractId: string,
  book: NormalizedBook,
  nowMs: number,
): boolean {
  const p = positionFor(state, contractId);
  if (!p || p.qty <= 0) return false;
  if (p.exit !== "NONE" && p.exit !== "EXIT_PENDING" && p.exit !== "EXIT_BLOCKED") return false;

  const qty = p.qty;
  const cur = currentProceedsFor(book, qty);
  const entry = entryProceedsFor(p, qty);

  if (p.exit === "NONE") {
    // Trigger strictly below; equality does not fire. Entry fees excluded.
    if (entry > 0 && cur < entry) {
      p.exit = "EXIT_PENDING";
      p.stopLatchedAtMs = nowMs;
      p.stopThresholdProceeds = entry;
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Try to dispatch one exit sell attempt for a latched position.
 * Caller guarantees: fresh book, mode permits sells, admission lock held.
 * Returns a SellIntent dispatch descriptor or null with reason recorded.
 */
export function planSellAttempt(
  state: EngineState,
  contractId: string,
  book: NormalizedBook,
  nowMs: number,
): { qty: number; limitPriceCents: number } | { blocked: string } {
  const p = positionFor(state, contractId);
  if (!p || p.qty <= 0) return { blocked: "NO_POSITION" };
  if (p.exit !== "EXIT_PENDING" && p.exit !== "EXIT_BLOCKED") return { blocked: "NOT_LATCHED" };
  if (p.pendingSellOrderId) return { blocked: "SELL_IN_FLIGHT" };
  if (nowMs < p.nextSellAttemptAtMs) return { blocked: "RETRY_BACKOFF" };
  if (activeSellIntents(state, contractId).length > 0) return { blocked: "SELL_UNRESOLVED" };
  // Never sell against an unresolved buy on the same contract.
  if (activeBuyReservations(state, contractId).length > 0) return { blocked: "BUY_UNRESOLVED" };

  const bestBid = bestYesBid(book);
  if (bestBid == null) {
    p.exit = "EXIT_BLOCKED";
    return { blocked: "NO_BIDS" };
  }
  const limit = attemptFloorCents(bestBid);
  const qty = Math.min(p.qty, verifiedOwnedQty(state, contractId));
  if (qty <= 0) return { blocked: "NO_OWNED" };
  return { qty, limitPriceCents: limit };
}

/** After a terminal/reconciled sell outcome with qty remaining, arm the
 *  two-second simulated retry delay. */
export function scheduleSellRetry(p: Position, fromMs: number) {
  p.nextSellAttemptAtMs = fromMs + PROFILE.sellRetryDelayMs;
}

/** Close out a fully exited position. */
export function closePosition(state: EngineState, contractId: string, nowMs: number) {
  const p = positionFor(state, contractId);
  if (!p) return;
  p.qty = 0;
  p.exit = "CLOSED";
  p.closedAtMs = nowMs;
  p.pendingSellOrderId = null;
}
