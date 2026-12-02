import { EngineState } from "./types.js";

/** Full durable state is plain JSON-safe data (records, arrays, primitives).
 *  Serialize/restore preserves unresolved intents, reservations, latched
 *  exits, cooldowns, consumed attempts and risk flags — nothing is dropped. */
export function serializeState(state: EngineState): string {
  return JSON.stringify(state);
}

export function deserializeState(json: string): EngineState {
  const state = JSON.parse(json) as EngineState;
  // Forward-compat defaults for fields added after first snapshot format.
  state.books ??= {};
  state.seenFillIds ??= [];
  // Restored state always requires an explicit simulated resume before
  // new entries — never silently resumes.
  state.recoveryPending = true;
  return state;
}
