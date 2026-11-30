import assert from "node:assert/strict";
import test from "node:test";
import { cachedReader } from "../lib/reset-reader.ts";

test("cachedReader re-reads once per ttl and keeps the last good value on failure", async () => {
  let clock = 0;
  let calls = 0;
  const reader = cachedReader(
    async () => {
      calls += 1;
      if (calls === 3) throw new Error("boom");
      return calls;
    },
    100,
    () => clock,
  );
  assert.equal(await reader(), 1);
  assert.equal(await reader(), 1);
  assert.equal(calls, 1);
  clock = 150;
  assert.equal(await reader(), 2);
  clock = 300;
  assert.equal(await reader(), 2);
  assert.equal(calls, 3);
});

test("cachedReader hydrates persisted value across restart when upstream returns null or rejects", async () => {
  let stored: { availableCount: number } | null = null;
  const persistence = {
    load: async () => stored,
    save: async (value: { availableCount: number }) => {
      stored = value;
    },
  };

  let clock = 0;
  const reader1 = cachedReader(
    async () => ({ availableCount: 3 }),
    100,
    () => clock,
    50,
    persistence,
  );
  assert.deepEqual(await reader1(), { availableCount: 3 });

  // Simulate restart with a fresh cachedReader instance while upstream fails / returns null.
  const reader2 = cachedReader(
    async () => null,
    100,
    () => clock,
    50,
    persistence,
  );
  assert.deepEqual(await reader2(), { availableCount: 3 });

  const reader3 = cachedReader(
    async () => {
      throw new Error("429");
    },
    100,
    () => clock,
    50,
    persistence,
  );
  assert.deepEqual(await reader3(), { availableCount: 3 });
});

test("cachedReader honors retryAfterMs from rate-limit errors before retrying", async () => {
  let clock = 0;
  let calls = 0;
  const reader = cachedReader(
    async () => {
      calls += 1;
      if (calls === 1) {
        const err = Object.assign(new Error("rate limited"), { retryAfterMs: 500 });
        throw err;
      }
      return 42;
    },
    100,
    () => clock,
    50,
  );

  assert.equal(await reader(), null);
  assert.equal(calls, 1);

  // Within retryAfterMs (500ms), even past retryMs (50ms), should not re-hit upstream.
  clock = 200;
  assert.equal(await reader(), null);
  assert.equal(calls, 1);

  // Past retryAfterMs (500ms), should retry and succeed.
  clock = 500;
  assert.equal(await reader(), 42);
  assert.equal(calls, 2);
});
