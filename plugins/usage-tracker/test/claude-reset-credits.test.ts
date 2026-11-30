import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  claudeResetCount,
  claudeResetInfo,
  readClaudeResetCreditsInfo,
} from "../lib/claude-reset-credits.ts";

test("counts the weekly session reset and granted resets", () => {
  assert.equal(
    claudeResetCount({
      juniper_tide: { available: true },
      cedar_ember: { grants: [{ resets_left: 2 }, { resets_left: 0 }] },
    }),
    3,
  );
  assert.equal(claudeResetCount({ juniper_tide: { available: false }, cedar_ember: { grants: [] } }), null);
  assert.equal(claudeResetCount({ juniper_tide: null, cedar_ember: null }), null);
  assert.equal(claudeResetCount("nope"), null);
});

test("extracts earliest future expiry from cedar_ember grants and juniper_tide", () => {
  const now = Date.parse("2026-11-21T12:00:00Z");
  const info = claudeResetInfo(
    {
      juniper_tide: { available: true, resets_at: "2026-11-26T03:00:00Z" },
      cedar_ember: {
        grants: [
          { resets_left: 1, expires_at: "2026-11-24T00:00:00Z" },
          { resets_left: 0, expires_at: "2026-11-22T00:00:00Z" },
        ],
      },
    },
    now,
  );
  assert.equal(info?.availableCount, 2);
  assert.equal(info?.nextExpiresAt, "2026-11-24T00:00:00.000Z");
  assert.equal(info?.hasWeeklyReset, true);
});

test("extracts expiry from cedar_ember grants ends_at", () => {
  const now = Date.parse("2026-11-23T09:00:00Z");
  const info = claudeResetInfo(
    {
      juniper_tide: { available: false },
      cedar_ember: {
        grants: [
          { resets_left: 2, ends_at: "2026-12-10T22:00:00+00:00" },
          { resets_left: 1, ends_at: "2027-03-09T07:59:00+00:00" },
        ],
      },
    },
    now,
  );
  assert.deepEqual(info, {
    availableCount: 3,
    nextExpiresAt: "2026-12-10T22:00:00.000Z",
    hasWeeklyReset: false,
    credits: [
      { expiresAt: "2026-12-10T22:00:00.000Z", kind: "grant" },
      { expiresAt: "2026-12-10T22:00:00.000Z", kind: "grant" },
      { expiresAt: "2027-03-09T07:59:00.000Z", kind: "grant" },
    ],
  });
});

test("extracts weekly expiry from juniper_tide weekly_resets_at", () => {
  const now = Date.parse("2026-11-23T09:00:00Z");
  const info = claudeResetInfo(
    {
      juniper_tide: {
        available: true,
        weekly_resets_at: "2026-11-30T03:00:00+00:00",
      },
      cedar_ember: { grants: [] },
    },
    now,
  );
  assert.deepEqual(info, {
    availableCount: 1,
    nextExpiresAt: "2026-11-30T03:00:00.000Z",
    hasWeeklyReset: true,
    credits: [{ expiresAt: "2026-11-30T03:00:00.000Z", kind: "weekly" }],
  });
});

test("readClaudeResetCreditsInfo distinguishes HTTP 429 with Retry-After backoff from empty 200 payload", async (t) => {
  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  t.after(() => {
    if (prevClaudeDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    }
  });

  const now = Date.parse("2026-11-23T09:00:00.000Z");
  const claudeDir = mkdtempSync(path.join(tmpdir(), "claude-429-"));
  writeFileSync(
    path.join(claudeDir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "test-token",
        expiresAt: now + 3_600_000,
      },
    }),
  );
  process.env.CLAUDE_CONFIG_DIR = claudeDir;

  // Empty/zero-reset 200 payload resolves to null.
  const emptyFetch = (async () =>
    new Response(
      JSON.stringify({ juniper_tide: { available: false }, cedar_ember: { grants: [] } }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  assert.equal(await readClaudeResetCreditsInfo(emptyFetch, now), null);

  // HTTP 429 with Retry-After seconds rejects with rate-limit backoff metadata.
  const rateLimitedSecondsFetch = (async () =>
    new Response(
      JSON.stringify({ error: { type: "rate_limit_error" } }),
      { status: 429, headers: { "retry-after": "180" } },
    )) as typeof fetch;
  await assert.rejects(
    () => readClaudeResetCreditsInfo(rateLimitedSecondsFetch, now),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal((err as { status?: number }).status, 429);
      assert.equal((err as { retryAfterMs?: number | null }).retryAfterMs, 180_000);
      return true;
    },
  );

  // HTTP 429 with HTTP-date Retry-After also parses backoff duration.
  const rateLimitedDateFetch = (async () =>
    new Response(
      JSON.stringify({ error: { type: "rate_limit_error" } }),
      { status: 429, headers: { "retry-after": "Mon, 23 Nov 2026 09:05:00 GMT" } },
    )) as typeof fetch;
  await assert.rejects(
    () => readClaudeResetCreditsInfo(rateLimitedDateFetch, now),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal((err as { status?: number }).status, 429);
      assert.equal((err as { retryAfterMs?: number | null }).retryAfterMs, 300_000);
      return true;
    },
  );
});
