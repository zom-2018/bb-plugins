import assert from "node:assert/strict";
import test from "node:test";
import {
  loadUsageSnapshot,
  markProvidersInUse,
  type UsageSdk,
} from "../lib/load-usage.ts";
import {
  clampPercent,
  classifyUsageWindowKind,
  formatCost,
  formatFetchedAt,
  formatResetTime,
  formatUsedPercent,
  normalizeUsage,
  providerStatusLabel,
  usageLevel,
  type ProviderUsage,
  type RawProviderUsage,
  type RawUsageResponse,
} from "../lib/usage.ts";
import { normalizeAntigravityOutput } from "../lib/antigravity-probe.ts";
import {
  averageProviderUsage,
  highestSidebarUsagePrimary,
  mergeLastKnownWindows,
  selectSidebarUsagePrimary,
  sidebarUsageDetailRows,
  sidebarUsagePrimaryAccessibleText,
  sidebarUsagePrimarySummary,
  sidebarUsagePrimaryWindow,
  sidebarUsageSummary,
  sidebarUsageWindows,
} from "../lib/sidebar-usage.ts";
import {
  enabledSidebarProviderIds,
  normalizeCompactLimitOption,
} from "../lib/preferences.ts";
import { providerMark } from "../lib/provider-marks.ts";

function healthyResponse(): RawUsageResponse {
  return {
    codex: {
      status: "ok",
      accountEmail: "mateo@example.com",
      planLabel: "Plus",
      windows: [
        {
          label: "Weekly limit",
          usedPercent: 17.25,
          resetsAt: "2026-08-17T00:44:00.000Z",
        },
        {
          label: "Five-hour limit",
          usedPercent: 120,
          resetsAt: null,
          cost: { usedUsdCents: 125, limitUsdCents: 500 },
        },
      ],
    },
    "claude-code": { status: "expired" },
    "acp-cursor": { status: "unauthenticated" },
    "acp-grok": { status: "not_installed" },
    "acp-opencode": { status: "unauthenticated" },
  };
}

function healthyProvider(
  label: string,
  usedPercent: number,
): RawProviderUsage {
  return {
    status: "ok",
    accountEmail: null,
    planLabel: "Test",
    windows: [{ label, usedPercent, resetsAt: null }],
  };
}

function makeSdk(overrides: Partial<UsageSdk> = {}): UsageSdk {
  return {
    threads: {
    },
    hosts: {
      async list() {
        return [
          { id: "host_1", name: "Mateo's MacBook", status: "connected", lastSeenAt: 1 },
        ];
      },
    },
    system: {
      async usageLimits() {
        return healthyResponse();
      },
    },
    ...overrides,
  };
}

function providerWithFable() {
  const provider = normalizeUsage(
    healthyResponse(),
    { id: null, name: null },
  ).providers[0]!;
  const { fiveHour, weekly } = sidebarUsageWindows(provider);
  if (fiveHour === null || weekly === null) {
    assert.fail("provider fixture must contain canonical windows");
  }

  return {
    ...provider,
    windows: [
      {
        ...fiveHour,
        label: "Current session",
        usedPercent: 39,
        barPercent: 39,
      },
      { ...weekly, usedPercent: 21, barPercent: 21 },
      {
        label: "Fable",
        usedPercent: 21,
        barPercent: 21,
        resetsAt: null,
        cost: null,
      },
    ],
  };
}

test("enables sidebar providers independently in display order", () => {
  assert.deepEqual(
    enabledSidebarProviderIds({
      enableClaudeCode: true,
      enableCodex: true,
      enableCursor: true,
      enableGrok: true,
      enableOpenCode: true,
    }),
    ["claudeCode", "codex", "cursor", "grok", "openCode"],
  );
  assert.deepEqual(
    enabledSidebarProviderIds({
      enableClaudeCode: true,
      enableCodex: false,
      enableCursor: false,
      enableGrok: false,
      enableOpenCode: false,
    }),
    ["claudeCode"],
  );
  assert.deepEqual(
    enabledSidebarProviderIds({
      enableClaudeCode: false,
      enableCodex: true,
      enableCursor: false,
      enableGrok: false,
      enableOpenCode: false,
    }),
    ["codex"],
  );
  assert.deepEqual(
    enabledSidebarProviderIds({
      enableClaudeCode: true,
      enableCodex: true,
      enableCursor: false,
      enableGrok: false,
      enableOpenCode: true,
    }),
    ["claudeCode", "codex", "openCode"],
  );
  assert.deepEqual(
    enabledSidebarProviderIds({
      enableClaudeCode: false,
      enableCodex: false,
      enableCursor: false,
      enableGrok: false,
      enableOpenCode: false,
    }),
    [],
  );
});

test("normalizes compact limit preferences to the weekly default", () => {
  assert.equal(normalizeCompactLimitOption("Weekly"), "Weekly");
  assert.equal(normalizeCompactLimitOption("Five-hour"), "Five-hour");
  assert.equal(normalizeCompactLimitOption(undefined), "Weekly");
  assert.equal(normalizeCompactLimitOption("unexpected"), "Weekly");
});

test("normalizes providers in stable order with every usage window", () => {
  const snapshot = normalizeUsage(
    healthyResponse(),
    { id: "host_1", name: "Mateo's MacBook" },
    new Date("2026-08-11T17:00:00.000Z"),
  );

  assert.equal(snapshot.fetchedAt, "2026-08-11T17:00:00.000Z");
  assert.deepEqual(
    snapshot.providers.map((provider) => provider.id),
    ["codex", "claudeCode", "cursor", "grok", "openCode"],
  );
  assert.equal(snapshot.providers[0]?.windows.length, 2);
  assert.equal(snapshot.providers[0]?.windows[0]?.barPercent, 17.25);
  assert.equal(snapshot.providers[0]?.windows[1]?.usedPercent, 120);
  assert.equal(snapshot.providers[0]?.windows[1]?.barPercent, 100);
  assert.deepEqual(snapshot.providers[0]?.windows[1]?.cost, {
    usedUsdCents: 125,
    limitUsdCents: 500,
  });
  assert.equal(snapshot.providers[1]?.status, "expired");
  assert.match(snapshot.providers[1]?.message ?? "", /`claude`/);
  assert.equal(snapshot.providers[2]?.status, "unauthenticated");
  assert.match(snapshot.providers[2]?.message ?? "", /cursor-agent login/);
});

test("normalizes Antigravity fractional quotas across both groups", () => {
  const provider = normalizeAntigravityOutput(
    {
      plan: "Google AI Pro",
      groups: [
        { name: "Gemini Models", windows: [
          { label: "5h", remaining_fraction: 0.875, reset_time: "2026-09-02T12:00:00Z" },
          { label: "weekly", remaining_fraction: 0.61, reset_time: null },
        ] },
        { name: "Claude and GPT models", windows: [
          { label: "5-hour", remainingFraction: 0.42, resetTime: null },
          { label: "Weekly", remaining_fraction: 0.93, reset_time: null },
        ] },
      ],
    },
    "user@example.com",
  );
  assert.equal(provider.status, "ok");
  assert.equal(provider.accountEmail, "user@example.com");
  assert.equal(provider.planLabel, "Google AI Pro");
  assert.deepEqual(provider.windows.map((window) => window.label), [
    "Gemini: 5-hour limit", "Gemini: Weekly limit",
    "Claude/GPT: 5-hour limit", "Claude/GPT: Weekly limit",
  ]);
  assert.ok(Math.abs(provider.windows[0]!.usedPercent - 12.5) < 1e-12);
  assert.ok(Math.abs(provider.windows[2]!.usedPercent - 58) < 1e-12);
  assert.ok(Math.abs(provider.windows[3]!.usedPercent - 7) < 1e-12);
});

