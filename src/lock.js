// Passphrase attempts (docs/specs/06-touch-id-lock.md, decision 1).
//
// From the fifth failed attempt on, each failure adds a wait before the next
// try: 5 seconds, then 30 seconds, then 2 minutes for every further failure.
// Nothing is ever wiped. The count is kept in a small file (no secret in it),
// so quitting the app does not reset it.

"use strict";

const fs = require("node:fs");
const { writeFileAtomic } = require("./config");

const FREE_ATTEMPTS = 4;
const DELAYS_MS = [5000, 30000, 120000];

function createGate(file, now = () => Date.now()) {
  let state = { failures: 0, until: 0 };
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    state = { failures: Number(raw.failures) || 0, until: Number(raw.until) || 0 };
  } catch {
    // no file yet
  }

  const save = () => writeFileAtomic(file, JSON.stringify(state));

  return {
    /** Milliseconds to wait before the next attempt, 0 when one may be made now. */
    waitMs() {
      return Math.max(0, state.until - now());
    },
    failures: () => state.failures,
    /** Records a failed attempt. Returns the wait it adds, in milliseconds. */
    fail() {
      state.failures += 1;
      const over = state.failures - FREE_ATTEMPTS;
      const delay = over > 0 ? DELAYS_MS[Math.min(over - 1, DELAYS_MS.length - 1)] : 0;
      state.until = delay ? now() + delay : 0;
      save();
      return delay;
    },
    succeed() {
      if (state.failures === 0 && state.until === 0) return;
      state = { failures: 0, until: 0 };
      fs.rmSync(file, { force: true });
    },
  };
}

module.exports = { createGate, DELAYS_MS };
