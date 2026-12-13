import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ProviderUsage, UsageWindow } from "./usage.ts";

/** One user's measured cap (discuss.ai.google.dev, 2026-12-11); Google does not publish the real one. */
export const DEFAULT_ULTRA_LIMIT_USD = 183;

const DAY_MS = 86_400_000;
const CYCLE_MS = 30 * DAY_MS;
const REFRESH_INTERVAL_MS = 5 * 60_000;
// Sessions last written before the pilot started cannot hold Google AI Ultra calls.
const PILOT_START_MS = Date.parse("2026-12-09T00:00:00Z");
// shortcut: Neon's API prices for every Ultra model; add Hydrogen, Carbon and Flash-Lite prices once they are used.
const USD_PER_TOKEN = { input: 3e-6, cacheRead: 0.15e-6, output: 15e-6 };
// Google's message, or the one Pi writes when Google sends none.
const ALLOWANCE_ERROR = /reached your monthly .*allowance|Monthly Google AI Ultra allowance reached/i;
const DURATION_UNIT_MS: Record<string, number> = { d: DAY_MS, h: 3_600_000, m: 60_000 };

export interface UltraLog {
  calls: { key: string; at: number; usd: number }[];
  limitHits: { at: number; resetsAt: number | null }[];
}

interface SessionMessage {
  role?: unknown;
  provider?: unknown;
  timestamp?: unknown;
  usage?: Record<string, unknown>;
  errorMessage?: unknown;
}

function tokens(usage: Record<string, unknown> | undefined, key: string): number {
  const value = usage?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Pi writes "Resets in 2d 3h", "3h 5m" or "45m" (formatDuration in pi-ai). */
function resetsInMs(message: string): number | null {
  const match = /resets in ((?:\d+[dhm]\s*)+)/i.exec(message);
  if (match === null) return null;
  let ms = 0;
  for (const [, amount, unit] of match[1].matchAll(/(\d+)([dhm])/gi)) {
    ms += Number(amount) * DURATION_UNIT_MS[unit.toLowerCase()];
  }
  return ms;
}

/** Google AI Ultra calls and allowance errors in one Pi session file. */
export function parseUltraSessionText(text: string): UltraLog {
  const log: UltraLog = { calls: [], limitHits: [] };
  for (const line of text.split("\n")) {
    if (!line.includes('"google-ai-ultra"')) continue;
    let message: SessionMessage | undefined;
    try {
      message = (JSON.parse(line) as { message?: SessionMessage }).message;
    } catch {
      continue;
    }
    if (message?.role !== "assistant" || message.provider !== "google-ai-ultra") continue;
    const at = message.timestamp;
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    const usd =
      tokens(message.usage, "input") * USD_PER_TOKEN.input +
      tokens(message.usage, "cacheRead") * USD_PER_TOKEN.cacheRead +
      tokens(message.usage, "output") * USD_PER_TOKEN.output;
    log.calls.push({ key: `${at}:${tokens(message.usage, "totalTokens")}`, at, usd });
    if (typeof message.errorMessage === "string" && ALLOWANCE_ERROR.test(message.errorMessage)) {
      const resetsIn = resetsInMs(message.errorMessage);
      log.limitHits.push({ at, resetsAt: resetsIn === null ? null : at + resetsIn });
    }
  }
  return log;
}

/**
 * Estimated share of the monthly allowance: a cycle runs 30 days from its first
 * call, and the next one starts at the first call after it ends, or after the
 * reset Google gave with an allowance error once that time has passed.
 */
export function ultraEstimateWindow(
  logs: readonly UltraLog[],
  limitUsd: number,
  now: number,
): UsageWindow | null {
  // Forked sessions copy earlier messages, so the same call can be in several files.
  const allCalls = [
    ...new Map(logs.flatMap((log) => log.calls).map((call) => [call.key, call])).values(),
  ].sort((a, b) => a.at - b.at);
  if (allCalls.length === 0) return null;
  const hits = logs.flatMap((log) => log.limitHits);
  const lastReset = hits.reduce(
    (latest, limitHit) =>
      limitHit.resetsAt !== null && limitHit.resetsAt <= now
        ? Math.max(latest, limitHit.resetsAt)
        : latest,
    Number.NEGATIVE_INFINITY,
  );
  const calls = allCalls.filter((call) => call.at >= lastReset);
  let start = calls[0]?.at ?? lastReset;
  for (const call of calls) if (call.at >= start + CYCLE_MS) start = call.at;
  const end = start + CYCLE_MS;
  const open = calls.length > 0 && now < end;
  const usedUsd = open
    ? calls.filter((call) => call.at >= start).reduce((sum, call) => sum + call.usd, 0)
    : 0;
  const hit = hits
    .filter((limitHit) => limitHit.at >= start && (limitHit.resetsAt ?? end) > now)
    .sort((a, b) => b.at - a.at)[0];
  const usedPercent = hit === undefined ? (usedUsd / limitUsd) * 100 : 100;
  const resetsAt = hit === undefined ? (open ? end : null) : (hit.resetsAt ?? end);
  return {
    label: `Pi AI Ultra (est. $${Math.round(usedUsd)} of $${limitUsd})`,
    usedPercent,
    barPercent: Math.min(100, Math.max(0, usedPercent)),
    resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
    cost: null,
  };
}

export function withUltraEstimate(provider: ProviderUsage, window: UsageWindow | null): ProviderUsage {
  return window === null ? provider : { ...provider, windows: [...provider.windows, window] };
}

const fileLogs = new Map<string, { mtimeMs: number; size: number; log: UltraLog }>();
let refreshInFlight: Promise<void> | null = null;
let lastRefreshStartedAt = 0;

async function refreshUltraLogs(directories: readonly string[]): Promise<void> {
  for (const directory of directories) {
    const names = await readdir(directory, { recursive: true }).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(directory, name);
      try {
        const info = await stat(file);
        if (info.mtimeMs < PILOT_START_MS) continue;
        const known = fileLogs.get(file);
        if (known?.mtimeMs === info.mtimeMs && known.size === info.size) continue;
        fileLogs.set(file, {
          mtimeMs: info.mtimeMs,
          size: info.size,
          log: parseUltraSessionText(await readFile(file, "utf8")),
        });
      } catch {
        // A session deleted or unreadable mid-scan is skipped until the next refresh.
      }
    }
  }
}

/**
 * Per-file Ultra logs from this machine's Pi sessions (BB threads and terminal
 * Pi), re-read at most every 5 minutes and only for files that changed.
 */
export function getCachedUltraLogs(bbDataDir: string): UltraLog[] {
  if (refreshInFlight === null && Date.now() - lastRefreshStartedAt >= REFRESH_INTERVAL_MS) {
    lastRefreshStartedAt = Date.now();
    refreshInFlight = refreshUltraLogs([
      path.join(bbDataDir, "plugins", "provider-pi-bolt", "bridge-data", "sessions"),
      path.join(homedir(), ".pi-bolt", "agent", "sessions"),
      path.join(homedir(), ".pi", "agent", "sessions"),
    ])
      .catch((error: unknown) => {
        console.warn(`[usage-tracker] Google AI Ultra log scan failed: ${String(error)}`);
      })
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return [...fileLogs.values()].map((entry) => entry.log);
}
