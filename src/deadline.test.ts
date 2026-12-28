import { test } from "node:test";
import assert from "node:assert/strict";
import { startClock, capped, WORK_WINDOW_MS, SPEAK_AND_SEND_RESERVE_MS, SEND_RESERVE_MS, MIN_STAGE_MS } from "./deadline.ts";

function fakeClock(windowMs = WORK_WINDOW_MS) {
  let t = 1_000_000;
  return { clock: startClock(windowMs, () => t), pass: (ms: number) => { t += ms; } };
}

test("clock: counts down from the window and stops at zero", () => {
  const { clock, pass } = fakeClock(10_000);
  assert.equal(clock.left(), 10_000);
  pass(4_000);
  assert.equal(clock.left(), 6_000);
  pass(60_000);
  assert.equal(clock.left(), 0);
});

test("capped: a step keeps its own cap while there is plenty of time", () => {
  const { clock } = fakeClock();
  assert.equal(capped(clock, 18_000, SPEAK_AND_SEND_RESERVE_MS), 18_000);
  assert.equal(capped(clock, 12_000), 12_000);
});

test("capped: a late step gets what is left, less what the later steps need", () => {
  const { clock, pass } = fakeClock();
  pass(8_000); // slow photo downloads
  assert.equal(capped(clock, 18_000, SPEAK_AND_SEND_RESERVE_MS), 10_000);
  pass(10_000); // the model used all of that
  assert.equal(capped(clock, 15_000, SEND_RESERVE_MS, MIN_STAGE_MS), 6_000);
  pass(6_000);
  assert.equal(capped(clock, 12_000, 0, MIN_STAGE_MS), 4_000);
});

test("capped: never below the floor, and never negative without one", () => {
  const { clock, pass } = fakeClock();
  pass(WORK_WINDOW_MS + 5_000);
  assert.equal(capped(clock, 12_000, 0, MIN_STAGE_MS), MIN_STAGE_MS);
  assert.ok(capped(clock, 18_000, SPEAK_AND_SEND_RESERVE_MS) < MIN_STAGE_MS);
});

test("the caps and reserves fit inside the runtime's 30 seconds", () => {
  assert.ok(WORK_WINDOW_MS < 30_000);
  assert.ok(SEND_RESERVE_MS < SPEAK_AND_SEND_RESERVE_MS && SPEAK_AND_SEND_RESERVE_MS < WORK_WINDOW_MS);
});