test("normalizes agy command-data buckets", () => {
  const provider = normalizeAntigravityOutput({
    response: "human-readable output",
    command: { data: { groups: [
      { name: "Gemini Models", buckets: [{ name: "Weekly Limit Remaining", remaining_fraction: 0.86 }] },
      { name: "Claude and GPT models", buckets: [{ name: "Five Hour Limit Remaining", remaining_fraction: 1 }] },
    ] } },
  });
  assert.equal(provider.status, "ok");
  assert.deepEqual(provider.windows.map((window) => window.label), [
    "Gemini: Weekly limit",
    "Claude/GPT: 5-hour limit",
  ]);
  assert.ok(Math.abs(provider.windows[0]!.usedPercent - 14) < 1e-12);
  assert.equal(provider.windows[1]!.usedPercent, 0);
});

test("uses the tightest Antigravity group in compact usage", () => {
  const provider = normalizeAntigravityOutput({ groups: [
      { name: "Gemini Models", windows: [
        { label: "5h", remaining_fraction: 0.8 },
        { label: "weekly", remaining_fraction: 0.5 },
      ] },
      { name: "Claude and GPT models", windows: [
        { label: "5h", remaining_fraction: 0.3 },
        { label: "weekly", remaining_fraction: 0.9 },
      ] },
    ] });
  assert.equal(sidebarUsagePrimarySummary(provider, "Five-hour"), "70%");
  assert.equal(sidebarUsagePrimarySummary(provider, "Weekly"), "50%");
  assert.deepEqual(sidebarUsageDetailRows(provider).map((row) => row.label), [
    "Gemini: 5-hour limit", "Gemini: Weekly limit", "Claude/GPT: 5-hour limit", "Claude/GPT: Weekly limit",
  ]);
});

test("keeps current provider wire-key windows intact", () => {
  const snapshot = normalizeUsage(
    {
      codex: healthyProvider("Codex weekly", 11),
      "claude-code": healthyProvider("Claude Fable", 22),
      "acp-cursor": healthyProvider("Cursor monthly", 33),
      "acp-grok": healthyProvider("Grok session", 44),
      "acp-opencode": healthyProvider("OpenCode monthly", 55),
    },
    { id: null, name: null },
  );

  assert.deepEqual(
    snapshot.providers.map((provider) => [
      provider.id,
      provider.status,
      provider.windows.map((window) => [window.label, window.usedPercent]),
    ]),
    [
      ["codex", "ok", [["Codex weekly", 11]]],
      ["claudeCode", "ok", [["Claude Fable", 22]]],
      ["cursor", "ok", [["Cursor monthly", 33]]],
      ["grok", "ok", [["Grok session", 44]]],
      ["openCode", "ok", [["OpenCode monthly", 55]]],
    ],
  );
});

test("keeps healthy legacy provider windows intact", () => {
  const snapshot = normalizeUsage(
    {
      codex: healthyProvider("Codex legacy", 10),
      claudeCode: healthyProvider("Claude legacy", 20),
      cursor: healthyProvider("Cursor legacy", 30),
      grok: healthyProvider("Grok legacy", 40),
      openCode: healthyProvider("OpenCode legacy", 50),
    },
    { id: null, name: null },
  );

  assert.deepEqual(
    snapshot.providers.map((provider) =>
      provider.windows.map((window) => window.label),
    ),
    [
      ["Codex legacy"],
      ["Claude legacy"],
      ["Cursor legacy"],
      ["Grok legacy"],
      ["OpenCode legacy"],
    ],
  );
});

test("accepts legacy provider keys and normalizes explicit statuses", () => {
  const response: RawUsageResponse = {
    codex: { status: "not_installed" },
    claudeCode: {
      status: "error",
      message: "Provider timed out",
      planLabel: "Max",
      accountEmail: "account@example.com",
    },
    cursor: { status: "expired" },
  };

  const snapshot = normalizeUsage(response, { id: null, name: null });
  assert.equal(snapshot.providers[0]?.message, "Codex is not installed on this machine.");
  assert.deepEqual(snapshot.providers[1], {
    id: "claudeCode",
    name: "Claude Code",
    status: "error",
    accountEmail: "account@example.com",
    planLabel: "Max",
    message: "Provider timed out",
    windows: [],
  });
  assert.equal(providerStatusLabel("not_installed"), "Not installed");
  assert.equal(providerStatusLabel("error"), "Unavailable");
});

test("prefers current provider keys over legacy aliases", () => {
  const response: RawUsageResponse = {
    codex: healthyProvider("Codex current", 10),
    "claude-code": healthyProvider("Claude current", 20),
    claudeCode: healthyProvider("Claude legacy", 21),
    "acp-cursor": healthyProvider("Cursor current", 30),
    cursor: healthyProvider("Cursor legacy", 31),
    "acp-grok": healthyProvider("Grok current", 40),
    "acp-opencode": healthyProvider("OpenCode current", 50),
  };

  const snapshot = normalizeUsage(response, { id: null, name: null });
  assert.deepEqual(
    snapshot.providers.map((provider) =>
      provider.windows.map((window) => [window.label, window.usedPercent]),
    ),
    [
      [["Codex current", 10]],
      [["Claude current", 20]],
      [["Cursor current", 30]],
      [["Grok current", 40]],
      [["OpenCode current", 50]],
    ],
  );
});

test("isolates an omitted provider response", () => {
  const response = healthyResponse();
  delete response["acp-cursor"];

  const snapshot = normalizeUsage(response, { id: null, name: null });
  assert.deepEqual(
    snapshot.providers.map((provider) => provider.status),
    ["ok", "expired", "error", "not_installed", "unauthenticated"],
  );
  assert.equal(snapshot.providers[0]?.windows.length, 2);
  assert.deepEqual(snapshot.providers[2], {
    id: "cursor",
    name: "Cursor",
    status: "error",
    accountEmail: null,
    planLabel: null,
    message: "Cursor usage was not reported by bb.",
    windows: [],
  });
});

test("normalizes Grok and OpenCode and isolates an omitted new provider", () => {
  const response: RawUsageResponse = {
    codex: healthyProvider("Codex weekly", 11),
    "claude-code": healthyProvider("Claude weekly", 22),
    "acp-cursor": healthyProvider("Cursor monthly", 33),
    "acp-grok": healthyProvider("Grok session", 44),
  };

  const snapshot = normalizeUsage(response, { id: null, name: null });
  assert.deepEqual(
    snapshot.providers.map((provider) => [
      provider.id,
      provider.status,
      provider.windows[0]?.label ?? null,
    ]),
    [
      ["codex", "ok", "Codex weekly"],
      ["claudeCode", "ok", "Claude weekly"],
      ["cursor", "ok", "Cursor monthly"],
      ["grok", "ok", "Grok session"],
      ["openCode", "error", null],
    ],
  );
  assert.equal(
    snapshot.providers[4]?.message,
    "OpenCode usage was not reported by bb.",
  );
});

