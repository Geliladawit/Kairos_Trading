// Shared domain types for the Kairos Scenario 1 mock engine.
// All money is integer cents. All times are integer epoch milliseconds
// from the injected clock. Prices are integer cents on a 1c grid, min 1c.

export type Mode = "LIVE" | "EXIT_ONLY" | "OFF" | "DEMO" | "STOPPING";

export type OrderSide = "BUY" | "SELL";

export type BuyStatus =
  | "PENDING" // reserved + dispatched, awaiting outcome
  | "PARTIAL" // at least one fill, order still open for remainder
  | "FILLED" // terminal, fully filled
  | "PARTIAL_TERMINAL" // terminal; filled part became position, remainder dead
  | "ZERO_FILL" // terminal, confirmed no execution
  | "UNKNOWN" // timeout/ambiguous; retains reservations, blocks re-entry
  | "CANCELLED"; // terminal, confirmed unused remainder released

export type SellStatus =
  | "PENDING"
  | "PARTIAL"
  | "FILLED"
  | "PARTIAL_TERMINAL"
  | "ZERO_FILL"
  | "UNKNOWN"
  | "CANCELLED";

export type ExitState =
  | "NONE" // holding, stop not triggered
  | "EXIT_PENDING" // stop latched, an exit intent is open
  | "EXIT_UNKNOWN" // last exit attempt unresolved
  | "EXIT_BLOCKED" // latched but cannot price (no bids / stale / suspended)
  | "CLOSED"; // position fully exited/settled

export type SignalPhase =
  | "IDLE"
  | "ARMED" // qualifying low observed, awaiting upward crossing
  | "CONSUMED" // crossing taken; entry attempt submitted or skipped, awaiting resolution
  | "COOLDOWN" // consumed/failed attempt; ignoring lows until expiry
  | "RESOLVED"; // position closed; cooldown handled separately

// ---------- Incoming event contract (assessment page 3) ----------

export interface TradeEvent {
  kind: "TRADE";
  id: string;
  ticker: string;
  gameId: string;
  seq: number;
  executedAtMs: number;
  receivedAtMs: number;
  priceCents: number;
}

export interface BookLevel {
  priceCents: number;
  qty: number;
}

export interface BookEvent {
  kind: "BOOK";
  id: string;
  ticker: string;
  seq: number;
  executedAtMs: number;
  receivedAtMs: number;
  yesBids: BookLevel[];
  noBids: BookLevel[];
}

export interface FillEvent {
  kind: "FILL";
  fillId: string;
  orderId: string;
  side: OrderSide;
  qty: number;
  priceCents: number;
  feeCents: number;
  executedAtMs: number;
  receivedAtMs: number;
}

export interface OrderOutcomeEvent {
  kind: "ORDER_OUTCOME";
  orderId: string;
  status: "TERMINAL" | "UNKNOWN";
  outcome?: "FILLED" | "PARTIAL" | "ZERO_FILL" | "CANCELLED";
  executedAtMs?: number;
  receivedAtMs: number;
}

export interface OperatorActionEvent {
  kind: "OPERATOR_ACTION";
  action: "PAUSE" | "STOP" | "RESUME";
  receivedAtMs: number;
}

/** Fixtures may supply a conservative net liquidation value L (cents). */
export interface MarkEvent {
  kind: "MARK";
  liquidationValueCents: number;
  externalFlowsCents?: number; // net approved external allocation delta (F)
  receivedAtMs: number;
}

export type EngineEvent =
  | TradeEvent
  | BookEvent
  | FillEvent
  | OrderOutcomeEvent
  | OperatorActionEvent
  | MarkEvent;

// ---------- Internal state ----------

export interface Position {
  contractId: string; // ticker
  gameId: string;
  qty: number; // verified bot-owned quantity
  costCents: number; // remaining entry cost basis incl. entry fees (exposure)
  totalBuyQty: number; // lifetime bought (audit)
  totalSellQty: number;
  exit: ExitState;
  /** Frozen pre-submission book used for B_entry(q). */
  entryBook: BookLevel[][] | null; // [yesBids, noBids]
  entryBookSeq: number;
  entryBookAtMs: number;
  /** Latched stop threshold S = B_entry(q) captured at trigger time. */
  stopThresholdProceeds: number | null;
  stopLatchedAtMs: number | null;
  /** Earliest ms a new sell attempt may dispatch after last terminal outcome. */
  nextSellAttemptAtMs: number;
  pendingSellOrderId: string | null;
  closedAtMs: number | null;
}

