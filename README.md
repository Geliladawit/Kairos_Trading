# Kairos 

A local, simulated implementation of the Kairos automated sports trading feature
request. Event driven strategy engine + scripted mock exchange + JSON persistence
+ a read only React/Vite status panel. **No real trading, credentials, network
calls or deployment fixtures only.**

## Requirements

- Node.js 20+ (developed on v22.14.0), npm 10+

## Install

```bash
npm install
```

## Test

```bash
npm test
```

Runs the six public executable test groups (T1–T6) under `tests/` (52 tests).

## Replay

```bash
npm run replay -- fixtures/demo.json out
```

Replays a deterministic fixture stream through the engine with an injected
clock and writes `out/snapshot.json`, `out/trace.jsonl` (action/audit trace with
skip/block reasons) and `out/commands.json` (inspectable engine commands).

## UI

```bash
npm run replay -- fixtures/demo.json out   # regenerate snapshot first
npm run dev                                # http://localhost:5173
```

Read only panel showing simulated mode, entry block reasons, cash/reservations,
filled buys /100, held quantity, stop reference and exit state. Loads the
replay exported snapshot; no control buttons.

Production build: `npm run build` → `dist/`.

## Typecheck

```bash
npm run typecheck
```

## Layout

- `src/engine/` - `types.ts` (events/state/profile), `clock.ts` (injected clock),
  `book.ts` (YES/NO depth math, B(q)), `ledger.ts` (cash, reservations, dated
  counters, exposure, loss math), `signals.ts` (arm/cross/cooldown lifecycle),
  `guards.ts` (sizing + atomic admission), `exits.ts` (latched fixed stop),
  `modes.ts` (mode transition table + risk halt), `adapter.ts` (scripted mock
  exchange), `persist.ts` (JSON save/load), `engine.ts` (orchestrator + admission
  lock + snapshot)
- `src/replay/runner.ts` - replay CLI
- `src/shared/snapshot.ts` - UI facing snapshot types
- `ui/` - React/Vite panel
- `fixtures/` - deterministic fixture streams
- `tests/` - T1–T6 suites + helpers
- `docs/` - design notes, tools, limitations
- `out/` - committed sample replay export

## Implemented / partial / not implemented (mapped to T1–T6)

| Group | Status | Coverage |
|---|---|---|
| T1 signals | Implemented | arm/renew/expiry, crossing consume once, dedup, stale/future rejection, skip no revival, cooldown rearm, exact expiry crossing |
| T2 sizing/depth | Implemented | 1% of D fee inclusive sizing (6 contracts at 81¢ effective), ask+depth guards, frozen D |
| T3 exits | Implemented | strict `B(q) < B_entry(q)`, equality no trigger, latch through rebound/partial/save load, fresh bid repricing, no bids block, oversell prevention |
| T4 quota/exposure | Implemented | atomic 99+2 concurrency, slot→count conversion, zero fill release, exits past 100, total/per game caps at equality/above |
| T5 recovery | Implemented | UNKNOWN retention, save/load, no silent resume, exactly once reconcile, UNKNOWN exit blocking |
| T6 modes/halt | Implemented | all PAUSE sources, idempotent EXIT_ONLY, OFF emits no writes, DEMO is a separate ledger, STOPPING cancel only, 5% loss halt equality, deposit can't hide loss, halt survives restart |

Partial / out of mock scope (disclosed, not hidden):

- **Rollover (midnight D/E0 rebaseline, dated fill attribution across days,
  provisional entry slots)** - written trace in `docs/design-notes.md` §B;
  implementation optional per brief. The ledger *does* attribute debits/counts
  by fill execution day, but automatic midnight refreeze is not implemented.
- **API backoff schedule (2/4/8/16/30s), worker fencing/lease, notifications,
  ownership/manual interference reconciliation, market suspension/settlement** -
  production concerns explicitly out of the mock's scope; see design notes.

## Assumptions

- All money integer cents; prices integer cents on a 1¢ grid; min 1¢.
- YES buy asks = 100¢ − NO bid prices; YES bids are the sell side.
- `B(q)`/`B_entry(q)` use the conservative full-quantity depth convention:
  unfillable quantity contributes zero proceeds.
- Sell attempt limit = `floor(max(1¢, best YES bid − 2¢))` on the 1¢ grid.
- Fee = 1¢ per contract per side (deterministic mock rule).
- "Local day" = UTC day of event timestamps.
- Baseline (D, E0, L) is seeded per day; missing baseline blocks entries
  (`NO_VALID_BASELINE`), missing L blocks entries (`DATA_HALT`).

## Time spent

~5.5 hours total (assessment review ~1h, implementation ~4h, tests/docs ~0.5h).
Within the 6h hard stop.

## Known limitations

See `docs/limitations.md`. Honest summary: this proves the *rules engine and
ledger* are safe under the mock contract; it does not prove production
orderbook precision, real fees, API budgets/backoff, auth, ownership
reconciliation, full depth loss valuation, worker fencing, or observability.
