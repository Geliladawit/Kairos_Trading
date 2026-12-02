// Types-only mirror of src/engine/types.ts snapshot shapes, kept dependency-free
// so the UI bundle never pulls in engine runtime code.

export type Mode = "LIVE" | "EXIT_ONLY" | "OFF" | "DEMO" | "STOPPING";
export type SignalPhase = "IDLE" | "ARMED" | "CONSUMED" | "COOLDOWN" | "RESOLVED";
export type ExitState = "NONE" | "EXIT_PENDING" | "EXIT_UNKNOWN" | "EXIT_BLOCKED" | "CLOSED";

export interface ContractSnapshot {
  ticker: string;
  gameId: string | null;
  phase: SignalPhase;
  armedLowPriceCents: number | null;
  cooldownUntilMs: number | null;
  skipReason: string | null;
  lastTradePriceCents: number | null;
  exit: ExitState;
  qty: number;
  stopReferenceCents: number | null;
}

export interface AuditEntry {
  atMs: number;
  kind: string;
  detail: Record<string, unknown>;
}

export interface EngineSnapshot {
  mode: Mode;
  recoveryPending: boolean;
  riskHalted: boolean;
  riskHaltReason: string | null;
  cashCents: number;
  reservedCashCents: number;
  freeCashCents: number;
  liquidationValueCents: number | null;
  dailyLossCents: number | null;
  lossHaltThresholdCents: number | null;
  D_cents: number | null;
  E0_cents: number | null;
  maxBuyDebitCents: number | null;
  filledBuysToday: number;
  filledBuysLimit: number;
  pendingEntrySlots: number;
  activeContractSlots: number;
  contractSlotLimit: number;
  grossBuyDebitsTodayCents: number;
  totalExposureCents: number;
  totalExposureCapCents: number | null;
  entryBlockReasons: string[];
  contracts: ContractSnapshot[];
  positions: {
    ticker: string;
    qty: number;
    exit: ExitState;
    stopReferenceCents: number | null;
    pendingSell: boolean;
  }[];
  auditTail: AuditEntry[];
}
