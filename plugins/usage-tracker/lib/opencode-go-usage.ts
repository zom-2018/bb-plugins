import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { parseRetryAfterMs } from "./claude-reset-credits.ts";
import { cachedReader } from "./reset-reader.ts";
import {
  normalizeUsage,
  type RawHealthyProviderUsage,
  type RawUsageWindow,
  type UsageSnapshot,
} from "./usage.ts";

const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const FETCH_TIMEOUT_MS = 10_000;
const GO_CACHE_MS = 60_000;
const GO_RETRY_MS = 2 * 60_000;

/** OpenCode keeps provider credentials here (XDG data dir). */
export function resolveOpenCodeAuthPath(
  env: Record<string, string | undefined> = process.env,
  home: string = os.homedir(),
): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  const dataDir = xdg ? xdg : path.join(home, ".local", "share");
  return path.join(dataDir, "opencode", "auth.json");
}

function apiKeyOf(entry: unknown): string | null {
  if (typeof entry !== "object" || entry === null) return null;
  const { type, key } = entry as { type?: unknown; key?: unknown };
  return type === "api" && typeof key === "string" && key.trim() !== ""
    ? key.trim()
    : null;
}

/**
 * The Go API key from OpenCode's auth file: the `opencode-go` entry, else the `opencode` one.
 * Null when the file or a usable key is missing. The key is never logged or put in an error.
 */
export async function readOpenCodeGoKey(authPath: string): Promise<string | null> {
  const raw = await readFile(authPath, "utf8").catch(() => null);
  if (raw === null) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return null;
  const entries = doc as Record<string, unknown>;
  return apiKeyOf(entries["opencode-go"]) ?? apiKeyOf(entries.opencode);
}

export class OpenCodeGoRateLimitError extends Error {
  readonly status = 429;
  readonly retryAfterMs: number | null;

  constructor(retryAfterMs: number | null) {
    super(
      retryAfterMs === null
        ? "OpenCode Go usage rate-limited (HTTP 429)"
        : `OpenCode Go usage rate-limited (HTTP 429, retry after ${retryAfterMs}ms)`,
    );
    this.name = "OpenCodeGoRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

// Each window is parsed on its own so one malformed meter does not hide the others.
const meterSchema = z
  .object({
    percent: z.number().finite(),
    resetsAt: z.string().nullish(),
  })
  .passthrough();

const METERS = [
  { field: "rolling", label: "5-hour limit", kind: "five-hour" },
  { field: "weekly", label: "Weekly limit", kind: "weekly" },
  { field: "monthly", label: "Monthly limit", kind: "custom" },
] as const satisfies ReadonlyArray<{
  field: string;
  label: string;
  kind: NonNullable<RawUsageWindow["kind"]>;
}>;

function validIso(value: string | null | undefined): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function goWindows(body: unknown): RawUsageWindow[] {
  const usage =
    typeof body === "object" && body !== null
      ? (body as { usage?: unknown }).usage
      : undefined;
  if (typeof usage !== "object" || usage === null) return [];
  const meters = usage as Record<string, unknown>;
  const windows: RawUsageWindow[] = [];
  for (const { field, label, kind } of METERS) {
    const meter = meterSchema.safeParse(meters[field]);
    if (!meter.success) continue;
    const { percent, resetsAt } = meter.data;
    windows.push({
      label,
      kind,
      usedPercent: percent,
      // Until the 5-hour window starts the API returns "now + 5h", which moves on every call.
      resetsAt: field === "rolling" && percent === 0 ? null : validIso(resetsAt),
    });
  }
  return windows;
}

/**
 * One reading of the OpenCode Go meters. Null when the key is not accepted (401/403) or the body
 * has no usable meter; throws on 429 and transient failures. The key stays out of every message.
 */
export async function fetchOpenCodeGoUsage(
  key: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<RawHealthyProviderUsage | null> {
  let response: Response;
  try {
    response = await fetchImpl(OPENCODE_GO_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        "User-Agent": "bb-usage-tracker",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "error",
    });
  } catch {
    throw new Error("OpenCode Go usage request failed");
  }
  if (response.status === 401 || response.status === 403) return null;
  if (response.status === 429) {
    throw new OpenCodeGoRateLimitError(
      parseRetryAfterMs(response.headers.get("retry-after"), now),
    );
  }
  if (!response.ok) {
    throw new Error(`OpenCode Go usage failed (HTTP ${response.status})`);
  }
  const body: unknown = await response.json().catch(() => null);
  const windows = goWindows(body);
  return windows.length === 0
    ? null
    : { status: "ok", accountEmail: null, planLabel: "Go", windows };
}

export interface OpenCodeGoReaderOptions {
  fetch?: typeof fetch;
  authPath?: string;
  now?: () => number;
}

/**
 * Cached Go reader for the machine this plugin runs on. A 429 or network error keeps the last good
 * value (retried after 2 min or Retry-After); a null reading (no key, 401/403) drops it instead.
 */
export function createOpenCodeGoReader(
  options: OpenCodeGoReaderOptions = {},
): () => Promise<RawHealthyProviderUsage | null> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let unavailable = false;
  const cached = cachedReader(
    async () => {
      const key = await readOpenCodeGoKey(options.authPath ?? resolveOpenCodeAuthPath());
      const reading = key === null ? null : await fetchOpenCodeGoUsage(key, fetchImpl, now());
      unavailable = reading === null;
      return reading;
    },
    GO_CACHE_MS,
    now,
    GO_RETRY_MS,
  );
  return async () => {
    const value = await cached();
    return unavailable ? null : value;
  };
}

/** Swaps the openCode provider for the Go reading; every other provider is left as is. */
export function applyOpenCodeGoUsage(
  snapshot: UsageSnapshot,
  go: RawHealthyProviderUsage | null,
): UsageSnapshot {
  if (go === null) return snapshot;
  const replacement = normalizeUsage({ openCode: go }, snapshot.host).providers.find(
    (provider) => provider.id === "openCode",
  );
  if (replacement === undefined) return snapshot;
  return {
    ...snapshot,
    providers: snapshot.providers.map((provider) =>
      provider.id === "openCode"
        ? {
            ...replacement,
            ...(provider.inUse === undefined ? {} : { inUse: provider.inUse }),
          }
        : provider,
    ),
  };
}
