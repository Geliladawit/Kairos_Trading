import { Engine } from "../engine/engine.js";
import { MockAdapter, ScriptStep } from "../engine/adapter.js";
import { Clock } from "../engine/clock.js";
import { EngineEvent, EngineSnapshot } from "../engine/types.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface ReplayFixture {
  description?: string;
  mode?: "LIVE" | "EXIT_ONLY" | "OFF" | "DEMO" | "STOPPING";
  cashCents?: number;
  D_cents?: number;
  E0_cents?: number;
  liquidationCents?: number | null;
  externalFlowsCents?: number;
  startMs?: number;
  /** Scripts keyed by orderId, or "*" FIFO default for unscripted orders. */
  scripts?: Record<string, ScriptStep[]>;
  defaultScript?: ScriptStep[];
  events: EngineEvent[];
}

export interface TraceLine {
  atMs: number;
  event: string;
  detail: Record<string, unknown>;
}

export interface ReplayResult {
  snapshot: EngineSnapshot;
  trace: TraceLine[];
  commands: { atMs: number; command: unknown }[];
}

/** Replay a fixture stream through the engine with an injected clock.
 *  The clock is set to each event's receivedAtMs before handling. */
export async function replay(fixture: ReplayFixture): Promise<ReplayResult> {
  const clock = new Clock(fixture.startMs ?? 1_700_000_000_000);
  const adapter = new MockAdapter();
  const engine = new Engine({ clock, adapter });
  if (fixture.mode) engine.setMode(fixture.mode);
  const dayKey = new Date(clock.nowMs()).toISOString().slice(0, 10);
  engine.setBaseline(dayKey, fixture.D_cents ?? 50_000, fixture.E0_cents ?? 50_000);
  if (fixture.externalFlowsCents) {
    engine.state.baselines[dayKey]!.externalFlowsCents = fixture.externalFlowsCents;
  }
  engine.state.cashCents = fixture.cashCents ?? 50_000;
  engine.state.liquidationValueCents =
    fixture.liquidationCents === undefined ? 0 : fixture.liquidationCents;
  if (fixture.defaultScript) adapter.setDefaultScript(fixture.defaultScript);
  for (const [k, v] of Object.entries(fixture.scripts ?? {})) {
    if (k === "*") adapter.pushDefaultScript(v);
    else adapter.scriptFor(k, v);
  }

  const trace: TraceLine[] = [];
  const commands: ReplayResult["commands"] = [];

  for (const ev of fixture.events) {
    const at = (ev as { receivedAtMs?: number }).receivedAtMs ?? clock.nowMs();
    if (at > clock.nowMs()) clock.set(at);
    const res = await engine.handleEvent(ev);
    const label = ev.kind === "TRADE" ? `TRADE ${ev.ticker} ${ev.priceCents}c`
      : ev.kind === "BOOK" ? `BOOK ${ev.ticker}`
      : ev.kind === "FILL" ? `FILL ${ev.side} ${ev.qty}@${ev.priceCents}`
      : ev.kind === "ORDER_OUTCOME" ? `OUTCOME ${ev.orderId} ${ev.status}`
      : ev.kind === "OPERATOR_ACTION" ? `OP ${ev.action}`
      : `MARK L=${ev.liquidationValueCents}`;
    trace.push({ atMs: clock.nowMs(), event: label, detail: { raw: ev } });
    for (const c of res.commands) {
      commands.push({ atMs: clock.nowMs(), command: c });
      trace.push({ atMs: clock.nowMs(), event: `CMD ${c.type} ${c.contractId}`, detail: { command: c } });
    }
    for (const ae of res.adapterEvents) {
      trace.push({ atMs: clock.nowMs(), event: `ADAPTER ${ae.kind}`, detail: { raw: ae } });
    }
    // surface skip/block reasons from audit
    const last = engine.state.audit.at(-1);
    if (last && ["ENTRY_SKIP", "TRADE_REJECTED", "BOOK_REJECTED"].includes(last.kind)) {
      trace.push({ atMs: clock.nowMs(), event: `BLOCK ${last.kind}`, detail: last.detail });
    }
  }

  return { snapshot: engine.snapshot(), trace, commands };
}

// ---------- CLI ----------

async function main() {
  const args = process.argv.slice(2);
  const fixturePath = args[0] ?? "fixtures/demo.json";
  const outDir = resolve(args[1] ?? "out");
  const abs = resolve(fixturePath);
  const fixture = JSON.parse(readFileSync(abs, "utf-8")) as ReplayFixture;
  const result = await replay(fixture);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(resolve(outDir, "snapshot.json"), JSON.stringify(result.snapshot, null, 2));
  writeFileSync(
    resolve(outDir, "trace.jsonl"),
    result.trace.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
  writeFileSync(
    resolve(outDir, "commands.json"),
    JSON.stringify(result.commands, null, 2),
  );
  console.log(`replay complete -> ${outDir}`);
  console.log(`mode=${result.snapshot.mode} fills=${result.snapshot.filledBuysToday} cash=${result.snapshot.cashCents}c`);
  console.log(`positions=${result.snapshot.positions.length} blockReasons=${result.snapshot.entryBlockReasons.join(",") || "none"}`);
}

const isMain = process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href;
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
