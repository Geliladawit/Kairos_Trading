import { EngineState, Mode, OperatorActionEvent, PROFILE } from "./types.js";
import { activeBuyReservations, activeSellIntents } from "./ledger.js";

export function modeAllowsBuys(mode: Mode): boolean {
  return mode === "LIVE" || mode === "DEMO";
}

export function modeAllowsNewSells(mode: Mode): boolean {
  return mode === "LIVE" || mode === "EXIT_ONLY" || mode === "DEMO";
}

/** Cancel/reconcile of existing orders only. OFF emits nothing. */
export function modeAllowsCancels(mode: Mode): boolean {
  return mode === "LIVE" || mode === "EXIT_ONLY" || mode === "STOPPING" || mode === "DEMO";
}

export function modeAllowsAnyWrite(mode: Mode): boolean {
  return mode !== "OFF";
}

export interface ModeResult {
  mode: Mode;
  changed: boolean;
  /** Order IDs the engine should request cancellation for. */
  cancelOrderIds: string[];
  note: string;
}

/**
 * Operator action transition table.
 * PAUSE: LIVE -> EXIT_ONLY (cancels pending buys); EXIT_ONLY idempotent;
 *        OFF/STOPPING unchanged; DEMO stays DEMO (cannot touch production).
 * STOP:  any mode -> STOPPING; only existing-order cancel/reconcile continues.
 * RESUME: clears recoveryPending; EXIT_ONLY -> LIVE; STOPPING -> OFF only when
 *        fully reconciled (no unresolved intents); OFF/DEMO unchanged.
 */
export function applyOperatorAction(
  state: EngineState,
  action: OperatorActionEvent["action"],
  nowMs: number,
): ModeResult {
  const cancelOrderIds: string[] = [];
  const unchanged = (note: string): ModeResult => ({
    mode: state.mode,
    changed: false,
    cancelOrderIds,
    note,
  });

  switch (action) {
    case "PAUSE": {
      if (state.mode === "LIVE") {
        state.mode = "EXIT_ONLY";
        for (const b of activeBuyReservations(state)) {
          if (b.status === "PENDING") cancelOrderIds.push(b.orderId);
        }
        return { mode: state.mode, changed: true, cancelOrderIds, note: "LIVE->EXIT_ONLY" };
      }
      if (state.mode === "EXIT_ONLY") return unchanged("already EXIT_ONLY");
      if (state.mode === "DEMO") return unchanged("demo pause is demo-local; production untouched");
      return unchanged(`PAUSE rejected from ${state.mode}`);
    }
    case "STOP": {
      if (state.mode === "STOPPING") return unchanged("already STOPPING");
      state.mode = "STOPPING";
      if (modeAllowsCancels(state.mode)) {
        for (const b of activeBuyReservations(state)) {
          if (b.status === "PENDING" || b.status === "PARTIAL" || b.status === "UNKNOWN")
            cancelOrderIds.push(b.orderId);
        }
        for (const s of activeSellIntents(state)) cancelOrderIds.push(s.orderId);
      }
      return { mode: state.mode, changed: true, cancelOrderIds, note: "->STOPPING" };
    }
    case "RESUME": {
      const wasRecovery = state.recoveryPending;
      state.recoveryPending = false;
      if (state.mode === "EXIT_ONLY" && !state.riskHalted) {
        state.mode = "LIVE";
        return {
          mode: state.mode,
          changed: true,
          cancelOrderIds,
          note: wasRecovery ? "recovery resume -> LIVE" : "EXIT_ONLY->LIVE",
        };
      }
      if (state.mode === "STOPPING") {
        const unresolved =
          activeBuyReservations(state).length + activeSellIntents(state).length;
        if (unresolved === 0) {
          state.mode = "OFF";
          return { mode: state.mode, changed: true, cancelOrderIds, note: "reconciled -> OFF" };
        }
        return unchanged("STOPPING persists until orders reconcile");
      }
      return {
        mode: state.mode,
        changed: wasRecovery,
        cancelOrderIds,
        note: wasRecovery ? "recovery cleared" : "resume no-op",
      };
    }
  }
}

/** Verified daily-loss breach: latch RISK_HALTED and demote LIVE to EXIT_ONLY.
 *  Never activates writes from OFF/DEMO; STOPPING unchanged. */
export function applyRiskHalt(state: EngineState, reason: string, nowMs: number): boolean {
  if (state.riskHalted) return false;
  state.riskHalted = true;
  state.riskHaltReason = reason;
  if (state.mode === "LIVE") state.mode = "EXIT_ONLY";
  return true;
}
