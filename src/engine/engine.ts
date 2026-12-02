import { MockAdapter, ScriptStep } from "./adapter.js";
import {
  NormalizedBook,
  bestYesAsk,
  bestYesBid,
  checkTiming,
  normalizeBook,
} from "./book.js";
import { Clock, utcDayKey } from "./clock.js";
import {
  bookFromLevels,
  closePosition,
  entryProceedsFor,
  evaluateStop,
  planSellAttempt,
  scheduleSellRetry,
} from "./exits.js";
import { evaluateEntry } from "./guards.js";
import {
  activeBuyReservations,
  baselineFor,
  countFilledBuy,
  dailyLossCents,
  ensureCurrentDay,
  ensureDay,
  exposureCents,
  freeCashCents,
  lossHaltThresholdFor,
  pendingEntrySlots,
  positionFor,
  recordBuyDebit,
  releaseExposureProportional,
  reservedCashCents,
} from "./ledger.js";
import { applyOperatorAction, applyRiskHalt, modeAllowsBuys, modeAllowsCancels, modeAllowsNewSells } from "./modes.js";
import { deserializeState, serializeState } from "./persist.js";
import {
  acceptBookSeq,
  processTradeSignal,
  recordSkip,
  signalFor,
  startCooldown,
} from "./signals.js";
import {
  AuditEntry,
  BookEvent,
  BuyIntent,
  ContractSnapshot,
  DayBaseline,
  EngineCommand,
  EngineEvent,
  EngineSnapshot,
  EngineState,
  FillEvent,
  OrderOutcomeEvent,
  OperatorActionEvent,
  PROFILE,
  Position,
  SellIntent,
  TradeEvent,
} from "./types.js";

export interface HandleResult {
  commands: EngineCommand[];
  adapterEvents: EngineEvent[];
  rejected?: string;
}

const SEEN_FILL_CAP = 4096;

function freshState(): EngineState {
  return {
    mode: "OFF",
    recoveryPending: false,
    riskHalted: false,
    riskHaltReason: null,
    cashCents: 0,
    liquidationValueCents: null,
    baselines: {},
    currentDayKey: null,
    daily: {},
    contracts: {},
    books: {},
    positions: {},
    buyIntents: {},
    sellIntents: {},
    tickerGame: {},
    counters: { intent: 0, order: 0, fill: 0 },
    seenFillIds: [],
    audit: [],
  };
}

export class Engine {
  readonly clock: Clock;
  readonly adapter: MockAdapter;
  state: EngineState;
  /** Isolated DEMO ledger namespace. All events handled while mode==="DEMO"
   *  are delegated here; production cash/positions/counters are untouched. */
  readonly demo: Engine | null;
  private lock: Promise<void> = Promise.resolve();

  constructor(
    opts: {
      clock?: Clock;
      adapter?: MockAdapter;
      state?: EngineState;
      demoState?: EngineState | null;
      noDemoNamespace?: boolean;
    } = {},
  ) {
    this.clock = opts.clock ?? new Clock(0);
    this.adapter = opts.adapter ?? new MockAdapter();
    this.state = opts.state ?? freshState();
    if (opts.noDemoNamespace) {
      this.demo = null;
    } else if (opts.demoState) {
      const demoState = deserializeState(JSON.stringify(opts.demoState));
      demoState.mode = "DEMO";
      this.demo = new Engine({
        clock: this.clock,
        adapter: new MockAdapter(),
        state: demoState,
        noDemoNamespace: true,
      });
    } else {
      const demoState = freshState();
      demoState.mode = "DEMO";
      this.demo = new Engine({
        clock: this.clock,
        adapter: new MockAdapter(),
        state: demoState,
        noDemoNamespace: true,
      });
    }
  }

  static restore(json: string, clock?: Clock): Engine {
    const parsed = JSON.parse(json) as
      | { v?: number; state: EngineState; demo?: EngineState | null }
      | EngineState;
    if (parsed && typeof parsed === "object" && "state" in parsed && parsed.state) {
      const wrap = parsed as { state: EngineState; demo?: EngineState | null };
      return new Engine({ clock, state: deserializeState(JSON.stringify(wrap.state)), demoState: wrap.demo ?? null });
    }
    return new Engine({ clock, state: deserializeState(json) });
  }

