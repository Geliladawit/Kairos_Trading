import { describe, expect, it } from "vitest";
import { makeEngine, trade, book, entryCrossing, seedFilledBuys, TICKER, GAME, STD_BOOK } from "./helpers.js";
import { exposureCents, pendingEntrySlots } from "../src/engine/ledger.js";

const BUY = "SUBMIT_BUY";
const SELL = "SUBMIT_SELL";

import type { EngineCommand } from "../src/engine/types.js";
function buys(r: { commands: EngineCommand[] }) {
  return r.commands.filter((c) => c.type === BUY);
}

async function armAndBook(engine: any, clock: any, ticker: string, seqBase: number, gameId = GAME) {
  await engine.handleEvent(trade(clock, seqBase, 79, { ticker, gameId, id: `low-${ticker}` }));
  await engine.handleEvent(
    book(clock, seqBase, STD_BOOK.yes, STD_BOOK.no, { ticker, id: `bk-${ticker}` }),
  );
}

describe("T4 • quota, exposure and concurrent requests", () => {
  it("99 filled buys: two concurrent crossings admit at most one", async () => {
    const { engine, clock, dayKey } = makeEngine();
    // seed 99 distinct filled buy orders today
    seedFilledBuys(engine, dayKey, 99);
    // arm two different contracts
    await armAndBook(engine, clock, "T1", 1);
    await armAndBook(engine, clock, "T2", 1);
    const [r1, r2] = await Promise.all([
      engine.handleEvent(trade(clock, 2, 80, { ticker: "T1", id: "x1" })),
      engine.handleEvent(trade(clock, 2, 80, { ticker: "T2", id: "x2" })),
    ]);
    expect(buys(r1).length + buys(r2).length).toBe(1);
    const loser = buys(r1).length ? r2 : r1;
    expect(engine.state.contracts[buys(r1).length ? "T2" : "T1"]!.skipReason).toBe("ENTRY_LIMIT_REACHED");
    void loser;
  });

  it("partial first fill converts the reserved slot into the 100th count; later fills add none", async () => {
    const { engine, clock, dayKey, adapter } = makeEngine();
    seedFilledBuys(engine, dayKey, 99);
    adapter.scriptFor("ord-1", [{ kind: "FILL", qty: 3, priceCents: 79 }]);
    const r = await entryCrossing(engine, clock);
    expect(buys(r)).toHaveLength(1);
    const intent = engine.state.buyIntents["intent-1"]!;
    expect(intent.status).toBe("PARTIAL");
    expect(intent.reservedSlot).toBe(false);
    expect(pendingEntrySlots(engine.state)).toBe(0);
    expect(engine.state.daily[dayKey]!.filledBuyOrderIds).toHaveLength(100);
    // Owned cost plus the leftover reservation equals the original maximum.
    expect(exposureCents(engine.state).total).toBe(intent.maxDebitCents);
    await engine.handleEvent({
      kind: "FILL",
      fillId: "later-fill",
      orderId: "ord-1",
      side: "BUY",
      qty: 1,
      priceCents: 79,
      feeCents: 1,
      executedAtMs: clock.nowMs(),
      receivedAtMs: clock.nowMs(),
    });
    expect(engine.state.daily[dayKey]!.filledBuyOrderIds).toHaveLength(100);
    expect(exposureCents(engine.state).total).toBe(intent.maxDebitCents);
    // a further entry is now blocked even though only part of the order is owned
    await armAndBook(engine, clock, "T2", 5);
    const r2 = await engine.handleEvent(trade(clock, 6, 80, { ticker: "T2", id: "x9" }));
    expect(buys(r2)).toHaveLength(0);
    expect(engine.state.contracts["T2"]!.skipReason).toBe("ENTRY_LIMIT_REACHED");
  });

  it("confirmed whole-order zero-fill releases the unused slot", async () => {
    const { engine, clock, dayKey, adapter } = makeEngine();
    seedFilledBuys(engine, dayKey, 99);
    adapter.scriptFor("ord-1", [{ kind: "OUTCOME", status: "TERMINAL", outcome: "ZERO_FILL" }]);
    const r = await entryCrossing(engine, clock);
    expect(buys(r)).toHaveLength(1);
    expect(engine.state.daily[dayKey]!.filledBuyOrderIds).toHaveLength(99); // released, not counted
    // cooldown blocks immediate re-entry; after 60s a new low+crossing works
    clock.advance(61_000);
    await engine.handleEvent(trade(clock, 5, 78));
    await engine.handleEvent(book(clock, 2, STD_BOOK.yes, STD_BOOK.no));
    const r2 = await engine.handleEvent(trade(clock, 6, 80));
    expect(buys(r2)).toHaveLength(1);
  });

  it("at 100 filled buys a protective exit still works", async () => {
    const { engine, clock, dayKey } = makeEngine();
    seedFilledBuys(engine, dayKey, 99);
    await entryCrossing(engine, clock); // becomes the 100th
    expect(engine.state.daily[dayKey]!.filledBuyOrderIds).toHaveLength(100);
    const r = await engine.handleEvent(book(clock, 2, [[70, 10]], [[30, 10]]));
    expect(r.commands.filter((c) => c.type === SELL)).toHaveLength(1);
    expect(engine.state.positions[TICKER]!.qty).toBe(0);
  });

  it("exposure caps: equality allowed, one cent above rejected (total and per-game)", async () => {
    // total cap = 20% of 50000 = 10000c. Seed owned exposure 9919c; +81c debit = 10000 exactly.
    const { engine, clock } = makeEngine();
    await entryCrossing(engine, clock); // position cost ~486
    const p = engine.state.positions[TICKER]!;
    p.costCents = 9919; // synthetic committed cost
    // new contract T2, same sizing -> projected 9919+486 > 10000 -> sizing shrinks qty to floor((10000-9919)/81)=1
    await armAndBook(engine, clock, "T2", 5, "G2");
    const r = await engine.handleEvent(trade(clock, 6, 80, { ticker: "T2", gameId: "G2", id: "e1" }));
    const cmd = buys(r)[0];
    // floor(81/81)=1 contract allowed -> 9919+81=10000 equality
    expect(cmd?.qty).toBe(1);
    // now bump cost so even 1 contract exceeds: 9920 -> headroom 80 < 81 -> skip
    p.costCents = 9920;
    await armAndBook(engine, clock, "T3", 9, "G3");
    const r2 = await engine.handleEvent(trade(clock, 10, 80, { ticker: "T3", gameId: "G3", id: "e2" }));
    expect(buys(r2)).toHaveLength(0);
    expect(engine.state.contracts["T3"]!.skipReason).toBe("EXPOSURE_CAP");
  });

  it("per-game cap aggregates two tickers of the same game", async () => {
    const { engine, clock } = makeEngine();
    await entryCrossing(engine, clock); // T1/G1 cost ~486
    const p = engine.state.positions[TICKER]!;
    p.costCents = 950; // near per-game cap of 1000
    await armAndBook(engine, clock, "T2", 5, GAME); // same gameId
    const r = await engine.handleEvent(trade(clock, 6, 80, { ticker: "T2", id: "g1" }));
    expect(buys(r)).toHaveLength(0); // 950+486 > 1000 and even 1*81 -> 1031 > 1000
    expect(engine.state.contracts["T2"]!.skipReason).toBe("EXPOSURE_CAP");
  });
});

