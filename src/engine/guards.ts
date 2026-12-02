import {
  NormalizedBook,
  attemptFloorCents,
  bestYesAsk,
  bestYesBid,
  buyDepthAtOrBelow,
  grossSellProceeds,
  sellDepthAtOrAbove,
} from "./book.js";
import { utcDayKey } from "./clock.js";
import {
  activeContractSlots,
  baselineFor,
  contractHasOpenActivity,
  dailyLossCents,
  exposureCents,
  filledBuysOn,
  freeCashCents,
  lossHaltThresholdFor,
  maxBuyDebitFor,
  pendingEntrySlots,
  perGameExposureCapFor,
  reservedCashCents,
  totalExposureCapFor,
} from "./ledger.js";
import { EngineState, PROFILE } from "./types.js";

export type GuardVerdict =
  | { submit: true; qty: number; maxDebitCents: number; limitPriceCents: number }
  | { submit: false; reason: string };

const COST_PER_CONTRACT_CENTS = PROFILE.buyCapCents + PROFILE.feeCentsPerContractPerSide; // 81c at cap

/**
 * Evaluate all entry guards for a consumed crossing. Pure check — the engine
 * calls this inside the admission lock and, on submit, reserves + dispatches
 * atomically. Returns the sized quantity or the first failing reason.
 */
export function evaluateEntry(
  state: EngineState,
  contractId: string,
  gameId: string | null,
  nowMs: number,
  book: NormalizedBook | null,
  bookFresh: boolean,
): GuardVerdict {
  const skip = (reason: string): GuardVerdict => ({ submit: false, reason });

  // --- mode / recovery / risk latches ---
  if (state.recoveryPending) return skip("RECOVERY_PENDING");
  if (state.riskHalted) return skip("RISK_HALTED");
  if (state.mode !== "LIVE" && state.mode !== "DEMO") return skip("MODE_" + state.mode);

  const dayKey = utcDayKey(nowMs);
  const baseline = baselineFor(state, dayKey);
  if (!baseline) return skip("NO_VALID_BASELINE");
  if (state.liquidationValueCents == null) return skip("DATA_HALT");
  const loss = dailyLossCents(state, baseline);
  if (loss != null && loss >= lossHaltThresholdFor(baseline)) return skip("RISK_HALTED");

  // --- contract-level blockers ---
  if (gameId == null) return skip("GAME_UNMAPPED");
  if (contractHasOpenActivity(state, contractId)) return skip("CONTRACT_BUSY");

  // --- book freshness & ask eligibility ---
  if (!book || !bookFresh) return skip("STALE_BOOK");
  const ask = bestYesAsk(book);
  if (ask == null) return skip("NO_ASK");
  if (ask > PROFILE.buyCapCents) return skip("ASK_ABOVE_CAP");
  const bestBid = bestYesBid(book);
  if (bestBid == null) return skip("NO_BIDS");

  // --- quota ---
  if (filledBuysOn(state, dayKey) + pendingEntrySlots(state) + 1 > PROFILE.maxFilledBuyOrdersPerDay) {
    return skip("ENTRY_LIMIT_REACHED");
  }
  // --- position slots (contract not already counted; CONTRACT_BUSY passed) ---
  if (activeContractSlots(state) + 1 > PROFILE.maxContractSlots) return skip("SLOTS_FULL");

  // --- sizing: largest whole-contract qty fitting all capital constraints ---
  const maxDebit = maxBuyDebitFor(baseline); // 1% of D
  const freeCash = freeCashCents(state);
  const gross = state.daily[dayKey]?.grossBuyDebitsCents ?? 0;
  const openReserved = reservedCashCents(state);
  const spendHeadroom = baseline.D_cents - gross - openReserved;
  const exp = exposureCents(state);
  const totalCap = totalExposureCapFor(baseline);
  const gameCap = perGameExposureCapFor(baseline);
  const gameExp = exp.perGame.get(gameId) ?? 0;

  const per = COST_PER_CONTRACT_CENTS;
  const byDebit = Math.floor(maxDebit / per);
  const byCash = Math.floor(Math.max(0, freeCash) / per);
  const bySpend = Math.floor(Math.max(0, spendHeadroom) / per);
  const byTotal = Math.floor(Math.max(0, totalCap - exp.total) / per);
  const byGame = Math.floor(Math.max(0, gameCap - gameExp) / per);
  const qty = Math.min(byDebit, byCash, bySpend, byTotal, byGame);
  if (qty < 1) {
    if (byTotal < 1 || byGame < 1) return skip("EXPOSURE_CAP");
    if (bySpend < 1) return skip("SPEND_CAP");
    return skip("INSUFFICIENT_FUNDS");
  }

  const debit = qty * COST_PER_CONTRACT_CENTS;

  // --- depth guards (planned qty, no resize-to-fit) ---
  if (buyDepthAtOrBelow(book, PROFILE.buyCapCents) < qty) return skip("DEPTH_INSUFFICIENT");
  const floor = attemptFloorCents(bestBid);
  if (sellDepthAtOrAbove(book, floor) < qty) return skip("DEPTH_INSUFFICIENT");
  if (grossSellProceeds(book, qty) <= 0) return skip("DEPTH_INSUFFICIENT");

  // --- atomic recheck of every admission constraint with the proposed debit ---
  if (filledBuysOn(state, dayKey) + pendingEntrySlots(state) + 1 > PROFILE.maxFilledBuyOrdersPerDay)
    return skip("ENTRY_LIMIT_REACHED");
  if (reservedCashCents(state) + debit > state.cashCents) return skip("INSUFFICIENT_FUNDS");
  if (gross + openReserved + debit > baseline.D_cents) return skip("SPEND_CAP");
  if (exp.total + debit > totalCap) return skip("EXPOSURE_CAP");
  if (gameExp + debit > gameCap) return skip("EXPOSURE_CAP");

  return { submit: true, qty, maxDebitCents: debit, limitPriceCents: PROFILE.buyCapCents };
}
