// Clock port (task 2.2). `now` is wall-clock ms; `mono` is system
// monotonic ms from process.hrtime (CLOCK_MONOTONIC via libuv): it is
// comparable across processes on the same boot and unaffected by
// wall-clock jumps. performance.now() must not be used here: it is
// per-process (relative to timeOrigin) and cannot be persisted.
export interface Clock {
  readonly now: number;
  readonly mono: number;
}
export const LEADER_TTL = 120000;
export const LEASE_TTL = 1800000;
export function monoNow(): number {
  return Number(process.hrtime.bigint() / 1000000n);
}
export function systemClock(): Clock {
  return { now: Date.now(), mono: monoNow() };
}
