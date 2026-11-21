import { randomBytes, randomUUID } from "node:crypto";

const RESET_CONFIRMATION_TTL_MS = 2 * 60_000;
const MAX_PENDING_ATTEMPTS = 128;

export type ResetConsumptionOutcome =
  | "reset"
  | "nothingToReset"
  | "noCredit"
  | "alreadyRedeemed";

export type ResetPrepareResult =
  | {
      outcome: "ready";
      confirmationToken: string;
      expiresAtMs: number;
      availableCount: number;
    }
  | {
      outcome: "unavailable" | "no-credit";
      message: string;
    };

export interface ResetTarget {
  providerId: "codex";
  hostId?: string | null;
  accountEmail?: string | null;
}

export interface ResetActionGate {
  setAvailableCount(availableCount: number | null): void;
  setTargetCount(targetKey: string, availableCount: number | null): void;
  prepare(target?: ResetTarget | null): ResetPrepareResult;
  consume(confirmationToken: string): Promise<
    ResetConsumptionOutcome | "confirmation-invalid" | "confirmation-expired"
  >;
}

interface ResetAttempt {
  targetKey: string;
  target: ResetTarget;
  idempotencyKey: string;
  expiresAtMs: number;
  result?: ResetConsumptionOutcome;
  inFlight?: Promise<ResetConsumptionOutcome>;
}

export function resetTargetKey(target?: ResetTarget | null): string {
  if (target == null || target.hostId == null || target.hostId === "") {
    return "local";
  }
  return `codex:host:${target.hostId}`;
}

export function createResetActionGate(
  consumeReset: (
    idempotencyKey: string,
    target: ResetTarget,
  ) => Promise<ResetConsumptionOutcome>,
  now: () => number = Date.now,
): ResetActionGate {
  const counts = new Map<string, number | null>();
  const attempts = new Map<string, ResetAttempt>();

  const pruneAttempts = (timestamp: number): void => {
    for (const [token, attempt] of attempts) {
      if (attempt.inFlight === undefined && attempt.expiresAtMs <= timestamp) {
        attempts.delete(token);
      }
    }
  };

  const setTargetCount = (
    targetKey: string,
    nextAvailableCount: number | null,
  ): void => {
    counts.set(targetKey, nextAvailableCount);
    if (nextAvailableCount === null) {
      for (const [token, attempt] of attempts) {
        if (
          attempt.targetKey === targetKey &&
          attempt.inFlight === undefined &&
          attempt.result === undefined
        ) {
          attempts.delete(token);
        }
      }
    }
  };

  return {
    setAvailableCount(nextAvailableCount) {
      setTargetCount("local", nextAvailableCount);
    },

    setTargetCount,

    prepare(target) {
      const timestamp = Math.trunc(now());
      pruneAttempts(timestamp);
      const normalizedTarget: ResetTarget = target ?? {
        providerId: "codex",
        hostId: null,
        accountEmail: null,
      };
      const targetKey = resetTargetKey(target);
      const availableCount = counts.get(targetKey) ?? null;
      if (availableCount === null) {
        return {
          outcome: "unavailable",
          message: "Usage reset availability is unavailable.",
        };
      }
      if (availableCount === 0) {
        return {
          outcome: "no-credit",
          message: "No usage resets are available.",
        };
      }

      if (attempts.size >= MAX_PENDING_ATTEMPTS) {
        return {
          outcome: "unavailable",
          message: "A usage reset confirmation is already pending.",
        };
      }

      const expiresAtMs = timestamp + RESET_CONFIRMATION_TTL_MS;
      const confirmationToken = randomBytes(32).toString("base64url");
      attempts.set(confirmationToken, {
        targetKey,
        target: normalizedTarget,
        idempotencyKey: randomUUID(),
        expiresAtMs,
      });
      return {
        outcome: "ready",
        confirmationToken,
        expiresAtMs,
        availableCount,
      };
    },

    async consume(confirmationToken) {
      const timestamp = Math.trunc(now());
      const attempt = attempts.get(confirmationToken);
      if (attempt === undefined) return "confirmation-invalid";
      if (attempt.expiresAtMs <= timestamp && attempt.inFlight === undefined) {
        attempts.delete(confirmationToken);
        return "confirmation-expired";
      }
      if (attempt.result !== undefined) return attempt.result;
      if (attempt.inFlight !== undefined) return attempt.inFlight;

      counts.set(attempt.targetKey, null);
      const request = consumeReset(attempt.idempotencyKey, attempt.target);
      attempt.inFlight = request;
      try {
        const result = await request;
        attempt.result = result;
        return result;
      } finally {
        attempt.inFlight = undefined;
      }
    },
  };
}