export interface BuyIntent {
  intentId: string;
  orderId: string;
  contractId: string;
  gameId: string;
  qty: number;
  limitPriceCents: number; // always <= 80c cap
  maxDebitCents: number; // fee-inclusive reservation
  status: BuyStatus;
  filledQty: number;
  reservedCashCents: number; // remaining unresolved cash allowance
  reservedSlot: boolean; // holds one entry-slot reservation
  firstFillDay: string | null; // UTC day of earliest fill, once known
  dayKey: string; // day the intent was admitted
  createdAtMs: number;
  /** Verified pre-submission book persisted at admission (for B_entry). */
  entryBook: { id?: string; yesBids: BookLevel[]; noBids: BookLevel[]; seq: number; atMs: number } | null;
}

export interface SellIntent {
  intentId: string;
  orderId: string;
  contractId: string;
  qty: number;
  limitPriceCents: number;
  status: SellStatus;
  filledQty: number;
  createdAtMs: number;
}

export interface ContractSignal {
  phase: SignalPhase;
  /** Price of the qualifying low that armed (or would arm) the signal. */
  armedLowPriceCents: number | null;
  armedAtMs: number | null;
  armExpiresAtMs: number | null;
  lastTradePriceCents: number | null;
  lastTradeSeq: number;
  lastTradeId: string | null;
  cooldownUntilMs: number | null;
  /** Set when a crossing was consumed (buy attempted or skipped). */
  consumedAtMs: number | null;
  skipReason: string | null;
  seenTradeIds: string[]; // bounded dedup ring
  lastBookSeq: number;
  lastBookId: string | null;
}

export interface DailyBucket {
  dayKey: string;
  grossBuyDebitsCents: number; // dated by fill execution day
  filledBuyOrderIds: string[]; // distinct orders counted this day
}

export interface DayBaseline {
  dayKey: string;
  D_cents: number; // frozen opening usable cash
  E0_cents: number; // frozen opening allocated liquidation equity
  externalFlowsCents: number; // F since snapshot
}

export interface EngineState {
  mode: Mode;
  /** True after restore until explicit RESUME; blocks new entries only. */
  recoveryPending: boolean;
  riskHalted: boolean;
  riskHaltReason: string | null;
  cashCents: number; // C: allocated total cash
  liquidationValueCents: number | null; // L, fixture-supplied; null => DATA_HALT for risk checks
  baselines: Record<string, DayBaseline>;
  currentDayKey: string | null;
  daily: Record<string, DailyBucket>;
  contracts: Record<string, ContractSignal>;
  /** Latest accepted book per ticker (normalized levels + timing). */
  books: Record<
    string,
    { yesBids: BookLevel[]; noBids: BookLevel[]; seq: number; id: string; executedAtMs: number; receivedAtMs: number }
  >;
  positions: Record<string, Position>;
  buyIntents: Record<string, BuyIntent>;
  sellIntents: Record<string, SellIntent>;
  /** Fill-ID dedup ring for exactly-once fill accounting. */
  seenFillIds: string[];
  /** ticker -> canonical gameId, learned from trade events or seeded. */
  tickerGame: Record<string, string>;
  /** Sequential counters for stable IDs. */
  counters: { intent: number; order: number; fill: number };
  audit: AuditEntry[];
}

export interface AuditEntry {
  atMs: number;
  kind: string;
  detail: Record<string, unknown>;
}

/** Inspectable command emitted by the engine for the mock adapter.
 *  In OFF mode the engine emits none; in STOPPING only CANCEL_ORDER. */
export interface EngineCommand {
  type: "SUBMIT_BUY" | "SUBMIT_SELL" | "CANCEL_ORDER";
  intentId: string;
  orderId: string;
  contractId: string;
  side: OrderSide;
  qty: number;
  limitPriceCents: number;
  mode: Mode; // LIVE/EXIT_ONLY/DEMO — production-write eligibility already checked
  issuedAtMs: number;
}

// ---------- Snapshot exported for the UI / replay ----------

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
  stopReferenceCents: number | null; // B_entry(q) in cents, null if unavailable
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

// ---------- Configuration (authoritative mock profile) ----------

export const PROFILE = {
  openingCashCents: 50000, // $500 frozen daily cash baseline example
  openingEquityCents: 50000, // $500 frozen daily equity baseline example
  maxBuyDebitPctOfD: 0.01, // 1% of D, fees included
  lossHaltPctOfE0: 0.05, // equality triggers
  totalExposurePctOfE0: 0.2,
  perGameExposurePctOfE0: 0.02,
  maxContractSlots: 20,
  maxFilledBuyOrdersPerDay: 100,
  armWindowMs: 60000,
  cooldownMs: 60000,
  maxTradeAgeMs: 2000,
  maxBookAgeMs: 2000,
  feeCentsPerContractPerSide: 1,
  minPriceCents: 1,
  priceGridCents: 1,
  entryLowCents: 79,
  entryCrossCents: 80,
  buyCapCents: 80,
  depthFloorOffsetCents: 2,
  sellRetryDelayMs: 2000,
  contractCount: 100, // implied YES price ceiling in cents
} as const;
