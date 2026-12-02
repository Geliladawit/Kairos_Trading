import { describe, expect, it } from "vitest";
import { makeEngine, trade, book, mark, op, entryCrossing, TICKER, STD_BOOK } from "./helpers.js";
import { serializeState, deserializeState } from "../src/engine/persist.js";
import { Engine } from "../src/engine/engine.js";
import type { Mode } from "../src/engine/types.js";

async function tryEntry(engine: any, clock: any) {
  await armAndBook(engine, clock, "TX", 20);
  return engine.handleEvent(trade(clock, 21, 80, { ticker: "TX", gameId: "GX", id: "cx" }));
}
async function armAndBook(engine: any, clock: any, ticker: string, seq: number) {
  await engine.handleEvent(trade(clock, seq, 79, { ticker, gameId: "GX", id: `low-${ticker}` }));
  await engine.handleEvent(book(clock, seq, STD_BOOK.yes, STD_BOOK.no, { ticker, id: `bk-${ticker}` }));
}

describe("T6 • modes and loss halt", () => {
  it("PAUSE transitions: LIVE->EXIT_ONLY, EXIT_ONLY idempotent, OFF/STOPPING/DEMO unchanged", async () => {
    // LIVE -> EXIT_ONLY
    const a = makeEngine({ mode: "LIVE" });
    await a.engine.handleEvent(op(a.clock, "PAUSE"));
    expect(a.engine.state.mode).toBe("EXIT_ONLY");
    // repeated -> stays, no duplicate intents
    await a.engine.handleEvent(op(a.clock, "PAUSE"));
    expect(a.engine.state.mode).toBe("EXIT_ONLY");
    // OFF unchanged
    const b = makeEngine({ mode: "OFF" });
    await b.engine.handleEvent(op(b.clock, "PAUSE"));
    expect(b.engine.state.mode).toBe("OFF");
    // STOPPING unchanged
    const c = makeEngine({ mode: "STOPPING" });
    await c.engine.handleEvent(op(c.clock, "PAUSE"));
    expect(c.engine.state.mode).toBe("STOPPING");
    // DEMO cannot activate production management
    const d = makeEngine({ mode: "DEMO" });
    await d.engine.handleEvent(op(d.clock, "PAUSE"));
    expect(d.engine.state.mode).toBe("DEMO");
  });

  it("OFF emits no write commands; DEMO emits only demo-tagged; STOPPING only cancels", async () => {
    const off = makeEngine({ mode: "OFF" });
    const rOff = await tryEntry(off.engine, off.clock);
    expect(rOff.commands).toHaveLength(0);

    const demo = makeEngine({ mode: "DEMO" });
    const rDemo = await tryEntry(demo.engine, demo.clock);
    for (const c of rDemo.commands) expect(c.mode).toBe("DEMO");

    const stop = makeEngine({ mode: "STOPPING" });
    const rStop = await tryEntry(stop.engine, stop.clock);
    for (const c of rStop.commands) expect(c.type).toBe("CANCEL_ORDER");
  });

  it("loss halt: equality at 5% of E0 latches; $76k? no — L=7600 does not", async () => {
    // E0=50000, F=0, C=40000, L=7500 -> loss = 50000-40000-7500 = 2500 = 5% -> halt
    const h = makeEngine({ cashCents: 40_000, E0_cents: 50_000, liquidationCents: 7_500 });
    await h.engine.handleEvent(mark(h.clock, 7_500));
    expect(h.engine.state.riskHalted).toBe(true);
    expect(h.engine.state.mode).toBe("EXIT_ONLY"); // was LIVE
    // new buys blocked
    const r = await tryEntry(h.engine, h.clock);
    for (const c of r.commands) expect(c.type).not.toBe("SUBMIT_BUY");

    // L=7600 -> loss 2400 < 2500 -> no halt
    const n = makeEngine({ cashCents: 40_000, E0_cents: 50_000, liquidationCents: 7_600 });
    await n.engine.handleEvent(mark(n.clock, 7_600));
    expect(n.engine.state.riskHalted).toBe(false);
    expect(n.engine.state.mode).toBe("LIVE");
  });

  it("halt preserves latched exits, does not close untriggered positions, survives restart", async () => {
    const { engine, clock } = makeEngine({ cashCents: 40_000, E0_cents: 50_000, liquidationCents: 40_000 });
    await entryCrossing(engine, clock); // position opens, loss still 0
    // crash L to trigger halt: loss = 50000 - (50000-debit) - L
    // cash after buy = 40000-480 = 39520; L = 7980 -> loss = 50000-39520-7980 = 2500
    engine.state.liquidationValueCents = 7_980;
    await engine.handleEvent(mark(clock, 7_980));
    expect(engine.state.riskHalted).toBe(true);
    expect(engine.state.mode).toBe("EXIT_ONLY");
    const p = engine.state.positions[TICKER]!;
    expect(p.qty).toBe(6); // not force-closed
    expect(p.exit).toBe("NONE"); // untriggered stays held
    // latched exit still permitted: crash the book
    await engine.handleEvent(book(clock, 2, [[70, 10]], [[30, 10]]));
    expect(p.exit).not.toBe("NONE");
    // survives save/load; RESUME cannot clear same-day halt or restart buys
    const e2 = Engine.restore(serializeState(engine.state), clock);
    expect(e2.state.mode).toBe("EXIT_ONLY"); // mode persisted through halt
    expect(e2.state.riskHalted).toBe(true);
    await e2.handleEvent(op(clock, "RESUME"));
    expect(e2.state.mode).toBe("EXIT_ONLY"); // halt keeps it out of LIVE
    expect(e2.state.riskHalted).toBe(true);
  });

  it("deposit plus matching cash does not hide the loss", async () => {
    const { engine, clock, dayKey } = makeEngine({
      cashCents: 40_000, E0_cents: 50_000, liquidationCents: 7_500,
    });
    await engine.handleEvent(mark(clock, 7_500));
    expect(engine.state.riskHalted).toBe(true);
    // +$100 external allocation and the matching cash increase.
    // loss = 50000 + 10000 - 50000 - 7500 = 2500, still at the halt.
    engine.state.cashCents += 10_000;
    engine.state.baselines[dayKey]!.externalFlowsCents += 10_000;
    await engine.handleEvent(mark(clock, 7_500));
    expect(engine.snapshot().dailyLossCents).toBe(2_500);
    expect(engine.state.riskHalted).toBe(true);
    const r = await tryEntry(engine, clock);
    expect(r.commands.filter((c: { type: string }) => c.type === "SUBMIT_BUY")).toHaveLength(0);
  });
});