test("clamps progress geometry and rejects non-finite values", () => {
  assert.equal(clampPercent(-3), 0);
  assert.equal(clampPercent(45.5), 45.5);
  assert.equal(clampPercent(140), 100);
  assert.throws(() => clampPercent(Number.NaN), /finite/);

  const response = healthyResponse();
  const codex = response.codex;
  if (codex?.status !== "ok") assert.fail("codex fixture must be healthy");
  codex.windows[0]!.usedPercent = Number.POSITIVE_INFINITY;
  assert.throws(
    () => normalizeUsage(response, { id: null, name: null }),
    /finite/,
  );
});

test("classifies exact usage warning and critical thresholds", () => {
  assert.equal(usageLevel(null), "normal");
  assert.equal(usageLevel(-1), "normal");
  assert.equal(usageLevel(79.9), "normal");
  assert.equal(usageLevel(80), "warning");
  assert.equal(usageLevel(94.9), "warning");
  assert.equal(usageLevel(95), "critical");
  assert.equal(usageLevel(140), "critical");
  assert.throws(() => usageLevel(Number.NaN), /finite/);
});

test("provides Grok and layered OpenCode provider marks", () => {
  const grok = providerMark("grok");
  const openCode = providerMark("openCode");
  assert.equal(grok.title, "Grok Build");
  assert.match(grok.path ?? "", /^M13\.2371/u);
  assert.equal(openCode.title, "OpenCode");
  assert.equal(openCode.paths?.length, 2);
  assert.equal(openCode.paths?.[0]?.fillOpacity, 0.45);
});

test("formats reset, update, percentage, and cost copy safely", () => {
  assert.equal(formatResetTime(null), "Reset unavailable");
  assert.equal(formatResetTime("not-a-date"), "Reset unavailable");
  assert.match(
    formatResetTime("2026-08-17T00:44:00.000Z", "en-US"),
    /^Resets /,
  );
  assert.equal(formatFetchedAt("bad"), "Updated recently");
  assert.match(formatFetchedAt("2026-08-11T17:00:00.000Z", "en-US"), /^Updated /);
  assert.equal(formatUsedPercent(Number.NaN), "—");
  assert.equal(formatUsedPercent(17.25, "en-US"), "17.3");
  assert.equal(
    formatCost({ usedUsdCents: 125, limitUsdCents: 500 }, "en-US"),
    "$1.25 of $5.00",
  );
});

test("uses a reported window when weekly and five-hour labels are absent", () => {
  const cursor = normalizeUsage(
    {
      "acp-cursor": {
        status: "ok",
        accountEmail: "cursor@example.com",
        planLabel: "Ultra",
        windows: [{ label: "Plan usage", usedPercent: 100, resetsAt: null }],
      },
    },
    { id: null, name: null },
  ).providers.find((provider) => provider.id === "cursor")!;
  assert.equal(sidebarUsagePrimarySummary(cursor, "Weekly"), "100%");
});

test("selects the configured compact usage window", () => {
  const provider = normalizeUsage(
    healthyResponse(),
    { id: null, name: null },
  ).providers[0]!;
  const windows = sidebarUsageWindows(provider);

  assert.equal(windows.fiveHour?.label, "Five-hour limit");
  assert.equal(windows.weekly?.label, "Weekly limit");
  assert.equal(sidebarUsageSummary(provider), "120% 5h · 17.3% wk");
  assert.equal(
    sidebarUsagePrimaryWindow(provider, "Weekly")?.label,
    "Weekly limit",
  );
  assert.equal(sidebarUsagePrimarySummary(provider, "Weekly"), "17.3%");
  assert.equal(
    sidebarUsagePrimaryWindow(provider, "Five-hour")?.label,
    "Five-hour limit",
  );
  assert.equal(sidebarUsagePrimarySummary(provider, "Five-hour"), "120%");
});

test("averages compact usage across providers with data, including idle zero-use providers", () => {
  const snapshot = normalizeUsage(
    {
      codex: healthyProvider("Weekly limit", 17),
      "claude-code": healthyProvider("Weekly limit", 2),
      "acp-cursor": healthyProvider("Plan usage", 0),
      "acp-grok": healthyProvider("Weekly limit", 100),
      "acp-opencode": healthyProvider("Weekly", 4),
    },
    { id: null, name: null },
  );
  const items = snapshot.providers.map((provider) => ({
    provider: { ...provider, inUse: provider.id === "codex" },
    selection: selectSidebarUsagePrimary(provider, provider, "Weekly"),
  }));
  const unavailable = items.find((item) => item.provider.id === "grok");
  assert.ok(unavailable);
  unavailable.selection = {
    window: null,
    actualKind: null,
    fallback: "unavailable",
  };

  const average = averageProviderUsage(items);
  assert.equal(average.percent, 5.75);
  assert.equal(average.count, 4);
  assert.deepEqual(average.names, [
    "Codex",
    "Claude Code",
    "Cursor",
    "OpenCode",
  ]);
});

test("caps each provider contribution at 100 percent", () => {
  const snapshot = normalizeUsage(
    {
      codex: healthyProvider("Weekly limit", 120),
      "claude-code": healthyProvider("Weekly limit", 120),
    },
    { id: null, name: null },
  );
  const items = snapshot.providers.map((provider) => ({
    provider,
    selection: selectSidebarUsagePrimary(provider, provider, "Weekly"),
  }));

  assert.equal(averageProviderUsage(items).percent, 100);
});

test("selects the highest available compact usage for an overview summary", () => {
  const snapshot = normalizeUsage(
    {
      codex: healthyProvider("Weekly limit", 80),
      "claude-code": healthyProvider("Weekly limit", 79.9),
      "acp-grok": healthyProvider("Weekly limit", 95),
      "acp-opencode": healthyProvider("Weekly limit", 96),
    },
    { id: null, name: null },
  );
  const items = snapshot.providers
    .filter((provider) => provider.id !== "cursor")
    .map((provider) => ({
      provider,
      selection: selectSidebarUsagePrimary(provider, provider, "Weekly"),
    }));

  const highest = highestSidebarUsagePrimary(items);
  assert.equal(highest?.provider.id, "openCode");
  assert.equal(highest?.selection.window?.usedPercent, 96);
  assert.equal(
    highestSidebarUsagePrimary(
      items.map((item) => ({
        ...item,
        selection: { window: null, actualKind: null, fallback: "unavailable" },
      })),
    ),
    null,
  );
});

test("keeps additional provider windows in expanded details only", () => {
  const provider = providerWithFable();
  const rows = sidebarUsageDetailRows(provider);

  assert.deepEqual(
    rows.map((row) => [row.label, row.window?.label ?? null]),
    [
      ["5-hour limit", "Current session"],
      ["Weekly limit", "Weekly limit"],
      ["Fable", "Fable"],
    ],
  );
  assert.strictEqual(rows[2]?.window, provider.windows[2]);
  assert.equal(sidebarUsagePrimarySummary(provider, "Weekly"), "21%");
  assert.equal(sidebarUsagePrimarySummary(provider, "Five-hour"), "39%");

  const secondFiveHour = {
    ...provider.windows[0]!,
    usedPercent: 55,
    barPercent: 55,
  };
  const duplicateLabelProvider = {
    ...provider,
    windows: [...provider.windows, secondFiveHour],
  };
  const duplicateRows = sidebarUsageDetailRows(duplicateLabelProvider);
  assert.equal(duplicateRows.length, 4);
  assert.strictEqual(duplicateRows[3]?.window, secondFiveHour);
});

