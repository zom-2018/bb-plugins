import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { RawHealthyProviderUsage, RawUsageWindow } from "./usage.ts";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const FETCH_TIMEOUT_MS = 10_000;
const CACHE_MS = 60_000;
// Pi keeps the Codex login it last refreshed; the Codex CLI's own copy can be stale.
const PI_AUTH_PATHS = [
  path.join(".pi-bolt", "agent", "auth.json"),
  path.join(".pi", "agent", "auth.json"),
] as const;
// Same labels provider-codex reports to BB.
const PLAN_LABELS: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  education: "Education",
  edu: "Education",
  enterprise: "Enterprise",
};

export interface PiCodexCredential {
  accessToken: string;
  accountId: string;
  expiresAtMs: number;
}

export interface PiCodexUsageReading {
  usage: RawHealthyProviderUsage;
  resetCreditsAvailableCount: number | null;
}

export interface LoadPiCodexUsageOptions {
  homeDir?: string;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function planLabel(planType: string | null): string | null {
  if (planType === null || planType === "") return null;
  return (
    PLAN_LABELS[planType] ?? planType.charAt(0).toUpperCase() + planType.slice(1)
  );
}

function usageWindow(value: unknown, defaultLabel: string): RawUsageWindow | null {
  const record = asRecord(value);
  if (record === null) return null;
  const used = record.used_percent;
  if (typeof used !== "number" || !Number.isFinite(used)) return null;
  const seconds =
    typeof record.limit_window_seconds === "number" &&
    Number.isFinite(record.limit_window_seconds)
      ? record.limit_window_seconds
      : null;
  const kind =
    seconds === 18_000
      ? "five-hour"
      : seconds === 86_400
        ? "daily"
        : seconds === 604_800
          ? "weekly"
          : "custom";
  const resetAt = record.reset_at;
  return {
    label: seconds === 604_800 ? "Weekly limit" : defaultLabel,
    usedPercent: Math.min(100, Math.max(0, Math.round(used))),
    resetsAt:
      typeof resetAt === "number" && Number.isFinite(resetAt)
        ? new Date(resetAt * 1000).toISOString()
        : null,
    kind,
  };
}

/** Normalizes ChatGPT's wham/usage response into BB's Codex usage shape. */
export function normalizePiCodexUsage(data: unknown): PiCodexUsageReading | null {
  const root = asRecord(data);
  if (root === null) return null;
  const rateLimit = asRecord(root.rate_limit);
  const windows = [
    usageWindow(rateLimit?.primary_window, "Current session"),
    usageWindow(rateLimit?.secondary_window, "Weekly limit"),
  ].filter((window): window is RawUsageWindow => window !== null);
  if (windows.length === 0) return null;
  const planType = typeof root.plan_type === "string" ? root.plan_type : null;
  const email =
    typeof root.email === "string" && root.email.length > 0 ? root.email : null;
  const resetCredits = asRecord(root.rate_limit_reset_credits);
  const available = resetCredits?.available_count;
  return {
    usage: {
      status: "ok",
      accountEmail: email,
      planLabel: planLabel(planType),
      windows,
    },
    resetCreditsAvailableCount:
      typeof available === "number" && Number.isFinite(available)
        ? Math.max(0, Math.trunc(available))
        : null,
  };
}

/** The freshest unexpired openai-codex OAuth login Pi stores under this home. */
export async function readPiCodexCredential(
  homeDir: string = homedir(),
  nowMs: number = Date.now(),
): Promise<PiCodexCredential | null> {
  let best: PiCodexCredential | null = null;
  for (const relative of PI_AUTH_PATHS) {
    const raw = await readFile(path.join(homeDir, relative), "utf8").catch(() => null);
    if (raw === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const entry = asRecord(asRecord(parsed)?.["openai-codex"]);
    if (entry === null || entry.type !== "oauth") continue;
    const accessToken = typeof entry.access === "string" ? entry.access : "";
    const accountId = typeof entry.accountId === "string" ? entry.accountId : "";
    const expires = entry.expires;
    if (accessToken === "" || accountId === "") continue;
    if (typeof expires === "number" && Number.isFinite(expires) && expires <= nowMs) {
      continue;
    }
    const candidate: PiCodexCredential = {
      accessToken,
      accountId,
      expiresAtMs: typeof expires === "number" && Number.isFinite(expires) ? expires : 0,
    };
    if (best === null || candidate.expiresAtMs > best.expiresAtMs) best = candidate;
  }
  return best;
}

export async function fetchPiCodexUsage(
  credential: PiCodexCredential,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<PiCodexUsageReading | null> {
  try {
    const response = await fetchImpl(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        "chatgpt-account-id": credential.accountId,
        originator: "bb",
        "User-Agent": "bb-usage-tracker",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return normalizePiCodexUsage(await response.json());
  } catch {
    return null;
  }
}

export async function loadPiCodexUsage(
  options: LoadPiCodexUsageOptions = {},
): Promise<PiCodexUsageReading | null> {
  const credential = await readPiCodexCredential(
    options.homeDir ?? homedir(),
    options.nowMs ?? Date.now(),
  );
  if (credential === null) return null;
  return fetchPiCodexUsage(credential, options.fetchImpl);
}

let cached: {
  key: string;
  at: number;
  reading: PiCodexUsageReading | null;
} | null = null;

async function cachedPiCodexUsage(): Promise<PiCodexUsageReading | null> {
  const credential = await readPiCodexCredential();
  if (credential === null) return null;
  const key = `${credential.accountId}:${credential.expiresAtMs}`;
  if (cached !== null && cached.key === key && Date.now() - cached.at < CACHE_MS) {
    return cached.reading;
  }
  const reading = await fetchPiCodexUsage(credential);
  cached = { key, at: Date.now(), reading };
  return reading;
}

export async function readPiCodexProviderUsage(): Promise<RawHealthyProviderUsage | null> {
  return (await cachedPiCodexUsage())?.usage ?? null;
}

export async function readPiCodexResetCredits(): Promise<{
  accountEmail: string | null;
  availableCount: number;
} | null> {
  const reading = await cachedPiCodexUsage();
  if (reading === null || reading.resetCreditsAvailableCount === null) return null;
  return {
    accountEmail: reading.usage.accountEmail,
    availableCount: reading.resetCreditsAvailableCount,
  };
}
