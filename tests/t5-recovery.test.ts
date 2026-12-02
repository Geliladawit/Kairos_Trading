import { describe, expect, it } from "vitest";
import { makeEngine, trade, book, entryCrossing, TICKER, STD_BOOK } from "./helpers.js";
import { serializeState, deserializeState } from "../src/engine/persist.js";
import { Engine } from "../src/engine/engine.js";
import { Clock } from "../src/engine/clock.js";

const BUY = "SUBMIT_BUY";
const SELL = "SUBMIT_SELL";

describe("T5 • unknown outcomes and restart", () => {
  it("UNKNOWN buy retains obligations, blocks re-entry, reconciles exactly once", async () => {
    const { engine, clock, adapter, dayKey } = makeEngine();
    adapter.scriptFor("ord-1", [
      { kind: "FILL", qty: 3, priceCents: 79 },
      { kind: "OUTCOME", status: "UNKNOWN" },
    ]);
    await entryCrossing(engine, clock);
    const intent = engine.state.buyIntents["intent-1"]!;
    expect(intent.status).toBe("UNKNOWN");
    expect(intent.reservedCashCents).toBeGreaterThan(0);
    expect(engine.state.daily[dayKey]!.filledBuyOrderIds).toHaveLength(1); // partial fill counted once
    expect(engine.state.positions[TICKER]!.qty).toBe(3);

    // re-entry in same contract blocked while unresolved
    await engine.handleEvent(trade(clock, 5, 78));
    await engine.handleEvent(book(clock, 2, STD_BOOK.yes, STD_BOOK.no));
    const r = await engine.handleEvent(trade(clock, 6, 80));
    expect(r.commands.filter((c) => c.type === BUY)).toHaveLength(0);

    // save + reconstruct
    const json = serializeState(engine.state);
    const e2 = Engine.restore(json, clock);
    e2.setMode("LIVE");
    expect(e2.state.buyIntents["intent-1"]!.status).toBe("UNKNOWN");
    expect(e2.state.recoveryPending).toBe(true);
    expect(e2.state.cashCents).toBe(engine.state.cashCents);

    // recovery must not silently resume entries
    await e2.handleEvent(trade(clock, 7, 79, { ticker: "T9", gameId: "G9", id: "n1" }));
    await e2.handleEvent(book(clock, 9, STD_BOOK.yes, STD_BOOK.no, { ticker: "T9", id: "nb1" }));
    const blocked = await e2.handleEvent(trade(clock, 8, 80, { ticker: "T9", gameId: "G9", id: "n2" }));
    expect(blocked.commands.filter((c) => c.type === BUY)).toHaveLength(0);

    // explicit resume, then reconcile: terminal partial + duplicate fill replay
    await e2.handleEvent({ kind: "OPERATOR_ACTION", action: "RESUME", receivedAtMs: clock.nowMs() });
    const fill = {
      kind: "FILL" as const, fillId: "fx-1", orderId: "ord-1", side: "BUY" as const,
      qty: 2, priceCents: 79, feeCents: 2, executedAtMs: clock.nowMs(), receivedAtMs: clock.nowMs(),
    };
    await e2.handleEvent(fill);
    await e2.handleEvent(fill); // duplicate -> ignored
    await e2.handleEvent({
      kind: "ORDER_OUTCOME", orderId: "ord-1", status: "TERMINAL", outcome: "PARTIAL",
      receivedAtMs: clock.nowMs(),
    });
    const p = e2.state.positions[TICKER]!;
    expect(p.qty).toBe(5); // 3 + 2, duplicate not double-counted
    expect(e2.state.daily[dayKey]!.filledBuyOrderIds).toHaveLength(1);
    expect(e2.state.buyIntents["intent-1"]!.status).toBe("PARTIAL_TERMINAL");
    expect(e2.state.buyIntents["intent-1"]!.reservedCashCents).toBe(0);
  });

  it("UNKNOWN exit blocks duplicate sells until reconciled", async () => {
    const { engine, clock, adapter } = makeEngine();
    await entryCrossing(engine, clock);
    adapter.scriptFor("ord-2", [{ kind: "OUTCOME", status: "UNKNOWN" }]);
    await engine.handleEvent(book(clock, 2, [[78, 10]], [[30, 10]])); // trigger -> sell UNKNOWN
    const p = engine.state.positions[TICKER]!;
    expect(p.exit).toBe("EXIT_UNKNOWN");
    // another fresh book must not dispatch a second sell
    const r = await engine.handleEvent(book(clock, 3, [[75, 10]], [[25, 10]]));
    expect(r.commands.filter((c) => c.type === SELL)).toHaveLength(0);
    // reconcile terminal zero-fill remainder -> retry allowed after 2s
    await engine.handleEvent({
      kind: "ORDER_OUTCOME", orderId: "ord-2", status: "TERMINAL", outcome: "ZERO_FILL",
      receivedAtMs: clock.nowMs(),
    });
    clock.advance(3_000);
    const r2 = await engine.handleEvent(book(clock, 4, [[75, 10]], [[25, 10]]));
    expect(r2.commands.filter((c) => c.type === SELL)).toHaveLength(1);
    expect(r2.commands.find((c) => c.type === SELL)!.limitPriceCents).toBe(73);
  });
});

