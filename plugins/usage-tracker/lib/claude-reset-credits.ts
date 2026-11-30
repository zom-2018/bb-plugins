import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { parseClaudeCredentials } from "./claude-keychain-usage.ts";
import {
  earliestFutureIsoTimestamp,
  parseFutureIsoTimestamp,
  type UsageResetCreditItem,
} from "./usage.ts";

// at_wall adds the weekly session-limit reset, cedar_ember the granted resets (Claude Code's /limit-reset).
const CLAUDE_RESETS_URL =
  "https://api.anthropic.com/api/oauth/usage?at_wall=1&cedar_ember=1&skip_spend=1";
const FETCH_TIMEOUT_MS = 10_000;
// The server returns grants only to the Claude Code CLI surface (any other client gets "ineligible: surface").
// shortcut: version is pinned; bump it if the server starts refusing old CLI versions ("ineligible: cli_version").
const CLAUDE_CLI_USER_AGENT = "claude-cli/2.1.304 (external, cli)";

const resetsResponseSchema = z
  .object({
    juniper_tide: z
      .object({
        available: z.boolean().nullish(),
        resets_at: z.unknown().optional(),
        weekly_resets_at: z.unknown().optional(),
        weeklyResetsAt: z.unknown().optional(),
        expires_at: z.unknown().optional(),
        expiresAt: z.unknown().optional(),
      })
      .passthrough()
      .nullish(),
    cedar_ember: z
      .object({
        grants: z
          .array(
            z
              .object({
                resets_left: z.number().int().min(0).catch(0),
                expires_at: z.unknown().optional(),
                expiresAt: z.unknown().optional(),
                ends_at: z.unknown().optional(),
                endsAt: z.unknown().optional(),
              })
              .passthrough(),
          )
          .nullish()
          .catch([]),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

export interface ClaudeResetCreditsInfo {
  availableCount: number;
  nextExpiresAt: string | null;
  credits: UsageResetCreditItem[];
  hasWeeklyReset: boolean;
}

export class ClaudeResetRateLimitError extends Error {
  readonly status = 429;
  readonly retryAfterMs: number | null;

  constructor(retryAfterMs: number | null) {
    super(
      retryAfterMs === null
        ? "Claude reset credits rate-limited (HTTP 429)"
        : `Claude reset credits rate-limited (HTTP 429, retry after ${retryAfterMs}ms)`,
    );
    this.name = "ClaudeResetRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export function parseRetryAfterMs(
  header: string | null,
  nowMs: number = Date.now(),
): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === "") return null;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0
      ? Math.round(seconds * 1000)
      : null;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return null;
  return targetMs - nowMs;
}

/** Resets left on the account plus earliest future expiration date. Null when none. */
export function claudeResetInfo(
  body: unknown,
  nowMs: number = Date.now(),
): ClaudeResetCreditsInfo | null {
  const parsed = resetsResponseSchema.safeParse(body);
  if (!parsed.success) return null;
  const grants = parsed.data.cedar_ember?.grants ?? [];
  const hasWeeklyReset = parsed.data.juniper_tide?.available === true;
  const count =
    (hasWeeklyReset ? 1 : 0) +
    grants.reduce((sum, grant) => sum + grant.resets_left, 0);
  if (count <= 0) return null;

  const credits: UsageResetCreditItem[] = [];
  if (hasWeeklyReset) {
    const rawWeekly =
      parsed.data.juniper_tide?.expires_at ??
      parsed.data.juniper_tide?.expiresAt ??
      parsed.data.juniper_tide?.weekly_resets_at ??
      parsed.data.juniper_tide?.weeklyResetsAt ??
      parsed.data.juniper_tide?.resets_at;
    credits.push({
      expiresAt: parseFutureIsoTimestamp(rawWeekly, nowMs),
      kind: "weekly",
    });
  }
  for (const grant of grants) {
    if (grant.resets_left <= 0) continue;
    const rawGrant =
      grant.expires_at ?? grant.expiresAt ?? grant.ends_at ?? grant.endsAt;
    const expiresAt = parseFutureIsoTimestamp(rawGrant, nowMs);
    for (let i = 0; i < grant.resets_left; i++) {
      credits.push({ expiresAt, kind: "grant" });
    }
  }
  return {
    availableCount: count,
    nextExpiresAt: earliestFutureIsoTimestamp(credits),
    credits,
    hasWeeklyReset,
  };
}

/** Resets left on the account: the weekly session reset plus every granted reset. Null when none. */
export function claudeResetCount(body: unknown): number | null {
  return claudeResetInfo(body)?.availableCount ?? null;
}

/**
 * Reads resets + expiration dates for the Claude login stored on this machine. The token is never
 * refreshed here, so an expired one reads as unavailable until Claude Code renews it.
 */
export async function readClaudeResetCreditsInfo(
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<ClaudeResetCreditsInfo | null> {
  const dir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
  const raw = await readFile(path.join(dir, ".credentials.json"), "utf8").catch(() => null);
  const credentials = raw === null ? null : parseClaudeCredentials(raw);
  if (credentials === null || (credentials.expiresAt != null && now >= credentials.expiresAt)) {
    return null;
  }
  const response = await fetchImpl(CLAUDE_RESETS_URL, {
    headers: {
      Authorization: `Bearer ${credentials.accessToken}`,
      Accept: "application/json",
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": CLAUDE_CLI_USER_AGENT,
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: "error",
  });
  if (response.status === 429) {
    throw new ClaudeResetRateLimitError(
      parseRetryAfterMs(response.headers.get("retry-after"), now),
    );
  }
  return response.ok ? claudeResetInfo(await response.json(), now) : null;
}

export async function readClaudeResetCredits(
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<number | null> {
  try {
    return (await readClaudeResetCreditsInfo(fetchImpl, now))?.availableCount ?? null;
  } catch (err) {
    if (err instanceof ClaudeResetRateLimitError) return null;
    throw err;
  }
}
