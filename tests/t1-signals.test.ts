import { describe, expect, it } from "vitest";
import { makeEngine, trade, book, STD_BOOK, TICKER } from "./helpers.js";

import type { EngineCommand } from "../src/engine/types.js";
function buyCommands(result: { commands: EngineCommand[] }) {
  return result.commands.filter((c) => c.type === "SUBMIT_BUY");
}

describe("T1 • signal lifecycle and consumed skips", () => {
  it("79c -> 80c produces exactly one buy when guards pass", async () => {
    const { engine, clock } = makeEngine();
    await engine.handleEvent(trade(clock, 1, 79));
    await engine.handleEvent(book(clock, 1, STD_BOOK.yes, STD_BOOK.no));
    const r = await engine.handleEvent(trade(clock, 2, 80));
    expect(buyCommands(r)).toHaveLength(1);
    expect(buyCommands(r)[0]!.qty).toBe(6);
    // second crossing cannot re-fire: signal consumed
    const r2 = await engine.handleEvent(trade(clock, 3, 81));
    expect(buyCommands(r2)).toHaveLength(0);
  });

  it("already-high startup quote cannot arm or trigger", async () => {
    const { engine, clock } = makeEngine();
    // first observed trade is already >= 80
    await engine.handleEvent(trade(clock, 1, 85));
    await engine.handleEvent(book(clock, 1, STD_BOOK.yes, STD_BOOK.no));
    const r = await engine.handleEvent(trade(clock, 2, 80));
    expect(buyCommands(r)).toHaveLength(0);
    expect(engine.state.contracts[TICKER]!.phase).not.toBe("ARMED");
  });

  it("expired arm produces no entry", async () => {
    const { engine, clock } = makeEngine();
    await engine.handleEvent(trade(clock, 1, 79));
    clock.advance(61_000);
    await engine.handleEvent(book(clock, 2, STD_BOOK.yes, STD_BOOK.no));
    const r = await engine.handleEvent(trade(clock, 3, 80));
    expect(buyCommands(r)).toHaveLength(0);
  });

  it("duplicate and out-of-order trades are ignored", async () => {
    const { engine, clock } = makeEngine();
    const low = trade(clock, 1, 79);
    await engine.handleEvent(low);
    await engine.handleEvent(low); // exact duplicate id+seq
    await engine.handleEvent(book(clock, 1, STD_BOOK.yes, STD_BOOK.no)); // fresh book present
    const r = await engine.handleEvent(trade(clock, 1, 80, { id: "tr-dup-seq" })); // seq regression
    expect(buyCommands(r)).toHaveLength(0);
    expect(engine.state.contracts[TICKER]!.lastTradeSeq).toBe(1);
    expect(engine.state.contracts[TICKER]!.phase).not.toBe("CONSUMED");
  });

  it("stale trade (>2s old) is rejected and cannot arm", async () => {
    const { engine, clock } = makeEngine();
    const stale = trade(clock, 1, 79, {
      executedAtMs: clock.nowMs() - 5_000,
      receivedAtMs: clock.nowMs() - 5_000,
    });
    await engine.handleEvent(stale);
    expect(engine.state.contracts[TICKER]?.phase ?? "IDLE").toBe("IDLE");
  });

  it("81c ask causes a skip that cheaper quotes cannot revive", async () => {
    const { engine, clock } = makeEngine();
    await engine.handleEvent(trade(clock, 1, 79));
    // NO bid 19c -> YES ask 81c > 80c cap
    await engine.handleEvent(book(clock, 1, STD_BOOK.yes, [[19, 10]]));
    const r = await engine.handleEvent(trade(clock, 2, 80));
    expect(buyCommands(r)).toHaveLength(0);
    expect(engine.state.contracts[TICKER]!.skipReason).toBe("ASK_ABOVE_CAP");
    // quote improves to 80c ask — must NOT revive the consumed signal
    await engine.handleEvent(book(clock, 2, STD_BOOK.yes, [[20, 10]]));
    await engine.handleEvent(trade(clock, 3, 79)); // still in cooldown -> ignored
    const r2 = await engine.handleEvent(trade(clock, 4, 80));
    expect(buyCommands(r2)).toHaveLength(0);
  });

  it("after cooldown, a new low + new crossing can qualify", async () => {
    const { engine, clock } = makeEngine();
    await engine.handleEvent(trade(clock, 1, 79));
    await engine.handleEvent(book(clock, 1, STD_BOOK.yes, [[19, 10]])); // bad ask -> skip
    await engine.handleEvent(trade(clock, 2, 80)); // consumed + cooldown 60s
    clock.advance(61_000);
    await engine.handleEvent(trade(clock, 3, 78)); // new qualifying low
    await engine.handleEvent(book(clock, 2, STD_BOOK.yes, STD_BOOK.no)); // fresh good book
    const r = await engine.handleEvent(trade(clock, 4, 80));
    expect(buyCommands(r)).toHaveLength(1);
  });

  it("crossing exactly at arm expiry is valid", async () => {
    const { engine, clock } = makeEngine();
    await engine.handleEvent(trade(clock, 1, 79)); // arms until t+60s
    clock.advance(60_000);
    await engine.handleEvent(book(clock, 2, STD_BOOK.yes, STD_BOOK.no));
    const r = await engine.handleEvent(
      trade(clock, 2, 80, {
        executedAtMs: clock.nowMs(),
        receivedAtMs: clock.nowMs(),
      }),
    );
    // executedAt == arm expiry boundary -> still inside window
    expect(buyCommands(r)).toHaveLength(1);
  });
});

describe("T1 • freshness and arm-window boundaries", () => {
  it("trade exactly 2000ms old is fresh; 2001ms is stale", async () => {
    const { engine, clock } = makeEngine();
    const fresh = trade(clock, 1, 79, {
      executedAtMs: clock.nowMs() - 2000,
      receivedAtMs: clock.nowMs() - 2000,
    });
    await engine.handleEvent(fresh);
    expect(engine.state.contracts[TICKER]!.phase).toBe("ARMED");

    const f2 = makeEngine();
    const stale = trade(f2.clock, 1, 79, {
      executedAtMs: f2.clock.nowMs() - 2001,
      receivedAtMs: f2.clock.nowMs() - 2001,
    });
    await f2.engine.handleEvent(stale);
    expect(f2.engine.state.contracts[TICKER]?.phase ?? "IDLE").toBe("IDLE");
  });

  it("executedAtMs after receivedAtMs is rejected as FUTURE_EXEC", async () => {
    const { engine, clock } = makeEngine();
    const at = clock.nowMs();
    await engine.handleEvent(
      trade(clock, 1, 79, { executedAtMs: at + 1, receivedAtMs: at }),
    );
    expect(engine.state.contracts[TICKER]?.phase ?? "IDLE").toBe("IDLE");
  });

  it("a newer qualifying low renews the arm expiry", async () => {
    const { engine, clock } = makeEngine();
    await engine.handleEvent(trade(clock, 1, 79)); // arm expires t+60s
    clock.advance(30_000);
    await engine.handleEvent(trade(clock, 2, 78)); // renews -> expires t+90s
    clock.advance(35_000); // now t+65s: past original expiry, inside renewed
    await engine.handleEvent(book(clock, 3, STD_BOOK.yes, STD_BOOK.no));
    const r = await engine.handleEvent(trade(clock, 4, 80));
    expect(buyCommands(r)).toHaveLength(1);
  });
});