describe("T6 • daily loss arithmetic (L = holdings liquidation only)", () => {
  it("E0=50000, F=0, C=49985, L=0 -> daily loss = 15", async () => {
    const { engine } = makeEngine({ cashCents: 49_985, liquidationCents: 0 });
    const snap = engine.snapshot();
    expect(snap.dailyLossCents).toBe(15);
    expect(snap.lossHaltThresholdCents).toBe(2_500);
    expect(engine.state.riskHalted).toBe(false);
  });
});

describe("T6 - DEMO isolation and UNKNOWN-order operator actions", () => {
  it("DEMO buy + fill leaves production ledger completely unchanged", async () => {
    const { engine, clock } = makeEngine({ mode: "DEMO" });
    engine.demo!.state.cashCents = 50_000;
    engine.demo!.state.liquidationValueCents = 50_000;
    const prodBefore = JSON.stringify({
      cash: engine.state.cashCents,
      daily: engine.state.daily,
      positions: engine.state.positions,
      buyIntents: engine.state.buyIntents,
      sellIntents: engine.state.sellIntents,
    });
    const r = await entryCrossing(engine, clock);
    expect(r.commands.filter((c) => c.type === "SUBMIT_BUY")).toHaveLength(1);
    expect(r.commands[0]!.mode).toBe("DEMO");
    expect(engine.demo!.state.positions["T1"]!.qty).toBe(6);
    expect(engine.demo!.state.cashCents).toBeLessThan(50_000);
    expect(JSON.stringify({
      cash: engine.state.cashCents,
      daily: engine.state.daily,
      positions: engine.state.positions,
      buyIntents: engine.state.buyIntents,
      sellIntents: engine.state.sellIntents,
    })).toBe(prodBefore);
  });

  it("UNKNOWN buy + PAUSE retains reservation; STOP emits CANCEL and reconciles", async () => {
    const { engine, clock, adapter } = makeEngine({ mode: "LIVE" });
    adapter.scriptFor("ord-1", [
      { kind: "FILL", qty: 3, priceCents: 79 },
      { kind: "OUTCOME", status: "UNKNOWN" },
    ]);
    await entryCrossing(engine, clock);
    const intent = engine.state.buyIntents["intent-1"]!;
    expect(intent.status).toBe("UNKNOWN");
    expect(intent.reservedCashCents).toBeGreaterThan(0);

    const pause = await engine.handleEvent(op(clock, "PAUSE"));
    expect(engine.state.mode).toBe("EXIT_ONLY");
    expect(pause.commands.filter((c) => c.type === "SUBMIT_BUY" || c.type === "SUBMIT_SELL")).toHaveLength(0);
    expect(intent.status).toBe("UNKNOWN");
    expect(intent.reservedCashCents).toBeGreaterThan(0);

    const stop = await engine.handleEvent(op(clock, "STOP"));
    expect(engine.state.mode).toBe("STOPPING");
    expect(stop.commands.filter((c) => c.type === "SUBMIT_BUY" || c.type === "SUBMIT_SELL")).toHaveLength(0);
    const cancelOutcome = stop.adapterEvents.find(
      (e) => e.kind === "ORDER_OUTCOME" && (e as { outcome?: string }).outcome === "CANCELLED",
    );
    expect(cancelOutcome).toBeDefined();
    expect(intent.reservedCashCents).toBe(0);
    expect(["CANCELLED", "PARTIAL_TERMINAL"]).toContain(intent.status);
  });
});

