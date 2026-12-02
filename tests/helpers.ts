import { Engine } from "../src/engine/engine.js";
import { MockAdapter, ScriptStep } from "../src/engine/adapter.js";
import { Clock, utcDayKey } from "../src/engine/clock.js";
import type {
  BookEvent,
  EngineEvent,
  MarkEvent,
  Mode,
  OperatorActionEvent,
  TradeEvent,
} from "../src/engine/types.js";

export const TICKER = "T1";
export const GAME = "G1";

export interface EngineFixture {
  engine: Engine;
  clock: Clock;
  adapter: MockAdapter;
  dayKey: string;
}

export interface MakeEngineOpts {
  mode?: Mode;
  cashCents?: number;
  D_cents?: number;
  E0_cents?: number;
  /** Net liquidation value L (holdings only). Defaults to 0 (no positions). */
  liquidationCents?: number | null;
  externalFlowsCents?: number;
  startMs?: number;
}

/** Fresh engine with LIVE mode (override via opts.mode), funded ledger and
 *  a valid day baseline matching the clock's UTC day. */
export function makeEngine(opts: MakeEngineOpts = {}): EngineFixture {
  const clock = new Clock(opts.startMs ?? 1_700_000_000_000);
  const adapter = new MockAdapter();
  const engine = new Engine({ clock, adapter });
  engine.setMode(opts.mode ?? "LIVE");
  const dayKey = utcDayKey(clock.nowMs());
  engine.setBaseline(dayKey, opts.D_cents ?? 50_000, opts.E0_cents ?? 50_000);
  if (opts.externalFlowsCents) {
    engine.state.baselines[dayKey]!.externalFlowsCents = opts.externalFlowsCents;
  }
  engine.state.cashCents = opts.cashCents ?? 50_000;
  engine.state.liquidationValueCents =
    opts.liquidationCents === undefined ? 0 : opts.liquidationCents;
  return { engine, clock, adapter, dayKey };
}

// ---------- event builders (timestamps = clock.nowMs() unless overridden) ----------

export function trade(
  clock: Clock,
  seq: number,
  priceCents: number,
  over: Partial<TradeEvent> = {},
): TradeEvent {
  const at = clock.nowMs();
  return {
    kind: "TRADE",
    id: `tr-${seq}-${at}`,
    ticker: TICKER,
    gameId: GAME,
    seq,
    executedAtMs: at,
    receivedAtMs: at,
    priceCents,
    ...over,
  };
}

export function book(
  clock: Clock,
  seq: number,
  yesBids: [number, number][],
  noBids: [number, number][],
  over: Partial<BookEvent> = {},
): BookEvent {
  const at = clock.nowMs();
  return {
    kind: "BOOK",
    id: `bk-${seq}-${at}`,
    ticker: TICKER,
    seq,
    executedAtMs: at,
    receivedAtMs: at,
    yesBids: yesBids.map(([priceCents, qty]) => ({ priceCents, qty })),
    noBids: noBids.map(([priceCents, qty]) => ({ priceCents, qty })),
    ...over,
  };
}

export function mark(clock: Clock, liquidationCents: number, externalFlowsCents = 0): MarkEvent {
  const at = clock.nowMs();
  return {
    kind: "MARK",
    liquidationValueCents: liquidationCents,
    externalFlowsCents,
    receivedAtMs: at,
  };
}

export function op(clock: Clock, action: OperatorActionEvent["action"]): OperatorActionEvent {
  return { kind: "OPERATOR_ACTION", action, receivedAtMs: clock.nowMs() };
}

// ---------- scenario helpers ----------

/** Standard fresh book: YES bids 79x10/78x10, NO bids 20x10/21x10.
 *  Implied asks: 80c (from NO 20) and 79c (from NO 21); best ask 79c. */
export const STD_BOOK: { yes: [number, number][]; no: [number, number][] } = {
  yes: [
    [79, 10],
    [78, 10],
  ],
  no: [
    [20, 10],
    [21, 10],
  ],
};

export async function send(engine: Engine, ev: EngineEvent) {
  return engine.handleEvent(ev);
}

export function advance(clock: Clock, ms: number) {
  clock.advance(ms);
}

/** Arm the signal with a <=79c trade, then deliver a fresh book. */
export async function armLow(engine: Engine, clock: Clock, seq = 1, price = 79) {
  await engine.handleEvent(trade(clock, seq, price));
}

export async function sendBook(engine: Engine, clock: Clock, seq = 1, over: Partial<BookEvent> = {}) {
  return engine.handleEvent(book(clock, seq, STD_BOOK.yes, STD_BOOK.no, over));
}

/** Full happy-path entry: low trade, fresh book, crossing trade.
 *  Returns the crossing handle result (contains SUBMIT_BUY command). */
export async function entryCrossing(engine: Engine, clock: Clock, seqBase = 1) {
  await armLow(engine, clock, seqBase, 79);
  await sendBook(engine, clock, seqBase);
  return engine.handleEvent(trade(clock, seqBase + 1, 80));
}

/** Seed n distinct filled-buy order IDs into today's bucket. */
export function seedFilledBuys(engine: Engine, dayKey: string, n: number, prefix = "seed") {
  const bucket = (engine.state.daily[dayKey] ??= {
    dayKey,
    grossBuyDebitsCents: 0,
    filledBuyOrderIds: [],
  });
  for (let i = 0; i < n; i++) bucket.filledBuyOrderIds.push(`${prefix}-${i}`);
}

export function scriptBuy(adapter: MockAdapter, orderId: string, steps: ScriptStep[]) {
  adapter.scriptFor(orderId, steps);
}

export function scriptNext(adapter: MockAdapter, steps: ScriptStep[]) {
  adapter.pushDefaultScript(steps);
}