  serialize(): string {
    return JSON.stringify({ v: 2, state: this.state, demo: this.demo?.state ?? null });
  }

  /** Serialized admission boundary: every event is processed under one
   *  promise-chain lock, so concurrent async callers cannot interleave
   *  check/reserve/dispatch — including across the async adapter confirm. */
  async handleEvent(ev: EngineEvent): Promise<HandleResult> {
    // DEMO is a fully isolated ledger namespace: delegate the whole event.
    if (this.state.mode === "DEMO" && this.demo) {
      return this.demo.handleEvent(ev);
    }
    const run = this.lock.then(() => this.dispatch(ev));
    this.lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private audit(kind: string, detail: Record<string, unknown>, atMs: number) {
    this.state.audit.push({ atMs, kind, detail });
    if (this.state.audit.length > 5000) this.state.audit.splice(0, this.state.audit.length - 5000);
  }

  /** Seed/replace a day baseline (D, E0) in both production and demo ledgers. */
  setBaseline(dayKey: string, D_cents: number, E0_cents: number) {
    const b = { dayKey, D_cents, E0_cents, externalFlowsCents: 0 };
    this.state.baselines[dayKey] = b;
    if (this.demo) this.demo.state.baselines[dayKey] = { ...b };
  }

  setMode(mode: EngineState["mode"]) {
    this.state.mode = mode;
  }

  // ---------------- dispatch ----------------

  private async dispatch(ev: EngineEvent): Promise<HandleResult> {
    const nowMs = this.clock.nowMs();
    const commands: EngineCommand[] = [];
    const adapterEvents: EngineEvent[] = [];

    const emit = (cmd: EngineCommand) => {
      commands.push(cmd);
      this.adapter.register(cmd, this.contextPriceFor(cmd));
      this.adapter.ensureScript(cmd.orderId);
      const produced = this.adapter.nextEvents(cmd.orderId, nowMs);
      for (const pev of produced) {
        adapterEvents.push(pev);
        this.applyAdapterEvent(pev, nowMs, commands, adapterEvents);
      }
    };

    const cancel = (orderId: string) => {
      const outcomes = this.adapter.cancel(orderId, nowMs);
      for (const oc of outcomes) {
        adapterEvents.push(oc);
        this.applyAdapterEvent(oc, nowMs, commands, adapterEvents);
      }
    };

    // Expose emit to outcome handlers so reconciled exits can re-dispatch
    // within the same admission lock.
    this.pendingEmit = emit;

    switch (ev.kind) {
      case "TRADE":
        await this.onTrade(ev, nowMs, emit);
        break;
      case "BOOK":
        this.onBook(ev, nowMs, emit);
        break;
      case "FILL":
        this.applyAdapterEvent(ev, nowMs, commands, adapterEvents);
        break;
      case "ORDER_OUTCOME":
        this.applyAdapterEvent(ev, nowMs, commands, adapterEvents);
        break;
      case "OPERATOR_ACTION":
        this.onOperator(ev, nowMs, emit, cancel);
        break;
      case "MARK":
        this.onMark(ev, nowMs);
        break;
    }

    // Re-check risk halt after any cash/L movement.
    this.checkRiskHalt(nowMs, emit, cancel);

    return { commands, adapterEvents };
  }

  private contextPriceFor(cmd: EngineCommand): number {
    const stored = this.state.books[cmd.contractId];
    if (!stored) return cmd.limitPriceCents;
    const book = bookFromLevels(stored.yesBids, stored.noBids);
    if (cmd.side === "BUY") return bestYesAsk(book) ?? cmd.limitPriceCents;
    return bestYesBid(book) ?? cmd.limitPriceCents;
  }

  // ---------------- event handlers ----------------

  private async onTrade(ev: TradeEvent, nowMs: number, emit: (c: EngineCommand) => void) {
    const timing = checkTiming(ev.executedAtMs, ev.receivedAtMs, nowMs, PROFILE.maxTradeAgeMs);
    if (timing !== "OK") {
      this.audit("TRADE_REJECTED", { id: ev.id, ticker: ev.ticker, reason: timing }, nowMs);
      return;
    }
    if (!Number.isInteger(ev.priceCents) || ev.priceCents < PROFILE.minPriceCents || ev.priceCents > PROFILE.contractCount) {
      this.audit("TRADE_REJECTED", { id: ev.id, ticker: ev.ticker, reason: "BAD_PRICE" }, nowMs);
      return;
    }
    const mapped = this.state.tickerGame[ev.ticker];
    if (mapped && mapped !== ev.gameId) {
      this.audit("TRADE_REJECTED", { id: ev.id, ticker: ev.ticker, reason: "GAME_MISMATCH" }, nowMs);
      return;
    }
    this.state.tickerGame[ev.ticker] = ev.gameId;
    ensureCurrentDay(this.state, nowMs);

    const result = processTradeSignal(this.state, ev, nowMs);
    if (result.kind === "CROSSED") {
      await this.tryEntry(ev.ticker, ev.gameId, nowMs, emit);
    } else if (result.kind === "ARMED" || result.kind === "RENEWED") {
      this.audit("SIGNAL_ARMED", { ticker: ev.ticker, expiresAtMs: result.expiresAtMs }, nowMs);
    } else if (result.kind === "COOLDOWN") {
      this.audit("SIGNAL_COOLDOWN_IGNORED", { ticker: ev.ticker, priceCents: ev.priceCents }, nowMs);
    }
  }

  private onBook(ev: BookEvent, nowMs: number, emit: (c: EngineCommand) => void) {
    const timing = checkTiming(ev.executedAtMs, ev.receivedAtMs, nowMs, PROFILE.maxBookAgeMs);
    if (timing !== "OK") {
      this.audit("BOOK_REJECTED", { id: ev.id, ticker: ev.ticker, reason: timing }, nowMs);
      return;
    }
    const sig = signalFor(this.state, ev.ticker);
    if (!acceptBookSeq(sig, ev.seq, ev.id)) {
      this.audit("BOOK_REJECTED", { id: ev.id, ticker: ev.ticker, reason: "DUPLICATE" }, nowMs);
      return;
    }
    const norm = normalizeBook(ev);
    this.state.books[ev.ticker] = {
      yesBids: norm.yesBids,
      noBids: norm.noBids,
      seq: ev.seq,
      id: ev.id,
      executedAtMs: ev.executedAtMs,
      receivedAtMs: ev.receivedAtMs,
    };
    this.maybeExit(ev.ticker, nowMs, emit);
  }

  private onMark(ev: Extract<EngineEvent, { kind: "MARK" }>, nowMs: number) {
    this.state.liquidationValueCents = ev.liquidationValueCents;
    if (ev.externalFlowsCents) {
      const dayKey = ensureCurrentDay(this.state, nowMs);
      const b = baselineFor(this.state, dayKey);
      if (b) b.externalFlowsCents += ev.externalFlowsCents;
    }
    this.audit("MARK", { L: ev.liquidationValueCents, F: ev.externalFlowsCents ?? 0 }, nowMs);
  }

  private onOperator(
    ev: OperatorActionEvent,
    nowMs: number,
    emit: (c: EngineCommand) => void,
    cancel: (orderId: string) => void,
  ) {
    const res = applyOperatorAction(this.state, ev.action, nowMs);
    this.audit("OPERATOR_ACTION", { action: ev.action, note: res.note }, nowMs);
    for (const orderId of res.cancelOrderIds) {
      if (this.state.mode !== "OFF" && modeAllowsCancels(this.state.mode)) {
        cancel(orderId);
      }
    }
  }

  // ---------------- entry ----------------

  private async tryEntry(contractId: string, gameId: string, nowMs: number, emit: (c: EngineCommand) => void) {
    const sig = signalFor(this.state, contractId);
    if (sig.phase !== "CONSUMED") return;

    const stored = this.state.books[contractId];
    const bookFresh =
      !!stored &&
      checkTiming(stored.executedAtMs, stored.receivedAtMs, nowMs, PROFILE.maxBookAgeMs) === "OK";
    const book: NormalizedBook | null = stored
      ? bookFromLevels(stored.yesBids, stored.noBids)
      : null;

    const verdict = evaluateEntry(this.state, contractId, gameId, nowMs, book, bookFresh);
    if (!verdict.submit) {
      recordSkip(this.state, contractId, verdict.reason);
      startCooldown(this.state, contractId, nowMs);
      this.audit("ENTRY_SKIP", { ticker: contractId, reason: verdict.reason }, nowMs);
      return;
    }

    // Async adapter boundary: ownership/balance confirmation sits between the
    // capacity check and reserve+dispatch. The admission lock is what keeps two
    // concurrent crossings from both passing the check before either reserves.
    const confirmed = await this.adapter.preDispatchCheck(contractId, verdict.qty, nowMs);
    if (!confirmed) {
      recordSkip(this.state, contractId, "PREFLIGHT_REJECTED");
      startCooldown(this.state, contractId, nowMs);
      this.audit("ENTRY_SKIP", { ticker: contractId, reason: "PREFLIGHT_REJECTED" }, nowMs);
      return;
    }
    // Latches can flip during the await (operator action or risk halt processed
    // by a concurrent path). Re-validate before reserving — the capacity check
    // alone is not sufficient.
    if (!modeAllowsBuys(this.state.mode) || this.state.riskHalted || this.state.recoveryPending) {
      recordSkip(this.state, contractId, "MODE_CHANGED");
      startCooldown(this.state, contractId, nowMs);
      this.audit("ENTRY_SKIP", { ticker: contractId, reason: "MODE_CHANGED" }, nowMs);
      return;
    }

    const intentId = `intent-${++this.state.counters.intent}`;
    const orderId = `ord-${++this.state.counters.order}`;
    const dayKey = utcDayKey(nowMs);
    const intent: BuyIntent = {
      intentId,
      orderId,
      contractId,
      gameId,
      qty: verdict.qty,
      limitPriceCents: verdict.limitPriceCents,
      maxDebitCents: verdict.maxDebitCents,
      status: "PENDING",
      filledQty: 0,
      reservedCashCents: verdict.maxDebitCents,
      reservedSlot: true,
      firstFillDay: null,
      dayKey,
      createdAtMs: nowMs,
      entryBook: stored
        ? {
            id: stored.id,
            yesBids: stored.yesBids,
            noBids: stored.noBids,
            seq: stored.seq,
            atMs: stored.executedAtMs,
          }
        : null,
    };
    this.state.buyIntents[intentId] = intent;
    this.audit(
      "ENTRY_SUBMIT",
      { ticker: contractId, orderId, qty: verdict.qty, maxDebitCents: verdict.maxDebitCents },
      nowMs,
    );
    emit({
      type: "SUBMIT_BUY",
      intentId,
      orderId,
      contractId,
      side: "BUY",
      qty: verdict.qty,
      limitPriceCents: verdict.limitPriceCents,
      mode: this.state.mode,
      issuedAtMs: nowMs,
    });
  }

  // ---------------- exits ----------------

  private maybeExit(contractId: string, nowMs: number, emit: (c: EngineCommand) => void) {
    const stored = this.state.books[contractId];
    if (!stored) return;
    const book = bookFromLevels(stored.yesBids, stored.noBids);
    const p = positionFor(this.state, contractId);
    if (!p || p.qty <= 0) return;

    evaluateStop(this.state, contractId, book, nowMs);
    if (p.exit === "EXIT_PENDING" || p.exit === "EXIT_BLOCKED") {
      this.trySell(contractId, book, nowMs, emit);
    }
  }

  private trySell(contractId: string, book: NormalizedBook, nowMs: number, emit: (c: EngineCommand) => void) {
    if (this.state.recoveryPending) return;
    if (!modeAllowsNewSells(this.state.mode)) return;
    const plan = planSellAttempt(this.state, contractId, book, nowMs);
    if ("blocked" in plan) {
      const p = positionFor(this.state, contractId);
      if (p && plan.blocked === "NO_BIDS" && (p.exit === "EXIT_PENDING" || p.exit === "EXIT_BLOCKED")) {
        p.exit = "EXIT_BLOCKED";
      }
      return;
    }
    const p = positionFor(this.state, contractId)!;
    const intentId = `intent-${++this.state.counters.intent}`;
    const orderId = `ord-${++this.state.counters.order}`;
    const sell: SellIntent = {
      intentId,
      orderId,
      contractId,
      qty: plan.qty,
      limitPriceCents: plan.limitPriceCents,
      status: "PENDING",
      filledQty: 0,
      createdAtMs: nowMs,
    };
    this.state.sellIntents[intentId] = sell;
    p.pendingSellOrderId = orderId;
    this.audit(
      "EXIT_SUBMIT",
      { ticker: contractId, orderId, qty: plan.qty, limit: plan.limitPriceCents },
      nowMs,
    );
    emit({
      type: "SUBMIT_SELL",
      intentId,
      orderId,
      contractId,
      side: "SELL",
      qty: plan.qty,
      limitPriceCents: plan.limitPriceCents,
      mode: this.state.mode,
      issuedAtMs: nowMs,
    });
  }

  // ---------------- fills & outcomes ----------------

  private applyAdapterEvent(
    ev: FillEvent | OrderOutcomeEvent,
    nowMs: number,
    commands: EngineCommand[],
    adapterEvents: EngineEvent[],
  ) {
    if (ev.kind === "FILL") this.applyFill(ev, nowMs);
    else this.applyOutcome(ev, nowMs, commands, adapterEvents);
  }

  private applyFill(ev: FillEvent, nowMs: number) {
    if (this.state.seenFillIds.includes(ev.fillId)) {
      this.audit("DUPLICATE_FILL", { fillId: ev.fillId }, nowMs);
      return;
    }
    this.state.seenFillIds.push(ev.fillId);
    if (this.state.seenFillIds.length > SEEN_FILL_CAP) {
      this.state.seenFillIds.splice(0, this.state.seenFillIds.length - SEEN_FILL_CAP);
    }

    const buy = this.findBuyByOrder(ev.orderId);
    const sell = buy ? null : this.findSellByOrder(ev.orderId);
    if (!buy && !sell) {
      this.audit("UNMATCHED_FILL", { orderId: ev.orderId, fillId: ev.fillId }, nowMs);
      return;
    }

    if (buy) this.applyBuyFill(buy, ev, nowMs);
    else this.applySellFill(sell!, ev, nowMs);
  }

  private findBuyByOrder(orderId: string): BuyIntent | undefined {
    return Object.values(this.state.buyIntents).find((b) => b.orderId === orderId);
  }

  private findSellByOrder(orderId: string): SellIntent | undefined {
    return Object.values(this.state.sellIntents).find((s) => s.orderId === orderId);
  }

  private applyBuyFill(intent: BuyIntent, ev: FillEvent, nowMs: number) {
    const qty = Math.min(ev.qty, intent.qty - intent.filledQty);
    if (qty <= 0) {
      this.audit("OVERFILL_IGNORED", { orderId: ev.orderId, fillId: ev.fillId }, nowMs);
      return;
    }
    const debit = qty * ev.priceCents + ev.feeCents;
    this.state.cashCents -= debit;
    const dayKey = utcDayKey(ev.executedAtMs);
    ensureDay(this.state, dayKey);
    recordBuyDebit(this.state, dayKey, debit);
    intent.reservedCashCents = Math.max(0, intent.reservedCashCents - debit);

    if (intent.firstFillDay == null) {
      intent.firstFillDay = dayKey;
      intent.reservedSlot = false;
      countFilledBuy(this.state, dayKey, intent.orderId);
      this.audit("BUY_COUNTED", { orderId: intent.orderId, day: dayKey }, nowMs);
    }
    intent.filledQty += qty;
    if (intent.status === "PENDING" || intent.status === "PARTIAL") {
      intent.status = intent.filledQty >= intent.qty ? "FILLED" : "PARTIAL";
    }

    let p = positionFor(this.state, intent.contractId);
    if (!p) {
      p = {
        contractId: intent.contractId,
        gameId: intent.gameId,
        qty: 0,
        costCents: 0,
        totalBuyQty: 0,
        totalSellQty: 0,
        exit: "NONE",
        entryBook: intent.entryBook
          ? [intent.entryBook.yesBids, intent.entryBook.noBids]
          : null,
        entryBookSeq: intent.entryBook?.seq ?? 0,
        entryBookAtMs: intent.entryBook?.atMs ?? 0,
        stopThresholdProceeds: null,
        stopLatchedAtMs: null,
        nextSellAttemptAtMs: 0,
        pendingSellOrderId: null,
        closedAtMs: null,
      };
      this.state.positions[intent.contractId] = p;
    }
    p.qty += qty;
    p.costCents += debit;
    p.totalBuyQty += qty;
    this.audit(
      "BUY_FILL",
      { orderId: ev.orderId, ticker: intent.contractId, qty, debitCents: debit },
      nowMs,
    );
  }

  private applySellFill(intent: SellIntent, ev: FillEvent, nowMs: number) {
    const p = positionFor(this.state, intent.contractId);
    if (!p) {
      this.audit("UNMATCHED_FILL", { orderId: ev.orderId, fillId: ev.fillId, reason: "NO_POSITION" }, nowMs);
      return;
    }
    const qtyBefore = p.qty;
    const applied = Math.min(ev.qty, qtyBefore);
    if (applied <= 0) {
      this.audit("OVERSELL_IGNORED", { orderId: ev.orderId, fillId: ev.fillId }, nowMs);
      return;
    }
    const fee = ev.qty > 0 ? Math.round((ev.feeCents * applied) / ev.qty) : 0;
    this.state.cashCents += applied * ev.priceCents - fee;
    releaseExposureProportional(p, applied, qtyBefore);
    p.qty -= applied;
    p.totalSellQty += applied;
    intent.filledQty += applied;
    if (intent.status === "PENDING" || intent.status === "PARTIAL") {
      intent.status = intent.filledQty >= intent.qty ? "FILLED" : "PARTIAL";
    }
    this.audit(
      "SELL_FILL",
      { orderId: ev.orderId, ticker: intent.contractId, qty: applied, priceCents: ev.priceCents },
      nowMs,
    );
    if (p.qty <= 0) {
      closePosition(this.state, intent.contractId, nowMs);
      startCooldown(this.state, intent.contractId, nowMs);
      this.audit("POSITION_CLOSED", { ticker: intent.contractId }, nowMs);
    }
  }

  private applyOutcome(
    ev: OrderOutcomeEvent,
    nowMs: number,
    commands: EngineCommand[],
    adapterEvents: EngineEvent[],
  ) {
    const buy = this.findBuyByOrder(ev.orderId);
    const sell = buy ? null : this.findSellByOrder(ev.orderId);
    if (!buy && !sell) {
      this.audit("UNMATCHED_OUTCOME", { orderId: ev.orderId }, nowMs);
      return;
    }
    const atMs = ev.executedAtMs ?? ev.receivedAtMs ?? nowMs;

    if (buy) this.applyBuyOutcome(buy, ev, atMs, nowMs, commands, adapterEvents);
    else this.applySellOutcome(sell!, ev, atMs, nowMs, commands, adapterEvents);
  }

  private applyBuyOutcome(
    intent: BuyIntent,
    ev: OrderOutcomeEvent,
    atMs: number,
    nowMs: number,
    _commands: EngineCommand[],
    _adapterEvents: EngineEvent[],
  ) {
    if (ev.status === "UNKNOWN") {
      intent.status = "UNKNOWN";
      this.audit("BUY_UNKNOWN", { orderId: ev.orderId, reservedCashCents: intent.reservedCashCents }, nowMs);
      return;
    }
    // TERMINAL: release all remaining unused reservation exactly once.
    intent.reservedCashCents = 0;
    intent.reservedSlot = false;
    const oc = ev.outcome ?? (intent.filledQty >= intent.qty ? "FILLED" : intent.filledQty > 0 ? "PARTIAL" : "ZERO_FILL");
    if (oc === "FILLED") intent.status = "FILLED";
    else if (oc === "PARTIAL") intent.status = "PARTIAL_TERMINAL";
    else if (oc === "CANCELLED") intent.status = intent.filledQty > 0 ? "PARTIAL_TERMINAL" : "CANCELLED";
    else intent.status = "ZERO_FILL";

    this.audit("BUY_OUTCOME", { orderId: ev.orderId, outcome: oc, filledQty: intent.filledQty }, nowMs);
    if (intent.filledQty === 0) {
      // Confirmed unsuccessful attempt -> cooldown.
      startCooldown(this.state, intent.contractId, atMs);
      recordSkip(this.state, intent.contractId, "ORDER_UNSUCCESSFUL");
    }
    // filledQty > 0: position open; cooldown begins when it closes.
  }

  private applySellOutcome(
    intent: SellIntent,
    ev: OrderOutcomeEvent,
    atMs: number,
    nowMs: number,
    _commands: EngineCommand[],
    _adapterEvents: EngineEvent[],
  ) {
    const p = positionFor(this.state, intent.contractId);
    if (ev.status === "UNKNOWN") {
      intent.status = "UNKNOWN";
      if (p) p.exit = "EXIT_UNKNOWN";
      this.audit("SELL_UNKNOWN", { orderId: ev.orderId }, nowMs);
      return;
    }
    const oc = ev.outcome ?? (intent.filledQty >= intent.qty ? "FILLED" : intent.filledQty > 0 ? "PARTIAL" : "ZERO_FILL");
    if (oc === "FILLED") intent.status = "FILLED";
    else if (oc === "PARTIAL" || oc === "CANCELLED")
      intent.status = intent.filledQty > 0 ? "PARTIAL_TERMINAL" : "ZERO_FILL";
    else intent.status = "ZERO_FILL";

    if (p && p.pendingSellOrderId === ev.orderId) p.pendingSellOrderId = null;
    this.audit("SELL_OUTCOME", { orderId: ev.orderId, outcome: oc, filledQty: intent.filledQty }, nowMs);

    if (p && p.qty > 0 && (p.exit === "EXIT_PENDING" || p.exit === "EXIT_UNKNOWN" || p.exit === "EXIT_BLOCKED")) {
      p.exit = "EXIT_PENDING";
      scheduleSellRetry(p, atMs);
      // A fresh book may already be present; attempt again on next book event.
      const stored = this.state.books[intent.contractId];
      if (stored && this.clock.nowMs() >= p.nextSellAttemptAtMs) {
        const book = bookFromLevels(stored.yesBids, stored.noBids);
        const emitRef = this.pendingEmit;
        if (emitRef && modeAllowsNewSells(this.state.mode) && !this.state.recoveryPending) {
          this.trySell(intent.contractId, book, this.clock.nowMs(), emitRef);
        }
      }
    }
  }

  // The emit callback is only available inside dispatch(); stash it so sell
  // retries triggered by outcomes can dispatch within the same lock.
  private pendingEmit: ((c: EngineCommand) => void) | null = null;

  // ---------------- risk halt ----------------

  private checkRiskHalt(nowMs: number, emit: (c: EngineCommand) => void, cancel: (orderId: string) => void) {
    const dayKey = this.state.currentDayKey ?? utcDayKey(nowMs);
    const baseline = baselineFor(this.state, dayKey);
    if (!baseline || this.state.liquidationValueCents == null) return;
    const loss = dailyLossCents(this.state, baseline);
    if (loss == null) return;
    if (loss >= lossHaltThresholdFor(baseline) && !this.state.riskHalted) {
      applyRiskHalt(this.state, `daily loss ${loss} >= ${lossHaltThresholdFor(baseline)}`, nowMs);
      this.audit("RISK_HALTED", { lossCents: loss, thresholdCents: lossHaltThresholdFor(baseline) }, nowMs);
      // LIVE became EXIT_ONLY: cancel pending buys where writes permitted.
      if (modeAllowsCancels(this.state.mode)) {
        for (const b of activeBuyReservations(this.state)) {
          if (b.status === "PENDING") cancel(b.orderId);
        }
      }
    }
  }

  // ---------------- snapshot ----------------

  snapshot(): EngineSnapshot {
    const src =
      this.state.mode === "DEMO" && this.demo ? this.demo.state : this.state;
    const nowMs = this.clock.nowMs();
    const dayKey = src.currentDayKey ?? utcDayKey(nowMs);
    const baseline = baselineFor(src, dayKey);
    const loss = dailyLossCents(src, baseline);
    const exp = exposureCents(src);

    const entryBlockReasons: string[] = [];
    if (src.recoveryPending) entryBlockReasons.push("RECOVERY_PENDING");
    if (src.riskHalted) entryBlockReasons.push("RISK_HALTED");
    if (src.mode !== "LIVE" && src.mode !== "DEMO") entryBlockReasons.push(`MODE_${src.mode}`);
    if (!baseline) entryBlockReasons.push("NO_VALID_BASELINE");
    if (src.liquidationValueCents == null) entryBlockReasons.push("DATA_HALT");
    else if (loss != null && baseline && loss >= lossHaltThresholdFor(baseline)) entryBlockReasons.push("RISK_HALTED");
    if (baseline) {
      if (
        (src.daily[dayKey]?.filledBuyOrderIds.length ?? 0) +
          pendingEntrySlots(src) +
          1 >
        PROFILE.maxFilledBuyOrdersPerDay
      )
        entryBlockReasons.push("ENTRY_LIMIT_REACHED");
      if (
        Object.keys(src.positions).length +
          Object.values(src.buyIntents).filter(
            (b) => b.status === "PENDING" || b.status === "PARTIAL" || b.status === "UNKNOWN",
          ).length +
          1 >
        PROFILE.maxContractSlots
      )
        entryBlockReasons.push("SLOTS_FULL");
    }

    const contracts: ContractSnapshot[] = [];
    const seen = new Set<string>([
      ...Object.keys(src.contracts),
      ...Object.keys(src.positions),
      ...Object.keys(src.books),
    ]);
    for (const ticker of seen) {
      const sig = src.contracts[ticker];
      const p = src.positions[ticker];
      const gameId = src.tickerGame[ticker] ?? null;
      const stopRef =
        p && p.qty > 0 && p.entryBook ? entryProceedsFor(p, p.qty) / p.qty : null;
      contracts.push({
        ticker,
        gameId,
        phase: sig?.phase ?? "IDLE",
        armedLowPriceCents: sig?.armedLowPriceCents ?? null,
        cooldownUntilMs: sig?.cooldownUntilMs ?? null,
        skipReason: sig?.skipReason ?? null,
        lastTradePriceCents: sig?.lastTradePriceCents ?? null,
        exit: p?.exit ?? "NONE",
        qty: p?.qty ?? 0,
        stopReferenceCents: stopRef,
      });
    }

    const positions = Object.values(src.positions)
      .filter((p) => p.qty > 0 || p.exit !== "CLOSED")
      .map((p) => ({
        ticker: p.contractId,
        qty: p.qty,
        exit: p.exit,
        stopReferenceCents:
          p.entryBook && p.qty > 0 ? entryProceedsFor(p, p.qty) / p.qty : null,
        pendingSell: p.pendingSellOrderId != null,
      }));

    return {
      mode: src.mode,
      recoveryPending: src.recoveryPending,
      riskHalted: src.riskHalted,
      riskHaltReason: src.riskHaltReason,
      cashCents: src.cashCents,
      reservedCashCents: reservedCashCents(src),
      freeCashCents: freeCashCents(src),
      liquidationValueCents: src.liquidationValueCents,
      dailyLossCents: loss,
      lossHaltThresholdCents: baseline ? lossHaltThresholdFor(baseline) : null,
      D_cents: baseline?.D_cents ?? null,
      E0_cents: baseline?.E0_cents ?? null,
      maxBuyDebitCents: baseline ? Math.floor(baseline.D_cents * PROFILE.maxBuyDebitPctOfD) : null,
      filledBuysToday: src.daily[dayKey]?.filledBuyOrderIds.length ?? 0,
      filledBuysLimit: PROFILE.maxFilledBuyOrdersPerDay,
      pendingEntrySlots: pendingEntrySlots(src),
      activeContractSlots: this.activeSlots(src),
      contractSlotLimit: PROFILE.maxContractSlots,
      grossBuyDebitsTodayCents: src.daily[dayKey]?.grossBuyDebitsCents ?? 0,
      totalExposureCents: exp.total,
      totalExposureCapCents: baseline ? Math.floor(baseline.E0_cents * PROFILE.totalExposurePctOfE0) : null,
      entryBlockReasons,
      contracts,
      positions,
      auditTail: src.audit.slice(-50),
    };
  }

  private activeSlots(src: EngineState): number {
    const ids = new Set<string>();
    for (const p of Object.values(src.positions)) {
      if (p.qty > 0 || p.exit !== "CLOSED" || p.pendingSellOrderId) ids.add(p.contractId);
    }
    for (const b of activeBuyReservations(src)) ids.add(b.contractId);
    return ids.size;
  }
}