test("falls back when the configured compact window is unavailable", () => {
  const provider = normalizeUsage(
    healthyResponse(),
    { id: null, name: null },
  ).providers[0]!;
  const weeklyOnly = {
    ...provider,
    windows: provider.windows.filter(
      (window) => window.label === "Weekly limit",
    ),
  };
  const fiveHourOnly = {
    ...provider,
    windows: provider.windows.filter(
      (window) => window.label === "Five-hour limit",
    ),
  };

  assert.equal(sidebarUsagePrimarySummary(weeklyOnly, "Five-hour"), "17.3%");
  assert.equal(sidebarUsagePrimarySummary(fiveHourOnly, "Weekly"), "120%");
});

test("hides the Codex Pro five-hour row when it is not reported", () => {
  const response = healthyResponse();
  const codex = response.codex;
  if (codex === undefined || codex.status !== "ok") {
    assert.fail("Codex fixture must be healthy");
  }

  const current = normalizeUsage(
    {
      ...response,
      codex: {
        ...codex,
        planLabel: "Prolite",
        windows: [codex.windows[0]!],
      },
    },
    { id: null, name: null },
  ).providers[0]!;
  const previous = normalizeUsage(
    response,
    { id: null, name: null },
  ).providers[0]!;
  const merged = mergeLastKnownWindows(current, previous);

  assert.equal(sidebarUsageWindows(merged).fiveHour, null);
  assert.deepEqual(
    sidebarUsageDetailRows(merged).map((row) => row.label),
    ["Weekly limit"],
  );
});

test("prefers a fresh alternative before merged last-known compact windows", () => {
  const previous = normalizeUsage(
    healthyResponse(),
    { id: null, name: null },
  ).providers[0]!;
  const weekly = sidebarUsageWindows(previous).weekly!;
  const fiveHour = sidebarUsageWindows(previous).fiveHour!;

  const currentWeekly = {
    ...previous,
    windows: [{ ...weekly, usedPercent: 23, barPercent: 23 }],
  };
  const mergedWeekly = mergeLastKnownWindows(currentWeekly, previous);
  const fiveHourSelection = selectSidebarUsagePrimary(
    currentWeekly,
    mergedWeekly,
    "Five-hour",
  );

  assert.equal(fiveHourSelection.actualKind, "Weekly");
  assert.equal(fiveHourSelection.fallback, "current-alternative");
  assert.equal(fiveHourSelection.window?.usedPercent, 23);
  assert.equal(fiveHourSelection.window?.barPercent, 23);
  assert.equal(sidebarUsageWindows(mergedWeekly).fiveHour?.usedPercent, 120);

  const currentFiveHour = {
    ...previous,
    windows: [{ ...fiveHour, usedPercent: 42, barPercent: 42 }],
  };
  const mergedFiveHour = mergeLastKnownWindows(currentFiveHour, previous);
  const weeklySelection = selectSidebarUsagePrimary(
    currentFiveHour,
    mergedFiveHour,
    "Weekly",
  );

  assert.equal(weeklySelection.actualKind, "Five-hour");
  assert.equal(weeklySelection.fallback, "current-alternative");
  assert.equal(weeklySelection.window?.usedPercent, 42);
  assert.equal(weeklySelection.window?.barPercent, 42);
  assert.equal(sidebarUsageWindows(mergedFiveHour).weekly?.usedPercent, 17.25);
});

test("describes configured, actual, and fallback compact windows accessibly", () => {
  const previous = normalizeUsage(
    healthyResponse(),
    { id: null, name: null },
  ).providers[0]!;
  const weekly = sidebarUsageWindows(previous).weekly!;
  const fiveHour = sidebarUsageWindows(previous).fiveHour!;
  const exactWeekly = selectSidebarUsagePrimary(previous, previous, "Weekly");
  const exactFiveHour = selectSidebarUsagePrimary(
    previous,
    previous,
    "Five-hour",
  );
  const weeklyText = sidebarUsagePrimaryAccessibleText(
    "Codex",
    "Weekly",
    exactWeekly,
  );
  const fiveHourText = sidebarUsagePrimaryAccessibleText(
    "Codex",
    "Five-hour",
    exactFiveHour,
  );

  assert.notEqual(weeklyText, fiveHourText);
  assert.match(weeklyText, /Weekly configured; showing Weekly 17\.3%/u);
  assert.match(weeklyText, /Open Codex usage details\./u);
  assert.match(
    sidebarUsagePrimaryAccessibleText(
      "Codex",
      "Weekly",
      exactWeekly,
      true,
    ),
    /Close Codex usage details\./u,
  );
  assert.match(
    fiveHourText,
    /Five-hour configured; showing Five-hour 120%/u,
  );

  const currentWeekly = {
    ...previous,
    windows: [{ ...weekly, usedPercent: 23, barPercent: 23 }],
  };
  const currentFiveHour = {
    ...previous,
    windows: [{ ...fiveHour, usedPercent: 42, barPercent: 42 }],
  };
  const weeklyFallbackText = sidebarUsagePrimaryAccessibleText(
    "Codex",
    "Five-hour",
    selectSidebarUsagePrimary(
      currentWeekly,
      mergeLastKnownWindows(currentWeekly, previous),
      "Five-hour",
    ),
  );
  const fiveHourFallbackText = sidebarUsagePrimaryAccessibleText(
    "Codex",
    "Weekly",
    selectSidebarUsagePrimary(
      currentFiveHour,
      mergeLastKnownWindows(currentFiveHour, previous),
      "Weekly",
    ),
  );

  assert.notEqual(weeklyFallbackText, fiveHourFallbackText);
  assert.match(
    weeklyFallbackText,
    /Five-hour configured; showing Weekly 23% as fallback/u,
  );
  assert.match(
    fiveHourFallbackText,
    /Weekly configured; showing Five-hour 42% as fallback/u,
  );

  const lastKnownText = sidebarUsagePrimaryAccessibleText(
    "Codex",
    "Weekly",
    selectSidebarUsagePrimary(
      { ...previous, windows: [] },
      previous,
      "Weekly",
    ),
  );
  assert.notEqual(lastKnownText, weeklyText);
  assert.match(
    lastKnownText,
    /Weekly configured; showing last-known Weekly 17\.3% as fallback/u,
  );
});

test("keeps last-known sidebar windows through partial and failed refreshes", () => {
  const previous = normalizeUsage(
    healthyResponse(),
    { id: null, name: null },
  ).providers[0]!;
  const partial = {
    ...previous,
    windows: previous.windows.filter((window) => window.label === "Weekly limit"),
  };
  const failed = { ...partial, status: "error" as const, message: "Rate limited" };

  assert.equal(
    sidebarUsageSummary(mergeLastKnownWindows(partial, previous)),
    "120% 5h · 17.3% wk",
  );
  assert.equal(
    sidebarUsageSummary(mergeLastKnownWindows(failed, previous)),
    "120% 5h · 17.3% wk",
  );
  const lastKnownSelection = selectSidebarUsagePrimary(
    { ...previous, windows: [] },
    previous,
    "Weekly",
  );
  assert.equal(lastKnownSelection.actualKind, "Weekly");
  assert.equal(lastKnownSelection.fallback, "last-known");
  assert.equal(lastKnownSelection.window?.usedPercent, 17.25);
});

