import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createResetSources } from "../lib/reset-sources.ts";
import { normalizeUsage } from "../lib/usage.ts";

const account = (email: string) => ({
  id: email, label: email, status: "ok" as const, accountEmail: email,
  planLabel: null, message: null, observedAt: null, windows: [],
});

test("reads Codex resets on each connected machine and caches them", async () => {
  const calls: string[] = [];
  const bb = {
    sdk: {
      hosts: {
        list: async () => [
          { id: "h1", name: "A", status: "connected" },
          { id: "h2", name: "B", status: "connected" },
          { id: "h3", name: "C", status: "disconnected" },
        ],
      },
    },
    hosts: {
      experimental_client: () => ({
        call: async (_method: string, _input: null, { hostId }: { hostId: string }) => {
          calls.push(hostId);
          // h2's Codex login has no email, so its count cannot be matched to a row.
          return hostId === "h1"
            ? { availableCount: 2, accountEmail: "B@x.io" }
            : { availableCount: 5, accountEmail: null };
        },
      }),
    },
  } as never;
  const base = normalizeUsage(
    { codex: { status: "ok", accountEmail: "a@x.io", planLabel: null, windows: [] } },
    { id: null, name: null },
    new Date(0),
  );
  const codex = base.providers.find((provider) => provider.id === "codex")!;
  const snapshot = {
    ...base,
    providers: [{ ...codex, accounts: [account("a@x.io"), account("b@x.io")] }],
  };

  // No Claude login here, so the Claude reader stays offline.
  process.env.CLAUDE_CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "claude-"));
  const sources = createResetSources(bb);
  const result = await sources.apply(snapshot);
  assert.deepEqual(
    result.providers[0]!.accounts?.map((row) => row.resetCredits),
    [
      null,
      {
        availableCount: 2,
        nextExpiresAt: null,
        hostId: "h1",
        canConsume: true,
      },
    ],
  );
  assert.deepEqual([...calls].sort(), ["h1", "h2"]);

  await sources.apply(snapshot);
  assert.equal(calls.filter((hostId) => hostId === "h1").length, 1);
});

test("resetSources persists Claude resets across restart when upstream returns 429 and falls back to Weekly limit label", async (t) => {
  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  const prevFetch = globalThis.fetch;
  t.after(() => {
    if (prevClaudeDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    }
    globalThis.fetch = prevFetch;
  });

  const claudeDir = mkdtempSync(path.join(tmpdir(), "claude-reset-persist-"));
  writeFileSync(
    path.join(claudeDir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "test-claude-token",
        expiresAt: Date.now() + 3_600_000,
      },
    }),
  );
  process.env.CLAUDE_CONFIG_DIR = claudeDir;

  const bb = {
    sdk: { hosts: { list: async () => [] } },
    hosts: { experimental_client: () => ({ call: async () => ({}) }) },
  } as never;

  const weeklyResetsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  const grantEndsAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
  const snapshot = normalizeUsage(
    {
      "claude-code": {
        status: "ok",
        accountEmail: "user@example.com",
        planLabel: "Max",
        windows: [
          {
            label: "Weekly limit",
            usedPercent: 40,
            resetsAt: weeklyResetsAt,
          },
        ],
      },
    },
    { id: null, name: null },
    new Date(),
  );

  // 1. Initial read succeeds with juniper_tide (no explicit expiry) + 1 grant.
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        juniper_tide: { available: true },
        cedar_ember: { grants: [{ resets_left: 1, ends_at: grantEndsAt }] },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  const sources1 = createResetSources(bb);
  const first = await sources1.apply(snapshot);
  const firstClaude = first.providers.find((p) => p.id === "claudeCode");
  assert.deepEqual(firstClaude?.resetCredits, {
    availableCount: 2,
    nextExpiresAt: weeklyResetsAt,
    credits: [
      { expiresAt: weeklyResetsAt, kind: "weekly" },
      { expiresAt: grantEndsAt, kind: "grant" },
    ],
    readOnly: true,
  });

  // 2. Simulate plugin restart while Anthropic responds with HTTP 429.
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ error: { type: "rate_limit_error" } }),
      {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "180" },
      },
    )) as typeof fetch;

  const sources2 = createResetSources(bb);
  const afterRestart = await sources2.apply(snapshot);
  const afterRestartClaude = afterRestart.providers.find((p) => p.id === "claudeCode");
  assert.deepEqual(afterRestartClaude?.resetCredits, {
    availableCount: 2,
    nextExpiresAt: weeklyResetsAt,
    credits: [
      { expiresAt: weeklyResetsAt, kind: "weekly" },
      { expiresAt: grantEndsAt, kind: "grant" },
    ],
    readOnly: true,
  });
});

test("marks host Codex resets read-only when that host cannot consume them", async () => {
  process.env.CLAUDE_CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "claude-"));
  const bb = {
    sdk: { hosts: { list: async () => [{ id: "h_mac", name: "Mac", status: "connected" }] } },
    hosts: {
      experimental_client: () => ({
        call: async () => ({
          availableCount: 1,
          accountEmail: "b@x.io",
          nextExpiresAt: null,
          credits: [],
          canConsume: false,
        }),
      }),
    },
  } as never;
  const base = normalizeUsage(
    { codex: { status: "ok", accountEmail: "a@x.io", planLabel: null, windows: [] } },
    { id: null, name: null },
    new Date(0),
  );
  const codex = base.providers.find((provider) => provider.id === "codex")!;
  const snapshot = {
    ...base,
    providers: [{ ...codex, accounts: [account("a@x.io"), account("b@x.io")] }],
  };
  const result = await createResetSources(bb).apply(snapshot);
  assert.deepEqual(
    result.providers[0]!.accounts?.map((row) => row.resetCredits),
    [
      null,
      { availableCount: 1, nextExpiresAt: null, credits: [], hostId: "h_mac", readOnly: true },
    ],
  );
});
