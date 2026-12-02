import { describe, expect, it } from "vitest";
import { makeEngine, trade, book, mark, STD_BOOK, TICKER, entryCrossing } from "./helpers.js";

const SUBMIT_BUY = "SUBMIT_BUY";

describe("T2 • fee-inclusive sizing and selling depth", () => {
  it("sizes to 6 contracts at 81c effective cost and derives B_entry from the original book", async () => {
    const { engine, clock } = makeEngine({ cashCents: 50_000, D_cents: 50_000 });
    const r = await entryCrossing(engine, clock);
    const cmd = r.commands.find((c) => c.type === SUBMIT_BUY)!;
    expect(cmd.qty).toBe(6); // floor(500/81): 6*81=486 <= 500, 7*81=567 > 500
    expect(cmd.limitPriceCents).toBe(80);
    const intent = Object.values(engine.state.buyIntents)[0]!;
    expect(intent.maxDebitCents).toBe(486);
    expect(intent.entryBook).not.toBeNull();
    // B_entry for 6 contracts from saved book: all 6 fill at 79c bid -> 79c/contract
    const p = engine.state.positions[TICKER]!;
    expect(p.qty).toBe(6);
    expect(p.entryBook).not.toBeNull();
    const snap = engine.snapshot();
    expect(snap.positions[0]!.stopReferenceCents).toBeCloseTo(79, 5);
  });

  it("eligible ask with absent YES selling depth skips (no resize-to-fit)", async () => {
    const { engine, clock } = makeEngine();
    await engine.handleEvent(trade(clock, 1, 79));
    // ask side fine (NO 20 -> ask 80) but YES bids only cover 3 < planned 6 near floor
    await engine.handleEvent(
      book(clock, 1, [[79, 3]], [[20, 10]]),
    );
    const r = await engine.handleEvent(trade(clock, 2, 80));
    expect(r.commands.filter((c) => c.type === SUBMIT_BUY)).toHaveLength(0);
    expect(engine.state.contracts[TICKER]!.skipReason).toBe("DEPTH_INSUFFICIENT");
  });

  it("no NO-bid liquidity (no ask) skips", async () => {
    const { engine, clock } = makeEngine();
    await engine.handleEvent(trade(clock, 1, 79));
    await engine.handleEvent(book(clock, 1, [[79, 10]], []));
    const r = await engine.handleEvent(trade(clock, 2, 80));
    expect(r.commands.filter((c) => c.type === SUBMIT_BUY)).toHaveLength(0);
    expect(engine.state.contracts[TICKER]!.skipReason).toBe("NO_ASK");
  });

  it("deposit and sale never increase frozen D or the per-buy allocation", async () => {
    const { engine, clock, dayKey } = makeEngine({ cashCents: 50_000, D_cents: 50_000 });
    await entryCrossing(engine, clock);
    const before = engine.snapshot();
    expect(before.D_cents).toBe(50_000);
    expect(before.maxBuyDebitCents).toBe(500);
    // $100 deposit: cash +10000, F +10000 -> D unchanged, max debit unchanged
    engine.state.cashCents += 10_000;
    const b = engine.state.baselines[dayKey]!;
    b.externalFlowsCents += 10_000;
    engine.state.liquidationValueCents = engine.state.cashCents;
    const after = engine.snapshot();
    expect(after.D_cents).toBe(50_000);
    expect(after.maxBuyDebitCents).toBe(500);
    expect(after.filledBuysToday).toBe(1);
    const grossAfterDeposit = engine.state.daily[dayKey]!.grossBuyDebitsCents;
    const cashBeforeSale = engine.state.cashCents;
    // A verified sale returns cash. It must not refund today's buy count,
    // gross buy spending, frozen D, or the 1% allocation.
    await engine.handleEvent(book(clock, 2, [[70, 10]], [[30, 10]]));
    const sold = engine.snapshot();
    expect(engine.state.positions[TICKER]!.qty).toBe(0);
    expect(engine.state.cashCents).toBeGreaterThan(cashBeforeSale);
    expect(sold.D_cents).toBe(50_000);
    expect(sold.maxBuyDebitCents).toBe(500);
    expect(sold.filledBuysToday).toBe(1);
    expect(engine.state.daily[dayKey]!.grossBuyDebitsCents).toBe(grossAfterDeposit);
  });
});

describe("T2 • entry book provenance", () => {
  it("persisted entryBook.id equals the book that passed the depth guard", async () => {
    const { engine, clock } = makeEngine();
    await engine.handleEvent(trade(clock, 1, 79));
    await engine.handleEvent(book(clock, 1, STD_BOOK.yes, STD_BOOK.no, { id: "bk-entry-1" }));
    await engine.handleEvent(trade(clock, 2, 80));
    const intent = Object.values(engine.state.buyIntents)[0]!;
    expect(intent.entryBook?.id).toBe("bk-entry-1");
    expect(intent.entryBook?.seq).toBe(1);
  });
});

describe("T2 - pre-dispatch check rejection", () => {
  it("preDispatchCheck=false -> PREFLIGHT_REJECTED, no command, cooldown", async () => {
    const { engine, clock } = makeEngine();
    engine.adapter.preDispatchCheck = async () => false;
    await engine.handleEvent(trade(clock, 1, 79));
    await engine.handleEvent(book(clock, 1, STD_BOOK.yes, STD_BOOK.no));
    const r = await engine.handleEvent(trade(clock, 2, 80));
    expect(r.commands.filter((c) => c.type === "SUBMIT_BUY")).toHaveLength(0);
    expect(engine.state.contracts["T1"]!.skipReason).toBe("PREFLIGHT_REJECTED");
    expect(engine.state.contracts["T1"]!.phase).toBe("COOLDOWN");
  });
});
