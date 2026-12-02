/** Injected deterministic clock. The engine never sleeps or reads Date.now()
 *  for trading decisions; all timestamps come from here. */
export class Clock {
  private t: number;

  constructor(startMs = 0) {
    this.t = startMs;
  }

  nowMs(): number {
    return this.t;
  }

  advance(ms: number): void {
    if (ms < 0) throw new Error("clock cannot move backwards");
    this.t += ms;
  }

  set(ms: number): void {
    if (ms < this.t) throw new Error("clock cannot move backwards");
    this.t = ms;
  }
}

export function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