test("keeps additional last-known windows without stale duplicates", () => {
  const previous = providerWithFable();
  const { fiveHour, weekly } = sidebarUsageWindows(previous);
  const fable = previous.windows.find((window) => window.label === "Fable");
  if (fiveHour === null || weekly === null || fable === undefined) {
    assert.fail("provider fixture must contain all detail windows");
  }

  const currentWeekly = {
    ...previous,
    windows: [{ ...weekly, usedPercent: 32, barPercent: 32 }],
  };
  const mergedWeekly = mergeLastKnownWindows(currentWeekly, previous);
  assert.deepEqual(
    sidebarUsageDetailRows(mergedWeekly).map((row) => [
      row.label,
      row.window?.usedPercent ?? null,
    ]),
    [
      ["5-hour limit", 39],
      ["Weekly limit", 32],
      ["Fable", 21],
    ],
  );
  assert.strictEqual(
    sidebarUsageDetailRows(mergedWeekly)[2]?.window,
    fable,
  );

  const failed = {
    ...previous,
    status: "error" as const,
    message: "Rate limited",
    windows: [],
  };
  assert.deepEqual(
    sidebarUsageDetailRows(mergeLastKnownWindows(failed, previous)).map(
      (row) => row.window?.label ?? null,
    ),
    ["Current session", "Weekly limit", "Fable"],
  );

  const freshFable = { ...fable, usedPercent: 63, barPercent: 63 };
  const mergedFable = mergeLastKnownWindows(
    { ...previous, windows: [freshFable] },
    previous,
  );
  const mergedFableWindows = mergedFable.windows.filter(
    (window) => window.label === "Fable",
  );
  assert.deepEqual(mergedFableWindows, [freshFable]);
  assert.strictEqual(mergedFableWindows[0], freshFable);

  const canonicalLookingExtra = {
    ...fiveHour,
    label: "Five-hour bonus",
    usedPercent: 12,
    barPercent: 12,
  };
  const currentAlias = {
    ...fiveHour,
    label: "5 hour limit",
    usedPercent: 44,
    barPercent: 44,
  };
  const mergedAlias = mergeLastKnownWindows(
    { ...previous, windows: [currentAlias] },
    { ...previous, windows: [...previous.windows, canonicalLookingExtra] },
  );
  assert.deepEqual(
    sidebarUsageDetailRows(mergedAlias).map((row) => row.window?.label ?? null),
    ["5 hour limit", "Weekly limit", "Fable", "Five-hour bonus"],
  );

});

test("mergeLastKnownWindows preserves provider and per-account resetCredits when fresh snapshot omits them", () => {
  const weekly = {
    label: "Weekly limit",
    usedPercent: 30,
    barPercent: 30,
    resetsAt: "2026-11-30T03:00:00.000Z",
    cost: null,
  };
  const savedResetCredits = {
    availableCount: 2,
    nextExpiresAt: "2026-11-30T03:00:00.000Z",
    credits: [
      { expiresAt: "2026-11-30T03:00:00.000Z", kind: "weekly" as const },
      { expiresAt: "2026-12-10T22:00:00.000Z", kind: "grant" as const },
    ],
    readOnly: true,
  };
  const previous = {
    id: "claudeCode" as const,
    name: "Claude Code",
    status: "ok" as const,
    accountEmail: "a@example.com",
    planLabel: "Max",
    message: null,
    windows: [weekly],
    resetCredits: savedResetCredits,
    accounts: [
      {
        id: "acc-1",
        label: "Primary",
        status: "ok" as const,
        accountEmail: "a@example.com",
        planLabel: "Max",
        message: null,
        observedAt: null,
        windows: [weekly],
        resetCredits: savedResetCredits,
      },
    ],
  };

  // Fresh snapshot has windows (or empty windows) but resetCredits is omitted (e.g. during 429).
  const freshWithoutResets = {
    ...previous,
    resetCredits: undefined,
    accounts: [
      {
        ...previous.accounts[0]!,
        resetCredits: null,
      },
    ],
  };
  const merged = mergeLastKnownWindows(freshWithoutResets, previous);
  assert.deepEqual(merged.resetCredits, savedResetCredits);
  assert.deepEqual(merged.accounts?.[0]?.resetCredits, savedResetCredits);

  // Also preserves resetCredits when previous.windows is empty.
  const previousEmptyWindows = { ...previous, windows: [] };
  const mergedEmptyWindows = mergeLastKnownWindows(freshWithoutResets, previousEmptyWindows);
  assert.deepEqual(mergedEmptyWindows.resetCredits, savedResetCredits);
  assert.deepEqual(mergedEmptyWindows.accounts?.[0]?.resetCredits, savedResetCredits);
});

test("reads usage from every connected machine and skips offline ones", async () => {
  const hostIds = new Set<string | undefined>();
  const sdk = makeSdk({
    hosts: {
      async list() {
        return [
          { id: "host_1", name: "Mac", status: "connected", lastSeenAt: 1 },
          { id: "host_2", name: "NUC", status: "disconnected", lastSeenAt: 2 },
        ];
      },
    },
    system: {
      async usageLimits(args) {
        hostIds.add(args?.hostId);
        return healthyResponse();
      },
    },
  });

  await loadUsageSnapshot(sdk, new Date(), Promise.resolve({}), Promise.resolve([]));
  assert.deepEqual([...hostIds], ["host_1"]);
});

function codexReading(accountEmail: string | null, usedPercent: number) {
  return {
    codex: {
      status: "ok" as const,
      accountEmail,
      planLabel: "Plus",
      windows: [{ label: "Weekly limit", usedPercent, resetsAt: null }],
    },
  };
}

async function loadCodex(sdk: UsageSdk) {
  const snapshot = await loadUsageSnapshot(
    sdk,
    new Date(),
    Promise.resolve({}),
    Promise.resolve([]),
  );
  return snapshot.providers.find((provider) => provider.id === "codex")!;
}

const TWO_MACHINES: Pick<UsageSdk["hosts"], "list"> = {
  async list() {
    return [
      { id: "host_1", name: "Mac", status: "connected", lastSeenAt: 100 },
      { id: "host_2", name: "NUC", status: "connected", lastSeenAt: 200 },
    ];
  },
};

test("shows one account seen on two machines with its freshest reading", async () => {
  const sdk = makeSdk({
    hosts: {
      async list() {
        return [
          { id: "host_old", name: "NUC", status: "connected", lastSeenAt: 100 },
          { id: "host_new", name: "Mac", status: "connected", lastSeenAt: 200 },
        ];
      },
    },
    system: {
      async usageLimits(args) {
        return args?.hostId === "host_new"
          ? codexReading("Mateo@Example.com", 40)
          : codexReading("mateo@example.com", 10);
      },
    },
  });

  const codex = await loadCodex(sdk);
  assert.equal(codex.accounts, undefined);
  assert.equal(codex.accountEmail, "Mateo@Example.com");
  assert.equal(codex.windows[0]?.usedPercent, 40);
});

test("lists different accounts from different machines, freshest first", async () => {
  const sdk = makeSdk({
    hosts: TWO_MACHINES,
    system: {
      async usageLimits(args) {
        return args?.hostId === "host_1"
          ? codexReading("a@example.com", 10)
          : codexReading("b@example.com", 30);
      },
    },
  });

  const codex = await loadCodex(sdk);
  assert.deepEqual(
    codex.accounts?.map((account) => [account.label, account.accountEmail]),
    [
      ["NUC", "b@example.com"],
      ["Mac", "a@example.com"],
    ],
  );
  assert.equal(codex.currentAccountId, undefined);
});