describe("T6 - latch changes during the pre-dispatch await", () => {
  it("PAUSE-equivalent mode flip during await -> MODE_CHANGED, no command", async () => {
    const { engine, clock } = makeEngine({ mode: "LIVE" });
    engine.adapter.preDispatchCheck = async () => {
      engine.setMode("EXIT_ONLY"); // simulate operator action landing mid-await
      return true;
    };
    await armAndBook(engine, clock, "TX", 20);
    const r = await engine.handleEvent(trade(clock, 21, 80, { ticker: "TX", gameId: "GX", id: "cx" }));
    expect(r.commands.filter((c) => c.type === "SUBMIT_BUY")).toHaveLength(0);
    expect(engine.state.contracts["TX"]!.skipReason).toBe("MODE_CHANGED");
  });

  it("riskHalted set during await -> MODE_CHANGED, no command", async () => {
    const { engine, clock } = makeEngine({ mode: "LIVE" });
    engine.adapter.preDispatchCheck = async () => {
      engine.state.riskHalted = true;
      engine.state.riskHaltReason = "test";
      return true;
    };
    await armAndBook(engine, clock, "TX", 20);
    const r = await engine.handleEvent(trade(clock, 21, 80, { ticker: "TX", gameId: "GX", id: "cx" }));
    expect(r.commands.filter((c) => c.type === "SUBMIT_BUY")).toHaveLength(0);
    expect(engine.state.contracts["TX"]!.skipReason).toBe("MODE_CHANGED");
  });
});

describe("T6 - DEMO operator actions stay demo-local", () => {
  it("PAUSE and RESUME in DEMO leave production mode/ledger/halt untouched", async () => {
    const { engine, clock } = makeEngine({ mode: "DEMO" });
    engine.demo!.state.cashCents = 50_000;
    engine.demo!.state.liquidationValueCents = 50_000;
    const prodBefore = JSON.stringify({
      mode: engine.state.mode, cash: engine.state.cashCents,
      daily: engine.state.daily, positions: engine.state.positions,
      riskHalted: engine.state.riskHalted,
    });
    await engine.handleEvent(op(clock, "PAUSE"));
    await engine.handleEvent(op(clock, "RESUME"));
    expect(JSON.stringify({
      mode: engine.state.mode, cash: engine.state.cashCents,
      daily: engine.state.daily, positions: engine.state.positions,
      riskHalted: engine.state.riskHalted,
    })).toBe(prodBefore);
    expect(engine.state.mode).toBe("DEMO");
    expect(engine.demo!.state.mode).toBe("DEMO");
  });
});
