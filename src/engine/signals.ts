import {
  ContractSignal,
  EngineState,
  PROFILE,
  TradeEvent,
} from "./types.js";

const SEEN_ID_CAP = 512;

export function signalFor(state: EngineState, ticker: string): ContractSignal {
  let sig = state.contracts[ticker];
  if (!sig) {
    sig = {
      phase: "IDLE",
      armedLowPriceCents: null,
      armedAtMs: null,
      armExpiresAtMs: null,
      lastTradePriceCents: null,
      lastTradeSeq: 0,
      lastTradeId: null,
      cooldownUntilMs: null,
      consumedAtMs: null,
      skipReason: null,
      seenTradeIds: [],
      lastBookSeq: 0,
      lastBookId: null,
    };
    state.contracts[ticker] = sig;
  }
  return sig;
}

export type TradeSignalResult =
  | { kind: "DUPLICATE" }
  | { kind: "OUT_OF_ORDER" }
  | { kind: "ARMED" | "RENEWED"; expiresAtMs: number }
  | { kind: "CROSSED"; crossedAtMs: number }
  | { kind: "COOLDOWN" }
  | { kind: "CONSUMED_PENDING" }
  | { kind: "UPDATED" } // ordinary trade, no arm/cross
  | { kind: "EXPIRED" };

function rememberId(sig: ContractSignal, id: string) {
  sig.seenTradeIds.push(id);
  if (sig.seenTradeIds.length > SEEN_ID_CAP) {
    sig.seenTradeIds.splice(0, sig.seenTradeIds.length - SEEN_ID_CAP);
  }
}

/** Lazily expire arm/cooldown. Arm expiry is measured on event execution
 *  time (pass eventMs); cooldown on local clock time (nowMs). */
export function refreshSignalTiming(sig: ContractSignal, nowMs: number, eventMs?: number) {
  const armRef = eventMs ?? nowMs;
  if (sig.phase === "ARMED" && sig.armExpiresAtMs != null && armRef > sig.armExpiresAtMs) {
    sig.phase = "IDLE";
    sig.armedLowPriceCents = null;
    sig.armExpiresAtMs = null;
  }
  if (sig.phase === "COOLDOWN" && sig.cooldownUntilMs != null && nowMs >= sig.cooldownUntilMs) {
    sig.phase = "IDLE";
    sig.cooldownUntilMs = null;
  }
}

/**
 * Process a fresh, timed, deduplicated trade event against the entry signal
 * lifecycle. Crossing uses the trade's execution time for window validity.
 */
export function processTradeSignal(
  state: EngineState,
  ev: TradeEvent,
  nowMs: number,
): TradeSignalResult {
  const sig = signalFor(state, ev.ticker);
  refreshSignalTiming(sig, nowMs, ev.executedAtMs);

  if (sig.seenTradeIds.includes(ev.id) || (sig.lastTradeSeq > 0 && ev.seq <= sig.lastTradeSeq)) {
    return { kind: "DUPLICATE" };
  }

  const prevPrice = sig.lastTradePriceCents;
  const curr = ev.priceCents;
  let result: TradeSignalResult = { kind: "UPDATED" };

  // Crossing: previous observed trade below 80c, current at/above 80c,
  // signal armed, and crossing executed at or before arm expiry.
  const crossed =
    sig.phase === "ARMED" &&
    prevPrice != null &&
    prevPrice < PROFILE.entryCrossCents &&
    curr >= PROFILE.entryCrossCents &&
    sig.armExpiresAtMs != null &&
    ev.executedAtMs <= sig.armExpiresAtMs;

  if (crossed) {
    sig.phase = "CONSUMED";
    sig.consumedAtMs = ev.executedAtMs;
    sig.skipReason = null;
    result = { kind: "CROSSED", crossedAtMs: ev.executedAtMs };
  } else if (
    curr <= PROFILE.entryLowCents &&
    (sig.phase === "IDLE" || sig.phase === "ARMED")
  ) {
    // Arm or renew while eligible. Expiry is 60s from this low's exec time.
    const expires = ev.executedAtMs + PROFILE.armWindowMs;
    const wasArmed = sig.phase === "ARMED";
    sig.phase = "ARMED";
    sig.armedLowPriceCents = curr;
    sig.armedAtMs = ev.executedAtMs;
    sig.armExpiresAtMs = expires;
    result = { kind: wasArmed ? "RENEWED" : "ARMED", expiresAtMs: expires };
  } else if (sig.phase === "COOLDOWN") {
    result = { kind: "COOLDOWN" };
  } else if (sig.phase === "CONSUMED") {
    result = { kind: "CONSUMED_PENDING" };
  }

  sig.lastTradePriceCents = curr;
  sig.lastTradeSeq = ev.seq;
  sig.lastTradeId = ev.id;
  rememberId(sig, ev.id);
  return result;
}

/** Begin the 60s cooldown. Called by the engine on skip, confirmed terminal
 *  unsuccessful attempt, or position close. */
export function startCooldown(state: EngineState, ticker: string, fromMs: number) {
  const sig = signalFor(state, ticker);
  sig.phase = "COOLDOWN";
  sig.cooldownUntilMs = fromMs + PROFILE.cooldownMs;
  sig.armedLowPriceCents = null;
  sig.armExpiresAtMs = null;
}

/** Reset to IDLE after resolution paths that bypass cooldown bookkeeping. */
export function resetSignal(state: EngineState, ticker: string) {
  const sig = signalFor(state, ticker);
  sig.phase = "IDLE";
  sig.armedLowPriceCents = null;
  sig.armedAtMs = null;
  sig.armExpiresAtMs = null;
  sig.cooldownUntilMs = null;
  sig.consumedAtMs = null;
  sig.skipReason = null;
}

export function recordSkip(state: EngineState, ticker: string, reason: string) {
  signalFor(state, ticker).skipReason = reason;
}

/** Book stream dedup/ordering. Returns false for duplicates or regressions. */
export function acceptBookSeq(sig: ContractSignal, seq: number, id: string): boolean {
  if (sig.lastBookId === id || (sig.lastBookSeq > 0 && seq <= sig.lastBookSeq)) return false;
  sig.lastBookSeq = seq;
  sig.lastBookId = id;
  return true;
}