test("keeps accounts without an email separate per machine", async () => {
  const sdk = makeSdk({
    hosts: TWO_MACHINES,
    system: {
      async usageLimits() {
        return codexReading(null, 10);
      },
    },
  });

  const codex = await loadCodex(sdk);
  assert.deepEqual(
    codex.accounts?.map((account) => account.label).sort(),
    ["Mac", "NUC"],
  );
});

test("skips a machine whose usage read fails without failing the snapshot", async () => {
  const sdk = makeSdk({
    hosts: TWO_MACHINES,
    system: {
      async usageLimits(args) {
        if (args?.hostId === "host_2") throw new Error("usage unavailable");
        return codexReading("a@example.com", 10);
      },
    },
  });

  const codex = await loadCodex(sdk);
  assert.equal(codex.status, "ok");
  assert.equal(codex.accounts, undefined);
});

test("falls back to the primary machine when the host list is unreadable", async () => {
  const calls: unknown[] = [];
  const sdk = makeSdk({
    hosts: {
      async list() {
        throw new Error("hosts unavailable");
      },
    },
    system: {
      async usageLimits(args) {
        calls.push(args);
        return healthyResponse();
      },
    },
  });

  await loadUsageSnapshot(sdk, new Date(), Promise.resolve({}), Promise.resolve([]));
  assert.equal(calls[0], undefined);
});

test("keeps a single unhealthy status when no machine reports usage", async () => {
  const sdk = makeSdk({
    system: {
      async usageLimits() {
        return { codex: { status: "expired" as const } };
      },
    },
  });

  const codex = await loadCodex(sdk);
  assert.equal(codex.status, "expired");
  assert.equal(codex.accounts, undefined);
});

test("leaves provider activity unknown when thread counts are unavailable", async () => {
  const sdk = makeSdk({
    threads: {
      async count() {
        throw new Error("thread counts unavailable");
      },
    },
  });

  const snapshot = await loadUsageSnapshot(
    sdk,
    new Date(),
    Promise.resolve({}),
    Promise.resolve([]),
  );

  assert.ok(snapshot.providers.every((provider) => provider.inUse === undefined));
  assert.ok(snapshot.providers.every((provider) => !Object.hasOwn(provider, "inUse")));
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
});

test("marks inactive providers only when every thread count succeeds", async () => {
  const sdk = makeSdk({
    threads: {
      async count(args) {
        const status = args?.status;
        return {
          total: status === "active" ? 1 : 0,
          groups: status === "active" ? [{ key: "codex", count: 1 }] : [],
        };
      },
    },
  });

  const snapshot = await loadUsageSnapshot(
    sdk,
    new Date(),
    Promise.resolve({}),
    Promise.resolve([]),
  );

  assert.equal(
    snapshot.providers.find((provider) => provider.id === "codex")?.inUse,
    true,
  );
  assert.equal(
    snapshot.providers.find((provider) => provider.id === "claudeCode")?.inUse,
    false,
  );
});

test("keeps activity unknown when thread counts omit provider groups", async () => {
  const sdk = makeSdk({
    threads: {
      async count(args) {
        const status = args?.status;
        return {
          total: status === "active" ? 1 : 0,
        };
      },
    },
  });

  const snapshot = await loadUsageSnapshot(
    sdk,
    new Date(),
    Promise.resolve({}),
    Promise.resolve([]),
  );

  assert.ok(snapshot.providers.every((provider) => provider.inUse === undefined));
  assert.ok(snapshot.providers.every((provider) => !Object.hasOwn(provider, "inUse")));
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
});

test("omits activity when the thread count API is absent", async () => {
  const snapshot = await loadUsageSnapshot(
    makeSdk({ threads: {} }),
    new Date(),
    Promise.resolve({}),
    Promise.resolve([]),
  );

  assert.ok(snapshot.providers.every((provider) => !Object.hasOwn(provider, "inUse")));
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
});

test("keeps known activity while omitting unknown activity for unmapped providers", async () => {
  const snapshot = await loadUsageSnapshot(
    makeSdk({
      threads: {
        async count(args) {
          return args?.status === "active"
            ? { total: 2, groups: [{ key: "codex", count: 1 }, { key: "pi", count: 1 }] }
            : { total: 0, groups: [] };
        },
      },
    }),
    new Date(),
    Promise.resolve({}),
    Promise.resolve([]),
  );

  assert.equal(snapshot.providers.find((provider) => provider.id === "codex")?.inUse, true);
  assert.ok(snapshot.providers
    .filter((provider) => provider.id !== "codex")
    .every((provider) => !Object.hasOwn(provider, "inUse")));
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
});

test("removes stale activity without mutating the input snapshot", () => {
  for (const staleActivity of [true, false]) {
    const snapshot = normalizeUsage(healthyResponse(), { id: null, name: null });
    snapshot.providers = snapshot.providers.map((provider) => ({
      ...provider,
      inUse: staleActivity,
    }));
    const result = markProvidersInUse(snapshot, new Set(["codex"]), false);

    assert.equal(result.providers.find((provider) => provider.id === "codex")?.inUse, true);
    assert.ok(result.providers
      .filter((provider) => provider.id !== "codex")
      .every((provider) => !Object.hasOwn(provider, "inUse")));
    assert.ok(snapshot.providers.every((provider) => provider.inUse === staleActivity));
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  }
});

test("prefers a healthy machine reading over a fresher unhealthy one", async () => {
  const sdk = makeSdk({
    hosts: TWO_MACHINES,
    system: {
      async usageLimits(args) {
        return args?.hostId === "host_2"
          ? { codex: { status: "expired" as const } }
          : codexReading("a@example.com", 10);
      },
    },
  });

  const codex = await loadCodex(sdk);
  assert.equal(codex.status, "ok");
  assert.equal(codex.accountEmail, "a@example.com");
  assert.equal(codex.accounts, undefined);
});

test("ignores Keychain overrides while a machine reports Claude Code healthy", async () => {
  const sdk = makeSdk({
    system: {
      async usageLimits() {
        return {
          "claude-code": {
            status: "ok" as const,
            accountEmail: "a@example.com",
            planLabel: "Max",
            windows: [],
          },
        };
      },
    },
  });

  const snapshot = await loadUsageSnapshot(
    sdk,
    new Date(),
    Promise.resolve({
      "claude-code": {
        status: "ok" as const,
        accountEmail: null,
        planLabel: "Pro",
        windows: [],
      },
    }),
    Promise.resolve([]),
  );
  const claude = snapshot.providers.find((provider) => provider.id === "claudeCode")!;
  assert.equal(claude.accountEmail, "a@example.com");
  assert.equal(claude.planLabel, "Max");
});

test("characterizes formatResetTime for null, invalid, and ISO timestamps with locale", () => {
  assert.equal(formatResetTime(null), "Reset unavailable");
  assert.equal(formatResetTime(null, "en-US"), "Reset unavailable");
  assert.equal(formatResetTime("", "en-US"), "Reset unavailable");
  assert.equal(formatResetTime("not-a-date", "en-US"), "Reset unavailable");

  // Local-time ISO string without offset is timezone-independent.
  assert.equal(formatResetTime("2026-08-17T14:05:00", "en-US"), "Resets Mon 2:05 PM");

  // UTC ISO string matches Intl.DateTimeFormat short weekday + numeric hour + 2-digit minute.
  const utcIso = "2026-08-17T00:44:00.000Z";
  const expectedUtc = `Resets ${new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(utcIso))}`;
  assert.equal(formatResetTime(utcIso, "en-US"), expectedUtc);
});

