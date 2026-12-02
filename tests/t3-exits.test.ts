import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine/engine.js";
import { makeEngine, trade, book, entryCrossing, TICKER, STD_BOOK } from "./helpers.js";
import { serializeState, deserializeState } from "../src/engine/persist.js";

import type { Clock } from "../src/engine/clock.js";
async function openPosition(engine: Engine, clock: Clock) {
  await entryCrossing(engine, clock);
  return engine.state.positions[TICKER]!;
}

import type { EngineCommand } from "../src/engine/types.js";
function sellCmds(result: { commands: EngineCommand[] }) {
  return result.commands.filter((c) => c.type === "SUBMIT_SELL");
}

describe("T3 • fixed, latched exits", () => {
  it("equality at B_entry does not exit; a sufficient fresh bid does", async () => {
    const { engine, clock } = makeEngine();
    await openPosition(engine, clock);
    const p = engine.state.positions[TICKER]!;
    expect(p.qty).toBe(6);
    // B_entry = 79c/contract. Fresh book still offering 79c bids -> B(q)=79 -> equality, no trigger
    const eq = await engine.handleEvent(book(clock, 2, [[79, 10]], [[25, 10]]));
    expect(sellCmds(eq)).toHaveLength(0);
    expect(p.exit).toBe("NONE");
    // drop to 78c bids -> B(q)=78 < 79 -> latch + sell at floor(78-2)=76
    const trig = await engine.handleEvent(book(clock, 3, [[78, 10]], [[30, 10]]));
    expect(sellCmds(trig)).toHaveLength(1);
    expect(sellCmds(trig)[0]!.limitPriceCents).toBe(76);
    expect(p.exit).not.toBe("NONE");
  });

  it("partial sale stays latched through an 85c rebound", async () => {
    const { engine, clock, adapter } = makeEngine();
    // script the sell: partial 3 then terminal remainder
    await entryCrossing(engine, clock);
    // orderIds: ord-1 buy; next sell will be ord-2
    adapter.scriptFor("ord-2", [
      { kind: "FILL", qty: 3, priceCents: 76 },
      { kind: "OUTCOME", status: "TERMINAL", outcome: "PARTIAL" },
    ]);
    const p = engine.state.positions[TICKER]!;
    await engine.handleEvent(book(clock, 2, [[78, 10]], [[30, 10]])); // trigger
    expect(p.qty).toBe(3);
    expect(p.exit).toBe("EXIT_PENDING");
    // rebound to 85c bids — must NOT un-latch; latched retry still sells remainder
    clock.advance(3_000);
    const rebound = await engine.handleEvent(book(clock, 3, [[85, 10]], [[15, 10]]));
    expect(sellCmds(rebound).length).toBeGreaterThanOrEqual(1);
    expect(p.exit).not.toBe("NONE");
    expect(p.qty).toBe(0); // remainder sold; never returned to HOLD
  });

  it("retries a reconciled remainder from the fresh bid after 2s", async () => {
    const { engine, clock, adapter } = makeEngine();
    await entryCrossing(engine, clock);
    adapter.scriptFor("ord-2", [
      { kind: "FILL", qty: 3, priceCents: 76 },
      { kind: "OUTCOME", status: "TERMINAL", outcome: "PARTIAL" },
    ]);
    const p = engine.state.positions[TICKER]!;
    await engine.handleEvent(book(clock, 2, [[78, 10]], [[30, 10]]));
    expect(p.qty).toBe(3);
    expect(p.exit).toBe("EXIT_PENDING");
    clock.advance(2_000);
    // Fresh best bid is 75c, so the retry is priced at floor(75-2)=73, not entry-2.
    const retry = await engine.handleEvent(book(clock, 3, [[75, 10]], [[25, 10]]));
    expect(sellCmds(retry)).toHaveLength(1);
    expect(sellCmds(retry)[0]!.qty).toBe(3);
    expect(sellCmds(retry)[0]!.limitPriceCents).toBe(73);
  });

  it("75c best bid permits a 73c limit; no bids blocks rather than sells", async () => {
    const { engine, clock } = makeEngine();
    await entryCrossing(engine, clock);
    const p = engine.state.positions[TICKER]!;
    await engine.handleEvent(book(clock, 2, [[75, 10]], [[25, 10]]));
    const sells = engine.state.sellIntents;
    const last = Object.values(sells).at(-1)!;
    expect(last.limitPriceCents).toBe(73);
    expect(p.qty).toBe(0); // default full fill closed it

    // second scenario: no bids -> EXIT_BLOCKED, no sell command
    const f2 = makeEngine();
    await entryCrossing(f2.engine, f2.clock);
    const p2 = f2.engine.state.positions[TICKER]!;
    const r = await f2.engine.handleEvent(book(f2.clock, 2, [], [[30, 10]]));
    expect(sellCmds(r)).toHaveLength(0);
    expect(p2.exit).toBe("EXIT_BLOCKED");
    expect(p2.qty).toBe(6);
  });

  it("stale book does not mark or trigger", async () => {
    const { engine, clock } = makeEngine();
    await entryCrossing(engine, clock);
    const p = engine.state.positions[TICKER]!;
    const stale = book(clock, 2, [[50, 10]], [[50, 10]], {
      executedAtMs: clock.nowMs() - 5_000,
      receivedAtMs: clock.nowMs() - 5_000,
    });
    const r = await engine.handleEvent(stale);
    expect(sellCmds(r)).toHaveLength(0);
    expect(p.exit).toBe("NONE");
  });

  it("never sells more than verified owned quantity", async () => {
    const { engine, clock, adapter } = makeEngine();
    await entryCrossing(engine, clock);
    adapter.scriptFor("ord-2", [{ kind: "OUTCOME", status: "UNKNOWN" }]);
    const p = engine.state.positions[TICKER]!;
    const cashBefore = engine.state.cashCents;
    const trig = await engine.handleEvent(book(clock, 2, [[78, 10]], [[30, 10]]));
    expect(sellCmds(trig)).toHaveLength(1);
    expect(sellCmds(trig)[0]!.qty).toBe(6);
    expect(p.qty).toBe(6);
    // A fill report larger than verified ownership is clipped to the 6 owned.
    await engine.handleEvent({
      kind: "FILL",
      fillId: "overfill-1",
      orderId: "ord-2",
      side: "SELL",
      qty: 100,
      priceCents: 76,
      feeCents: 100,
      executedAtMs: clock.nowMs(),
      receivedAtMs: clock.nowMs(),
    });
    expect(p.qty).toBe(0);
    expect(engine.state.cashCents - cashBefore).toBe(6 * 76 - 6);
    expect(Object.values(engine.state.sellIntents)[0]!.filledQty).toBe(6);
    const flatCash = engine.state.cashCents;
    await engine.handleEvent({
      kind: "FILL",
      fillId: "overfill-2",
      orderId: "ord-2",
      side: "SELL",
      qty: 6,
      priceCents: 76,
      feeCents: 6,
      executedAtMs: clock.nowMs(),
      receivedAtMs: clock.nowMs(),
    });
    expect(p.qty).toBe(0);
    expect(engine.state.cashCents).toBe(flatCash);
  });

  it("B_entry reference survives save/load", async () => {
    const { engine, clock } = makeEngine();
    await entryCrossing(engine, clock);
    const before = engine.snapshot().positions[0]!.stopReferenceCents;
    const json = serializeState(engine.state);
    const restored = deserializeState(json);
    const e2 = new Engine({ clock, state: restored });
    e2.setMode("LIVE");
    e2.state.liquidationValueCents = e2.state.cashCents;
    const after = e2.snapshot().positions[0]!.stopReferenceCents;
    expect(after).toBe(before);
    expect(e2.state.recoveryPending).toBe(true);
  });
});