import type { Position } from "../src/engine/types.js";

function seedPosition(state: any, contractId: string, gameId: string, qty: number, costCents: number) {
  state.positions[contractId] = {
    contractId, gameId, qty, costCents, totalBuyQty: qty, totalSellQty: 0,
    exit: "NONE", entryBook: null, entryBookSeq: 0, entryBookAtMs: 0,
    stopThresholdProceeds: null, stopLatchedAtMs: null, nextSellAttemptAtMs: 0,
    pendingSellOrderId: null, closedAtMs: null,
  } as Position;
}

/** Create a real UNKNOWN buy (maxDebit 486, slot reserved) via scripted adapter. */
async function pendingUnknownBuy(engine: any, clock: any, adapter: any, ticker = "T1", gameId = GAME, seqBase = 1) {
  adapter.scriptFor("ord-1", [{ kind: "OUTCOME", status: "UNKNOWN" }]);
  await engine.handleEvent(trade(clock, seqBase, 79, { ticker, gameId, id: `low-${ticker}` }));
  await engine.handleEvent(book(clock, seqBase, STD_BOOK.yes, STD_BOOK.no, { ticker, id: `bk-${ticker}` }));
  await engine.handleEvent(trade(clock, seqBase + 1, 80, { ticker, gameId, id: `x-${ticker}` }));
}