test("characterizes sidebarUsageWindows classification by kind and label fallback", () => {
  const byKind: ProviderUsage = {
    id: "codex",
    name: "Codex",
    status: "ok",
    accountEmail: null,
    planLabel: "Plus",
    message: null,
    windows: [
      {
        label: "Burst quota",
        usedPercent: 41,
        barPercent: 41,
        resetsAt: null,
        cost: null,
        kind: "five-hour",
      },
      {
        label: "Rolling quota",
        usedPercent: 18,
        barPercent: 18,
        resetsAt: null,
        cost: null,
        kind: "weekly",
      },
      {
        label: "Custom quota",
        usedPercent: 90,
        barPercent: 90,
        resetsAt: null,
        cost: null,
        kind: "custom",
      },
    ],
  };
  const kindResult = sidebarUsageWindows(byKind);
  assert.equal(kindResult.fiveHour?.label, "Burst quota");
  assert.equal(kindResult.weekly?.label, "Rolling quota");

  const nonMatchingKind: ProviderUsage = {
    ...byKind,
    windows: [
      {
        label: "Daily quota",
        usedPercent: 25,
        barPercent: 25,
        resetsAt: null,
        cost: null,
        kind: "daily",
      },
      {
        label: "Plan usage",
        usedPercent: 60,
        barPercent: 60,
        resetsAt: null,
        cost: null,
      },
    ],
  };
  assert.deepEqual(sidebarUsageWindows(nonMatchingKind), {
    fiveHour: null,
    weekly: null,
  });

  // Label fallback without kind across label variants (picks first match for standard providers).
  const byLabel: ProviderUsage = {
    ...byKind,
    windows: [
      {
        label: "Current session",
        usedPercent: 22,
        barPercent: 22,
        resetsAt: null,
        cost: null,
      },
      {
        label: "5-hour limit",
        usedPercent: 88,
        barPercent: 88,
        resetsAt: null,
        cost: null,
      },
      {
        label: "7-day quota",
        usedPercent: 15,
        barPercent: 15,
        resetsAt: null,
        cost: null,
      },
      {
        label: "Weekly limit",
        usedPercent: 75,
        barPercent: 75,
        resetsAt: null,
        cost: null,
      },
    ],
  };
  const labelResult = sidebarUsageWindows(byLabel);
  assert.equal(labelResult.fiveHour?.label, "Current session");
  assert.equal(labelResult.weekly?.label, "7-day quota");

  // Antigravity omits kind and relies on label fallback, selecting the highest usedPercent per bucket.
  const antigravity = normalizeAntigravityOutput({
    groups: [
      {
        name: "Gemini Models",
        windows: [
          { label: "5h", remaining_fraction: 0.8 },
          { label: "weekly", remaining_fraction: 0.4 },
        ],
      },
      {
        name: "Claude and GPT models",
        windows: [
          { label: "5h", remaining_fraction: 0.25 },
          { label: "weekly", remaining_fraction: 0.9 },
        ],
      },
    ],
  });
  assert.ok(antigravity.windows.every((window) => window.kind === undefined));
  const antigravityResult = sidebarUsageWindows(antigravity);
  assert.equal(antigravityResult.fiveHour?.label, "Claude/GPT: 5-hour limit");
  assert.equal(antigravityResult.fiveHour?.usedPercent, 75);
  assert.equal(antigravityResult.weekly?.label, "Gemini: Weekly limit");
  assert.equal(antigravityResult.weekly?.usedPercent, 60);
});

test("classifies usage window kind from explicit kind or label fallback", () => {
  // Explicit kind takes precedence over label text.
  assert.equal(
    classifyUsageWindowKind({ label: "Plan usage", kind: "five-hour" }),
    "five-hour",
  );
  assert.equal(
    classifyUsageWindowKind({ label: "Plan usage", kind: "weekly" }),
    "weekly",
  );
  assert.equal(
    classifyUsageWindowKind({ label: "5-hour limit", kind: "daily" }),
    "other",
  );
  assert.equal(
    classifyUsageWindowKind({ label: "Weekly limit", kind: "custom" }),
    "other",
  );
  assert.equal(
    classifyUsageWindowKind({ label: "Weekly limit", kind: "daily" }),
    "other",
  );
  assert.equal(
    classifyUsageWindowKind({ label: "5-hour limit", kind: "custom" }),
    "other",
  );

  // Undefined kind falls back to five-hour label patterns.
  assert.equal(classifyUsageWindowKind({ label: "Five-hour limit" }), "five-hour");
  assert.equal(classifyUsageWindowKind({ label: "5-hour limit" }), "five-hour");
  assert.equal(classifyUsageWindowKind({ label: "5 hour" }), "five-hour");
  assert.equal(classifyUsageWindowKind({ label: "Current session" }), "five-hour");

  // Undefined kind falls back to weekly label patterns.
  assert.equal(classifyUsageWindowKind({ label: "Weekly limit" }), "weekly");
  assert.equal(classifyUsageWindowKind({ label: "7-day" }), "weekly");
  assert.equal(classifyUsageWindowKind({ label: "7 day" }), "weekly");
  assert.equal(classifyUsageWindowKind({ label: "Seven day" }), "weekly");

  // Unmatched label with undefined kind maps to other.
  assert.equal(classifyUsageWindowKind({ label: "Plan usage" }), "other");
});

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const FORTY_EIGHT_HOURS_MS = 48 * HOUR_MS;
const LOCAL_RESET_ISO = "2026-08-17T14:05:00";
const LOCAL_RESET_MS = Date.parse(LOCAL_RESET_ISO);

