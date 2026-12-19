import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  readClaudeResetCreditsInfo,
  type ClaudeResetCreditsInfo,
} from "./claude-reset-credits.ts";
import type { CodexResetConsumptionOutcome } from "./codex-reset-credits.ts";
import { hostContract } from "./host-contract.ts";
import { withTimeout } from "./pooled-usage.ts";
import { cachedReader, type CachedReaderPersistence } from "./reset-reader.ts";
import {
  classifyUsageWindowKind,
  earliestFutureIsoTimestamp,
  parseFutureIsoTimestamp,
  withReadOnlyResetCredits,
  type ResetReading,
  type UsageSnapshot,
} from "./usage.ts";

const HOST_CALL_TIMEOUT_MS = 15_000;
const CODEX_RESET_CACHE_MS = 60_000;
// Claude rate-limits its usage endpoint for minutes at a time, so a miss is retried slowly.
const CLAUDE_RESET_CACHE_MS = 10 * 60_000;
const CLAUDE_RESET_RETRY_MS = 2 * 60_000;

const persistedClaudeResetSchema = z.object({
  availableCount: z.number().int().min(0),
  nextExpiresAt: z.string().nullable(),
  credits: z.array(
    z.object({
      expiresAt: z.string().nullable(),
      kind: z.enum(["weekly", "grant", "credit"]).optional(),
    }),
  ),
  hasWeeklyReset: z.boolean(),
});

function claudeResetCachePath(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
  const key = createHash("sha256").update(configDir).digest("hex").slice(0, 12);
  return path.join(os.homedir(), ".cache", "bb-usage-tracker", `claude-resets-${key}.json`);
}

function claudeResetCachePersistence(): CachedReaderPersistence<ClaudeResetCreditsInfo> {
  return {
    async load() {
      const raw = await readFile(claudeResetCachePath(), "utf8").catch(() => null);
      if (raw === null) return null;
      try {
        const parsed = persistedClaudeResetSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    async save(value) {
      const cachePath = claudeResetCachePath();
      await mkdir(path.dirname(cachePath), { recursive: true });
      await writeFile(cachePath, JSON.stringify(value), "utf8");
    },
  };
}

export function applyClaudeWeeklyExpiryFallback(
  info: ClaudeResetCreditsInfo,
  weeklyResetsAt: string | null,
  nowMs: number = Date.now(),
): ClaudeResetCreditsInfo {
  if (!info.hasWeeklyReset || weeklyResetsAt === null) return info;
  const fallbackIso = parseFutureIsoTimestamp(weeklyResetsAt, nowMs);
  if (fallbackIso === null) return info;
  const credits = info.credits.map((credit) =>
    credit.kind === "weekly" && credit.expiresAt === null
      ? { ...credit, expiresAt: fallbackIso }
      : credit,
  );
  return {
    ...info,
    credits,
    nextExpiresAt: earliestFutureIsoTimestamp(credits),
  };
}

/** Reset counts + expiry dates for Codex on every machine and Claude on this one. */
export function createResetSources(bb: Pick<BbPluginApi, "hosts" | "sdk">) {
  const hostClient = bb.hosts.experimental_client({ contract: hostContract });
  const codexReaders = new Map<string, () => Promise<ResetReading | null>>();

  const connectedHosts = async (): Promise<Array<{ id: string; name: string }>> =>
    (await bb.sdk.hosts.list().catch(() => [])).filter((host) => host.status === "connected");

  const readCodexOn = (hostId: string): Promise<ResetReading | null> => {
    let reader = codexReaders.get(hostId);
    if (reader === undefined) {
      reader = cachedReader(async () => {
        const result = await hostClient.call("readCodexResets", null, {
          hostId,
          signal: AbortSignal.timeout(HOST_CALL_TIMEOUT_MS),
        });
        // A count without an account email cannot be matched to a row.
        return result.availableCount === null || result.accountEmail === null
          ? null
          : {
              email: result.accountEmail,
              availableCount: result.availableCount,
              nextExpiresAt: result.nextExpiresAt ?? null,
              ...(result.credits !== undefined ? { credits: result.credits } : {}),
              canConsume: result.canConsume ?? true,
              hostId,
            };
      }, CODEX_RESET_CACHE_MS);
      codexReaders.set(hostId, reader);
    }
    return reader();
  };

  // The login stored on the server machine; other Claude logins are not readable from here.
  const readClaude = cachedReader(
    async () => {
      const info = await readClaudeResetCreditsInfo();
      return info === null ? null : info;
    },
    CLAUDE_RESET_CACHE_MS,
    Date.now,
    CLAUDE_RESET_RETRY_MS,
    claudeResetCachePersistence(),
  );

  return {
    /** Adds reset counts/expiries to rows that have none yet. */
    async apply(snapshot: UsageSnapshot): Promise<UsageSnapshot> {
      const [codex, claudeInfo] = await Promise.all([
        connectedHosts().then((hosts) =>
          Promise.all(
            hosts.map((host) =>
              withTimeout(readCodexOn(host.id), HOST_CALL_TIMEOUT_MS).catch(() => null),
            ),
          ),
        ),
        readClaude().catch(() => null),
      ]);
      const claudeProvider = snapshot.providers.find((p) => p.id === "claudeCode");
      const claudeWeeklyResetsAt =
        claudeProvider?.windows.find((w) => classifyUsageWindowKind(w) === "weekly")?.resetsAt ??
        null;
      const resolvedClaude =
        claudeInfo === null
          ? null
          : applyClaudeWeeklyExpiryFallback(claudeInfo, claudeWeeklyResetsAt);
      const claudeReading: ResetReading[] =
        resolvedClaude === null
          ? []
          : [
              {
                email: null,
                availableCount: resolvedClaude.availableCount,
                nextExpiresAt: resolvedClaude.nextExpiresAt,
                credits: resolvedClaude.credits,
                canConsume: false,
              },
            ];
      return withReadOnlyResetCredits(
        withReadOnlyResetCredits(
          snapshot,
          "codex",
          codex.filter((reading): reading is ResetReading => reading !== null),
        ),
        "claudeCode",
        claudeReading,
      );
    },
    async consumeCodexOn(
      hostId: string,
      idempotencyKey: string,
    ): Promise<CodexResetConsumptionOutcome> {
      const result = await hostClient.call(
        "consumeCodexReset",
        { idempotencyKey },
        { hostId, signal: AbortSignal.timeout(HOST_CALL_TIMEOUT_MS) },
      );
      codexReaders.delete(hostId);
      return result.outcome;
    },
    invalidateCodexHost(hostId: string): void {
      codexReaders.delete(hostId);
    },
  };
}
