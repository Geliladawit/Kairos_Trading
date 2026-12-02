import { EngineCommand, FillEvent, OrderOutcomeEvent, OrderSide, PROFILE } from "./types.js";

export type ScriptStep =
  | { kind: "FILL"; qty: number; priceCents?: number }
  | { kind: "OUTCOME"; status: "UNKNOWN"; outcome?: never }
  | { kind: "OUTCOME"; status: "TERMINAL"; outcome: "FILLED" | "PARTIAL" | "ZERO_FILL" | "CANCELLED" };

interface OrderRecord {
  orderId: string;
  side: OrderSide;
  contractId: string;
  qty: number;
  limitPriceCents: number;
  contextPriceCents: number;
  steps: ScriptStep[] | null;
  stepIndex: number;
  cancelled: boolean;
}

let fillCounter = 0;

/**
 * Deterministic scripted mock exchange. It never invents fills on its own:
 * every FILL/ORDER_OUTCOME it emits comes from an explicit script (per-order
 * or FIFO default), or the default full-fill-at-context-price rule.
 * The engine treats adapter output exactly like real exchange events.
 */
export class MockAdapter {
  private orders = new Map<string, OrderRecord>();
  private scriptsByOrderId = new Map<string, ScriptStep[]>();
  private defaultQueue: ScriptStep[][] = [];
  private defaultScript: ScriptStep[] | null = null;

  /** Script a specific order once its ID is known. */
  scriptFor(orderId: string, steps: ScriptStep[]) {
    this.scriptsByOrderId.set(orderId, steps);
  }

  /** FIFO scripts consumed by submissions that have no per-order script. */
  pushDefaultScript(steps: ScriptStep[]) {
    this.defaultQueue.push(steps);
  }

  setDefaultScript(steps: ScriptStep[]) {
    this.defaultScript = steps;
  }

  /** Register a dispatched command; returns the orderId (engine-generated). */
  register(cmd: EngineCommand, contextPriceCents: number): string {
    const rec: OrderRecord = {
      orderId: cmd.orderId,
      side: cmd.side,
      contractId: cmd.contractId,
      qty: cmd.qty,
      limitPriceCents: cmd.limitPriceCents,
      contextPriceCents,
      steps: this.scriptsByOrderId.get(cmd.orderId) ?? this.defaultQueue.shift() ?? this.defaultScript,
      stepIndex: 0,
      cancelled: false,
    };
    this.orders.set(cmd.orderId, rec);
    this.scriptsByOrderId.delete(cmd.orderId);
    return rec.orderId;
  }

  /**
   * Produce the next scripted event(s) for an order: fills first, then the
   * terminal/unknown outcome. Returns [] when the script is exhausted
   * (e.g. after cancellation or a prior partial emission).
   */
  nextEvents(orderId: string, nowMs: number): (FillEvent | OrderOutcomeEvent)[] {
    const rec = this.orders.get(orderId);
    if (!rec || rec.cancelled || rec.stepIndex >= (rec.steps?.length ?? 0)) return [];
    const out: (FillEvent | OrderOutcomeEvent)[] = [];
    const steps = rec.steps!;
    while (rec.stepIndex < steps.length) {
      const step = steps[rec.stepIndex++]!;
      if (step.kind === "FILL") {
        const price = Math.min(step.priceCents ?? rec.contextPriceCents, rec.limitPriceCents);
        const qty = Math.min(step.qty, rec.qty);
        out.push({
          kind: "FILL",
          fillId: `fill-${++fillCounter}`,
          orderId,
          side: rec.side,
          qty,
          priceCents: price,
          feeCents: qty * PROFILE.feeCentsPerContractPerSide,
          executedAtMs: nowMs,
          receivedAtMs: nowMs,
        });
      } else {
        out.push({
          kind: "ORDER_OUTCOME",
          orderId,
          status: step.status,
          outcome: step.outcome,
          receivedAtMs: nowMs,
        });
        break; // outcome terminates the script
      }
    }
    return out;
  }

  /** Default behavior when no script exists: full fill at context/limit price
   *  then FILLED outcome — a plain successful IOC. */
  ensureScript(orderId: string) {
    const rec = this.orders.get(orderId);
    if (rec && rec.steps == null) {
      rec.steps = [
        { kind: "FILL", qty: rec.qty },
        { kind: "OUTCOME", status: "TERMINAL", outcome: "FILLED" },
      ];
    }
  }

  /** Async ownership/balance confirmation consulted between the admission
   *  capacity check and reserve+dispatch. Returns false to reject the entry. */
  async preDispatchCheck(_contractId: string, _qty: number, _nowMs: number): Promise<boolean> {
    return true;
  }

  /** Cancel request: emits a terminal CANCELLED outcome for the unfilled
   *  remainder. Already-terminal orders produce nothing. */
  cancel(orderId: string, nowMs: number): OrderOutcomeEvent[] {
    const rec = this.orders.get(orderId);
    if (!rec || rec.cancelled) return [];
    rec.cancelled = true;
    rec.steps = null;
    rec.stepIndex = 0;
    return [
      {
        kind: "ORDER_OUTCOME",
        orderId,
        status: "TERMINAL",
        outcome: "CANCELLED",
        receivedAtMs: nowMs,
      },
    ];
  }
}