test("formats five-hour windows as relative hours and minutes regardless of duration", () => {
  // Explicit kind takes precedence over label.
  assert.equal(
    formatResetTime(
      { label: "Plan usage", kind: "five-hour", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - (3 * HOUR_MS + 45 * MINUTE_MS),
    ),
    "Resets in 3h 45m",
  );
  // Label fallback without kind (including Antigravity labels).
  assert.equal(
    formatResetTime(
      { label: "Gemini: 5-hour limit", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - (2 * HOUR_MS),
    ),
    "Resets in 2h 0m",
  );
  // Hours === 0 omits the hours component.
  assert.equal(
    formatResetTime(
      { label: "Current session", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - 42 * MINUTE_MS,
    ),
    "Resets in 42m",
  );
  // Sub-minute positive diff and non-positive diff clamp/floor to 0m.
  assert.equal(
    formatResetTime(
      { label: "Five-hour limit", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - (MINUTE_MS - 1),
    ),
    "Resets in 0m",
  );
  assert.equal(
    formatResetTime(
      { label: "Five-hour limit", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS,
    ),
    "Resets in 0m",
  );
  assert.equal(
    formatResetTime(
      { label: "Five-hour limit", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS + 5 * MINUTE_MS,
    ),
    "Resets in 0m",
  );
  // Still relative even when diffMs >= 48h.
  assert.equal(
    formatResetTime(
      { label: "Five-hour limit", kind: "five-hour", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - FORTY_EIGHT_HOURS_MS,
    ),
    "Resets in 48h 0m",
  );
  assert.equal(
    formatResetTime(
      { label: "Claude/GPT: 5-hour limit", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - (50 * HOUR_MS + 15 * MINUTE_MS),
    ),
    "Resets in 50h 15m",
  );
});

test("formats weekly windows as relative under 48h and legacy date at or above 48h", () => {
  // 48h - 1ms floors to 47h 59m (no 48h 0m rounding artifact).
  assert.equal(
    formatResetTime(
      { label: "Rolling quota", kind: "weekly", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - (FORTY_EIGHT_HOURS_MS - 1),
    ),
    "Resets in 47h 59m",
  );
  assert.equal(
    formatResetTime(
      { label: "Gemini: Weekly limit", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - (FORTY_EIGHT_HOURS_MS - 1),
    ),
    "Resets in 47h 59m",
  );
  // Exact 48h and > 48h use legacy Intl.DateTimeFormat.
  assert.equal(
    formatResetTime(
      { label: "Weekly limit", kind: "weekly", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - FORTY_EIGHT_HOURS_MS,
    ),
    "Resets Mon 2:05 PM",
  );
  assert.equal(
    formatResetTime(
      { label: "7-day quota", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS - (FORTY_EIGHT_HOURS_MS + HOUR_MS),
    ),
    "Resets Mon 2:05 PM",
  );
  // Non-positive diffMs clamps to 0m.
  assert.equal(
    formatResetTime(
      { label: "Weekly limit", kind: "weekly", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS,
    ),
    "Resets in 0m",
  );
  assert.equal(
    formatResetTime(
      { label: "Weekly limit", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      LOCAL_RESET_MS + 10 * MINUTE_MS,
    ),
    "Resets in 0m",
  );
});

test("formats non-five-hour/weekly windows and raw ISO strings with legacy date format", () => {
  const twoHoursBefore = LOCAL_RESET_MS - 2 * HOUR_MS;
  assert.equal(
    formatResetTime(
      { label: "5-hour limit", kind: "daily", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      twoHoursBefore,
    ),
    "Resets Mon 2:05 PM",
  );
  assert.equal(
    formatResetTime(
      { label: "Weekly limit", kind: "custom", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      twoHoursBefore,
    ),
    "Resets Mon 2:05 PM",
  );
  assert.equal(
    formatResetTime(
      { label: "Plan usage", resetsAt: LOCAL_RESET_ISO },
      "en-US",
      twoHoursBefore,
    ),
    "Resets Mon 2:05 PM",
  );
  assert.equal(
    formatResetTime(LOCAL_RESET_ISO, "en-US", twoHoursBefore),
    "Resets Mon 2:05 PM",
  );
  assert.equal(
    formatResetTime(LOCAL_RESET_ISO, "en-US"),
    "Resets Mon 2:05 PM",
  );
});

test("returns Reset unavailable for null or invalid resetsAt both raw and in windows", () => {
  assert.equal(formatResetTime(null, "en-US", LOCAL_RESET_MS), "Reset unavailable");
  assert.equal(formatResetTime("not-a-date", "en-US", LOCAL_RESET_MS), "Reset unavailable");
  assert.equal(
    formatResetTime(
      { label: "Five-hour limit", kind: "five-hour", resetsAt: null },
      "en-US",
      LOCAL_RESET_MS,
    ),
    "Reset unavailable",
  );
  assert.equal(
    formatResetTime(
      { label: "Five-hour limit", kind: "five-hour", resetsAt: "not-a-date" },
      "en-US",
      LOCAL_RESET_MS,
    ),
    "Reset unavailable",
  );
  assert.equal(
    formatResetTime(
      { label: "Weekly limit", kind: "weekly", resetsAt: null },
      "en-US",
      LOCAL_RESET_MS,
    ),
    "Reset unavailable",
  );
  assert.equal(
    formatResetTime(
      { label: "Weekly limit", kind: "weekly", resetsAt: "" },
      "en-US",
      LOCAL_RESET_MS,
    ),
    "Reset unavailable",
  );
});

test("drops a last-known extra window whose reset has already passed", () => {
  const nowMs = Date.parse("2026-11-23T10:00:00.000Z");
  const base = providerWithFable();
  const stale = {
    label: "Monthly",
    usedPercent: 25,
    barPercent: 25,
    resetsAt: "2026-11-08T17:04:24.000Z",
    cost: null,
  };
  const live = {
    label: "Monthly limit",
    usedPercent: 0,
    barPercent: 0,
    resetsAt: "2026-12-08T17:04:24.000Z",
    cost: null,
  };

  const merged = mergeLastKnownWindows(
    { ...base, windows: [...base.windows, live] },
    { ...base, windows: [...base.windows, stale] },
    nowMs,
  );

  assert.deepEqual(
    merged.windows.map((window) => window.label),
    ["Current session", "Weekly limit", "Fable", "Monthly limit"],
  );
});

test("keeps a last-known extra window that has not reset yet", () => {
  const nowMs = Date.parse("2026-11-23T10:00:00.000Z");
  const base = providerWithFable();
  const pending = {
    label: "Monthly limit",
    usedPercent: 25,
    barPercent: 25,
    resetsAt: "2026-12-08T17:04:24.000Z",
    cost: null,
  };
  const weekly = sidebarUsageWindows(base).weekly!;

  const merged = mergeLastKnownWindows(
    { ...base, windows: [weekly] },
    { ...base, windows: [...base.windows, pending] },
    nowMs,
  );

  assert.deepEqual(
    merged.windows.map((window) => [window.label, window.usedPercent]),
    [
      ["Current session", 39],
      ["Weekly limit", 21],
      ["Fable", 21],
      ["Monthly limit", 25],
    ],
  );
});

test("uses the host working Codex login when BB reports that host Codex expired", async () => {
  const calls: string[] = [];
  const sdk = makeSdk({
    hosts: {
      async list() {
        return [
          { id: "host_mac", name: "Mac", status: "connected", lastSeenAt: 100 },
          { id: "host_nuc", name: "NUC", status: "connected", lastSeenAt: 200 },
        ];
      },
    },
    system: {
      async usageLimits(args) {
        return args?.hostId === "host_mac"
          ? { codex: { status: "expired" as const } }
          : codexReading("account-a@example.com", 55);
      },
    },
  });
  const snapshot = await loadUsageSnapshot(
    sdk,
    new Date(),
    Promise.resolve({}),
    Promise.resolve([]),
    async (hostId) => {
      calls.push(hostId);
      return hostId === "host_mac"
        ? {
            status: "ok" as const,
            accountEmail: "account-b@example.com",
            planLabel: "Self_serve_business_prolite",
            windows: [
              {
                label: "Weekly limit",
                usedPercent: 100,
                resetsAt: "2026-12-22T19:42:42.000Z",
                kind: "weekly" as const,
              },
            ],
          }
        : null;
    },
  );
  const codex = snapshot.providers.find((provider) => provider.id === "codex")!;
  assert.deepEqual(
    codex.accounts?.map((account) => [
      account.label,
      account.accountEmail,
      account.windows[0]?.usedPercent,
    ]),
    [
      ["NUC", "account-a@example.com", 55],
      ["Mac", "account-b@example.com", 100],
    ],
  );
  assert.equal(codex.accountEmail, "account-a@example.com");
  assert.deepEqual(calls, ["host_mac"]);
});