describe("T3 • retry timing and oversell", () => {
  it("sell retry blocked at +1999ms, allowed at +2000ms", async () => {
    const { engine, clock, adapter } = makeEngine();
    await entryCrossing(engine, clock);
    adapter.scriptFor("ord-2", [
      { kind: "FILL", qty: 3, priceCents: 76 },
      { kind: "OUTCOME", status: "TERMINAL", outcome: "PARTIAL" },
    ]);
    const p = engine.state.positions[TICKER]!;
    await engine.handleEvent(book(clock, 2, [[78, 10]], [[30, 10]])); // trigger+partial
    expect(p.qty).toBe(3);
    const retryAt = p.nextSellAttemptAtMs;
    // book 1ms before retry time -> blocked
    clock.set(retryAt - 1);
    const early = await engine.handleEvent(book(clock, 3, [[75, 10]], [[25, 10]]));
    expect(sellCmds(early)).toHaveLength(0);
    // exactly at retry time -> allowed
    clock.set(retryAt);
    const onTime = await engine.handleEvent(book(clock, 4, [[75, 10]], [[25, 10]]));
    expect(sellCmds(onTime)).toHaveLength(1);
    expect(sellCmds(onTime)[0]!.qty).toBe(3);
  });

  it("4 owned, 3 sold -> next sell qty is exactly 1", async () => {
    const { engine, clock, adapter } = makeEngine();
    adapter.scriptFor("ord-1", [
      { kind: "FILL", qty: 4, priceCents: 79 },
      { kind: "OUTCOME", status: "TERMINAL", outcome: "PARTIAL" },
    ]);
    adapter.scriptFor("ord-2", [
      { kind: "FILL", qty: 3, priceCents: 76 },
      { kind: "OUTCOME", status: "TERMINAL", outcome: "PARTIAL" },
    ]);
    await entryCrossing(engine, clock);
    const p = engine.state.positions[TICKER]!;
    expect(p.qty).toBe(4);
    await engine.handleEvent(book(clock, 2, [[78, 10]], [[30, 10]])); // sell 3 of 4
    expect(p.qty).toBe(1);
    clock.advance(3_000);
    const r = await engine.handleEvent(book(clock, 3, [[75, 10]], [[25, 10]]));
    const sells = sellCmds(r);
    expect(sells).toHaveLength(1);
    expect(sells[0]!.qty).toBe(1); // never more than verified owned remainder
  });

  it("UNKNOWN buy blocks any sell until reconciled", async () => {
    const { engine, clock, adapter } = makeEngine();
    adapter.scriptFor("ord-1", [
      { kind: "FILL", qty: 3, priceCents: 79 },
      { kind: "OUTCOME", status: "UNKNOWN" },
    ]);
    await entryCrossing(engine, clock);
    const p = engine.state.positions[TICKER]!;
    expect(p.qty).toBe(3);
    const crash = await engine.handleEvent(book(clock, 2, [[70, 10]], [[30, 10]]));
    expect(sellCmds(crash)).toHaveLength(0); // BUY_UNRESOLVED
    expect(p.pendingSellOrderId).toBeNull();
    // reconcile -> sell permitted on next fresh book after retry delay
    await engine.handleEvent({
      kind: "ORDER_OUTCOME", orderId: "ord-1", status: "TERMINAL", outcome: "PARTIAL",
      receivedAtMs: clock.nowMs(),
    });
    clock.advance(3_000);
    const ok = await engine.handleEvent(book(clock, 3, [[70, 10]], [[30, 10]]));
    expect(sellCmds(ok)).toHaveLength(1);
  });
});