describe("T4 • cap boundaries with pending reservations and slot limits", () => {
  it("total exposure: equality allowed, +1c rejected, pending reservation counted", async () => {
    // pending UNKNOWN buy contributes maxDebit 486 to exposure
    const eq = makeEngine();
    await pendingUnknownBuy(eq.engine, eq.clock, eq.adapter);
    seedPosition(eq.engine.state, "TP", "GT", 1, 9433); // 486+9433=9919; +81=10000 equality
    await armAndBook(eq.engine, eq.clock, "T2", 5, "G2");
    const r = await eq.engine.handleEvent(trade(eq.clock, 6, 80, { ticker: "T2", gameId: "G2", id: "eq1" }));
    expect(buys(r)).toHaveLength(1);
    expect(buys(r)[0]!.qty).toBe(1);

    const over = makeEngine();
    await pendingUnknownBuy(over.engine, over.clock, over.adapter);
    seedPosition(over.engine.state, "TP", "GT", 1, 9434); // 486+9434=9920; +81>10000
    await armAndBook(over.engine, over.clock, "T2", 5, "G2");
    const r2 = await over.engine.handleEvent(trade(over.clock, 6, 80, { ticker: "T2", gameId: "G2", id: "ov1" }));
    expect(buys(r2)).toHaveLength(0);
    expect(over.engine.state.contracts["T2"]!.skipReason).toBe("EXPOSURE_CAP");
  });

  it("per-game exposure: equality allowed, +1c rejected, pending reservation counted", async () => {
    const eq = makeEngine();
    // pending buy and new contract share game G2; position cost 433 -> 486+433=919; +81=1000
    await pendingUnknownBuy(eq.engine, eq.clock, eq.adapter, "T1", "G2");
    seedPosition(eq.engine.state, "TP", "G2", 1, 433);
    await armAndBook(eq.engine, eq.clock, "T2", 5, "G2");
    const r = await eq.engine.handleEvent(trade(eq.clock, 6, 80, { ticker: "T2", gameId: "G2", id: "pg-eq" }));
    expect(buys(r)).toHaveLength(1);
    expect(buys(r)[0]!.qty).toBe(1);

    const over = makeEngine();
    await pendingUnknownBuy(over.engine, over.clock, over.adapter, "T1", "G2");
    seedPosition(over.engine.state, "TP", "G2", 1, 434); // 486+434=920; +81>1000
    await armAndBook(over.engine, over.clock, "T2", 5, "G2");
    const r2 = await over.engine.handleEvent(trade(over.clock, 6, 80, { ticker: "T2", gameId: "G2", id: "pg-ov" }));
    expect(buys(r2)).toHaveLength(0);
    expect(over.engine.state.contracts["T2"]!.skipReason).toBe("EXPOSURE_CAP");
  });

  it("contract slots: 20 occupied -> SLOTS_FULL; 19 -> allowed", async () => {
    const full = makeEngine();
    await pendingUnknownBuy(full.engine, full.clock, full.adapter); // 1 slot
    for (let i = 0; i < 19; i++) seedPosition(full.engine.state, `P${i}`, `SG${i}`, 1, 0);
    await armAndBook(full.engine, full.clock, "T2", 5, "G2");
    const r = await full.engine.handleEvent(trade(full.clock, 6, 80, { ticker: "T2", gameId: "G2", id: "s-full" }));
    expect(buys(r)).toHaveLength(0);
    expect(full.engine.state.contracts["T2"]!.skipReason).toBe("SLOTS_FULL");

    const open = makeEngine();
    await pendingUnknownBuy(open.engine, open.clock, open.adapter);
    for (let i = 0; i < 18; i++) seedPosition(open.engine.state, `P${i}`, `SG${i}`, 1, 0);
    await armAndBook(open.engine, open.clock, "T2", 5, "G2");
    const r2 = await open.engine.handleEvent(trade(open.clock, 6, 80, { ticker: "T2", gameId: "G2", id: "s-open" }));
    expect(buys(r2)).toHaveLength(1);
  });
});

describe("T4 • CONTRACT_BUSY admission blocks", () => {
  /** Force a contract's signal into CONSUMED-adjacent ARMED state so a crossing
   *  reaches evaluateEntry even though the contract already has open activity. */
  async function forceCrossing(engine: any, clock: any, ticker: string) {
    const sig = engine.state.contracts[ticker];
    sig.phase = "ARMED";
    sig.armedLowPriceCents = 79;
    sig.armExpiresAtMs = clock.nowMs() + 60_000;
    sig.lastTradePriceCents = 79;
    sig.lastTradeSeq = 100;
    return engine.handleEvent(trade(clock, 101, 80, { ticker, id: `force-${ticker}` }));
  }

  it("open position -> CONTRACT_BUSY, no command, no reservation", async () => {
    const { engine, clock } = makeEngine();
    await entryCrossing(engine, clock); // position open on T1
    const intentsBefore = Object.keys(engine.state.buyIntents).length;
    const r = await forceCrossing(engine, clock, "T1");
    expect(r.commands.filter((c: any) => c.type === "SUBMIT_BUY")).toHaveLength(0);
    expect(Object.keys(engine.state.buyIntents)).toHaveLength(intentsBefore);
    expect(engine.state.contracts["T1"]!.skipReason).toBe("CONTRACT_BUSY");
  });

  it("UNKNOWN intent -> CONTRACT_BUSY, no command, reservation unchanged", async () => {
    const { engine, clock, adapter } = makeEngine();
    adapter.scriptFor("ord-1", [
      { kind: "FILL", qty: 3, priceCents: 79 },
      { kind: "OUTCOME", status: "UNKNOWN" },
    ]);
    await entryCrossing(engine, clock);
    const reservedBefore = engine.state.buyIntents["intent-1"]!.reservedCashCents;
    const r = await forceCrossing(engine, clock, "T1");
    expect(r.commands.filter((c: any) => c.type === "SUBMIT_BUY")).toHaveLength(0);
    expect(engine.state.buyIntents["intent-1"]!.reservedCashCents).toBe(reservedBefore);
    expect(engine.state.contracts["T1"]!.skipReason).toBe("CONTRACT_BUSY");
  });
});
