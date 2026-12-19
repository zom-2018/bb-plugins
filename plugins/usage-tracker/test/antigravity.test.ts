import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAntigravityOutput } from "../lib/antigravity-probe.ts";
import {
  parseUltraSessionText,
  ultraEstimateWindow,
  withUltraEstimate,
} from "../lib/google-ai-ultra-estimate.ts";
import { enabledSidebarProviderIds } from "../lib/preferences.ts";
import {
  mergeLastKnownWindows,
  sidebarUsageDetailRows,
  sidebarUsagePrimarySummary,
} from "../lib/sidebar-usage.ts";

test("adds Antigravity without removing the v0.1.6 providers", () => {
  assert.deepEqual(
    enabledSidebarProviderIds({
      enableClaudeCode: true,
      enableCodex: true,
      enableCursor: true,
      enableGrok: true,
      enableOpenCode: true,
      enableAntigravity: true,
    }),
    ["claudeCode", "codex", "cursor", "grok", "openCode", "antigravity"],
  );
});

test("normalizes Antigravity quota groups", () => {
  const provider = normalizeAntigravityOutput({
    plan: "Google AI Pro",
    groups: [
      {
        name: "Gemini Models",
        windows: [
          { label: "5h", remaining_fraction: 0.875 },
          { label: "weekly", remaining_fraction: 0.61 },
        ],
      },
      {
        name: "Claude and GPT models",
        windows: [
          { label: "5h", remaining_fraction: 0.42 },
          { label: "weekly", remaining_fraction: 0.93 },
        ],
      },
    ],
  });

  assert.equal(provider.status, "ok");
  assert.deepEqual(provider.windows.map((window) => window.label), [
    "Gemini: 5-hour limit",
    "Gemini: Weekly limit",
    "Claude/GPT: 5-hour limit",
    "Claude/GPT: Weekly limit",
  ]);
  assert.equal(sidebarUsagePrimarySummary(provider, "Five-hour"), "58%");
  assert.equal(sidebarUsagePrimarySummary(provider, "Weekly"), "39%");
  assert.equal(sidebarUsageDetailRows(provider).length, 4);
});

test("normalizes agy command-data buckets", () => {
  const provider = normalizeAntigravityOutput({
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { name: "Weekly Limit Remaining", remaining_fraction: 0.86 },
            ],
          },
        ],
      },
    },
  });

  assert.equal(provider.windows[0]?.label, "Gemini: Weekly limit");
  assert.ok(Math.abs((provider.windows[0]?.usedPercent ?? 0) - 14) < 1e-12);
});

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-12T23:00:00Z");
// 1M input ($3) + 10M cache reads ($1.50) + 0.1M output ($1.50) = $6 at Neon's API prices.
function ultraLine(at: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "message",
    timestamp: new Date(at).toISOString(),
    message: {
      role: "assistant",
      provider: "google-ai-ultra",
      model: "gemini-4-neon",
      timestamp: at,
      usage: { input: 1_000_000, output: 100_000, cacheRead: 10_000_000, totalTokens: 11_100_000 },
      ...extra,
    },
  });
}

test("estimates Pi's Google AI Ultra spend from session logs", () => {
  const other = JSON.stringify({ type: "message", message: { role: "assistant", provider: "anthropic", timestamp: T0, usage: { input: 9e9 } } });
  const first = parseUltraSessionText([ultraLine(T0), other, ultraLine(T0 + DAY)].join("\n"));
  const fork = parseUltraSessionText(ultraLine(T0)); // a forked session repeats the same call

  const window = ultraEstimateWindow([first, fork], 183, T0 + 2 * DAY);

  assert.equal(window?.label, "Pi AI Ultra (est. $12 of $183)");
  assert.ok(Math.abs((window?.usedPercent ?? 0) - (12 / 183) * 100) < 1e-9);
  assert.equal(window?.resetsAt, new Date(T0 + 30 * DAY).toISOString());
});

test("starts a new 30-day Ultra cycle at the first call after the last one ended", () => {
  const log = parseUltraSessionText([ultraLine(T0), ultraLine(T0 + 31 * DAY)].join("\n"));

  const window = ultraEstimateWindow([log], 183, T0 + 32 * DAY);

  assert.equal(window?.label, "Pi AI Ultra (est. $6 of $183)");
  assert.equal(window?.resetsAt, new Date(T0 + 61 * DAY).toISOString());
});

test("shows 100% with Google's reset time after the monthly allowance error", () => {
  const error = ultraLine(T0 + DAY, {
    stopReason: "error",
    usage: { input: 0, output: 0, cacheRead: 0, totalTokens: 0 },
    errorMessage:
      "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 2d 3h. Learn more: https://ai.dev/connect",
  });
  const log = parseUltraSessionText([ultraLine(T0), error].join("\n"));

  const window = ultraEstimateWindow([log], 183, T0 + DAY + 3_600_000);

  assert.equal(window?.usedPercent, 100);
  assert.equal(window?.resetsAt, new Date(T0 + 3 * DAY + 3 * 3_600_000).toISOString());
});

test("restarts the Ultra cycle once Google's reset from the allowance error has passed", () => {
  const error = ultraLine(T0 + DAY, {
    stopReason: "error",
    usage: { input: 0, output: 0, cacheRead: 0, totalTokens: 0 },
    errorMessage: "429 Quota exceeded. Monthly Google AI Ultra allowance reached (resets in 2d 0h). Use a Gemini API key until then.",
  });
  const afterReset = T0 + 3.5 * DAY;
  const log = parseUltraSessionText([ultraLine(T0), error, ultraLine(afterReset)].join("\n"));

  const window = ultraEstimateWindow([log], 183, T0 + 4 * DAY);

  assert.equal(window?.label, "Pi AI Ultra (est. $6 of $183)");
  assert.equal(window?.resetsAt, new Date(afterReset + 30 * DAY).toISOString());
});

test("adds the Ultra estimate under Antigravity only when Pi has used Ultra", () => {
  const antigravity = normalizeAntigravityOutput({
    groups: [{ name: "Gemini Models", windows: [{ label: "weekly", remaining_fraction: 1 }] }],
  });
  assert.equal(ultraEstimateWindow([], 183, T0), null);
  assert.equal(withUltraEstimate(antigravity, null), antigravity);

  const window = ultraEstimateWindow([parseUltraSessionText(ultraLine(T0))], 183, T0);
  const merged = withUltraEstimate(antigravity, window);

  assert.deepEqual(merged.windows.map((w) => w.label), ["Gemini: Weekly limit", "Pi AI Ultra (est. $6 of $183)"]);
  assert.equal(antigravity.windows.length, 1);
  assert.equal(sidebarUsagePrimarySummary(merged, "Weekly"), "0%");
});

test("does not keep an older Ultra estimate row when its label changes", () => {
  const antigravity = normalizeAntigravityOutput({
    groups: [{ name: "Gemini Models", windows: [{ label: "weekly", remaining_fraction: 1 }] }],
  });
  const previous = withUltraEstimate(
    antigravity,
    ultraEstimateWindow([parseUltraSessionText(ultraLine(T0))], 183, T0),
  );
  const current = withUltraEstimate(
    antigravity,
    ultraEstimateWindow([parseUltraSessionText([ultraLine(T0), ultraLine(T0 + DAY)].join("\n"))], 183, T0 + DAY),
  );
  const merged = mergeLastKnownWindows(current, previous, T0 + DAY);
  assert.deepEqual(merged.windows.map((w) => w.label), [
    "Gemini: Weekly limit",
    "Pi AI Ultra (est. $12 of $183)",
  ]);
});