describe("T5 • restore never resubmits and outcomes are idempotent", () => {
  it("no SUBMIT_BUY for the unresolved order after restore; repeated terminal outcome is a no-op", async () => {
    const { engine, clock, adapter } = makeEngine();
    adapter.scriptFor("ord-1", [
      { kind: "FILL", qty: 3, priceCents: 79 },
      { kind: "OUTCOME", status: "UNKNOWN" },
    ]);
    await entryCrossing(engine, clock);
    const e2 = Engine.restore(engine.serialize(), clock);
    e2.setMode("LIVE");
    await e2.handleEvent({ kind: "OPERATOR_ACTION", action: "RESUME", receivedAtMs: clock.nowMs() });
    // new crossing on a different contract -> must not resubmit ord-1
    await e2.handleEvent(trade(clock, 10, 79, { ticker: "T9", gameId: "G9", id: "n1" }));
    await e2.handleEvent(book(clock, 11, STD_BOOK.yes, STD_BOOK.no, { ticker: "T9", id: "nb1" }));
    const r = await e2.handleEvent(trade(clock, 12, 80, { ticker: "T9", gameId: "G9", id: "n2" }));
    for (const c of r.commands) {
      expect((c as { orderId?: string }).orderId).not.toBe("ord-1");
    }
    expect(r.commands.filter((c) => c.type === "SUBMIT_BUY")).toHaveLength(1); // only the new order

    // reconcile ord-1 once, then deliver the same terminal outcome again
    await e2.handleEvent({
      kind: "ORDER_OUTCOME", orderId: "ord-1", status: "TERMINAL", outcome: "PARTIAL",
      receivedAtMs: clock.nowMs(),
    });
    const before = {
      status: e2.state.buyIntents["intent-1"]!.status,
      filledQty: e2.state.buyIntents["intent-1"]!.filledQty,
      cash: e2.state.cashCents,
      count: e2.state.daily[Object.keys(e2.state.daily)[0]!]!.filledBuyOrderIds.length,
    };
    await e2.handleEvent({
      kind: "ORDER_OUTCOME", orderId: "ord-1", status: "TERMINAL", outcome: "PARTIAL",
      receivedAtMs: clock.nowMs(),
    });
    const after = {
      status: e2.state.buyIntents["intent-1"]!.status,
      filledQty: e2.state.buyIntents["intent-1"]!.filledQty,
      cash: e2.state.cashCents,
      count: e2.state.daily[Object.keys(e2.state.daily)[0]!]!.filledBuyOrderIds.length,
    };
    expect(after).toEqual(before);
  });
});
