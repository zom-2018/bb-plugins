import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadPiCodexUsage,
  normalizePiCodexUsage,
  readPiCodexCredential,
} from "../lib/pi-codex-usage.ts";

function piAuth(home: string, dir: string, entry: unknown): void {
  mkdirSync(path.join(home, dir, "agent"), { recursive: true });
  writeFileSync(
    path.join(home, dir, "agent", "auth.json"),
    JSON.stringify({ "openai-codex": entry }),
  );
}

test("reads the freshest unexpired openai-codex login Pi stores", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "pi-codex-auth-"));
  const now = Date.parse("2026-12-17T09:00:00Z");
  piAuth(home, ".pi-bolt", {
    type: "oauth",
    access: "expired-token",
    refresh: "r1",
    expires: now - 1000,
    accountId: "work-account",
  });
  piAuth(home, ".pi", {
    type: "oauth",
    access: "fresh-token",
    refresh: "r2",
    expires: now + 3_600_000,
    accountId: "work-account",
  });
  const credential = await readPiCodexCredential(home, now);
  assert.equal(credential?.accessToken, "fresh-token");
  assert.equal(credential?.accountId, "work-account");
  assert.equal(await readPiCodexCredential(home, now + 7_200_000), null);
});

test("normalizes wham/usage into a healthy Codex account with reset count", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "pi-codex-usage-"));
  const now = Date.parse("2026-12-17T09:00:00Z");
  piAuth(home, ".pi-bolt", {
    type: "oauth",
    access: "pi-token",
    refresh: "r",
    expires: now + 3_600_000,
    accountId: "8bdbe1f8-1a40-428b-93f8-42e2b5d4c479",
  });
  const resetAt = Math.floor(Date.parse("2026-12-22T19:42:42Z") / 1000);
  const fetchImpl = (async () =>
    new Response(
      JSON.stringify({
        email: "account-b@example.com",
        plan_type: "self_serve_business_prolite",
        rate_limit: {
          primary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: resetAt },
          secondary_window: null,
        },
        rate_limit_reset_credits: { available_count: 1, applicable_available_count: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  const reading = await loadPiCodexUsage({ homeDir: home, nowMs: now, fetchImpl });
  assert.deepEqual(reading?.usage, {
    status: "ok",
    accountEmail: "account-b@example.com",
    planLabel: "Self_serve_business_prolite",
    windows: [
      {
        label: "Weekly limit",
        usedPercent: 100,
        resetsAt: "2026-12-22T19:42:42.000Z",
        kind: "weekly",
      },
    ],
  });
  assert.equal(reading?.resetCreditsAvailableCount, 1);
  assert.equal(normalizePiCodexUsage({ rate_limit: null }), null);
});
