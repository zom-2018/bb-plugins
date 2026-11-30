import assert from "node:assert/strict";
import test from "node:test";
import { createResetActionGate } from "../lib/reset-action-gate.ts";
import { applyClaudeWeeklyExpiryFallback } from "../lib/reset-sources.ts";

test("targeted ResetActionGate supports local null target and host-targeted Codex resets", async () => {
  const consumed: Array<{ key: string; hostId: string | null }> = [];
  const gate = createResetActionGate(async (idempotencyKey, target) => {
    consumed.push({ key: idempotencyKey, hostId: target.hostId ?? null });
    return "reset";
  });

  gate.setAvailableCount(2);
  gate.setTargetCount("codex:host:host_mac", 3);
  gate.setTargetCount("codex:host:host_zero", 0);

  const localPrep = gate.prepare(null);
  assert.equal(localPrep.outcome, "ready");
  assert.equal(localPrep.availableCount, 2);

  const macPrep = gate.prepare({
    providerId: "codex",
    hostId: "host_mac",
    accountEmail: "work@corp.io",
  });
  assert.equal(macPrep.outcome, "ready");
  assert.equal(macPrep.availableCount, 3);

  const zeroPrep = gate.prepare({
    providerId: "codex",
    hostId: "host_zero",
  });
  assert.equal(zeroPrep.outcome, "no-credit");

  const missingPrep = gate.prepare({
    providerId: "codex",
    hostId: "host_unknown",
  });
  assert.equal(missingPrep.outcome, "unavailable");

  if (macPrep.outcome === "ready") {
    const outcome = await gate.consume(macPrep.confirmationToken);
    assert.equal(outcome, "reset");
  }
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0]!.hostId, "host_mac");
});

test("applyClaudeWeeklyExpiryFallback uses weekly window resetsAt when juniper_tide lacks explicit expiry", () => {
  const result = applyClaudeWeeklyExpiryFallback(
    {
      availableCount: 1,
      nextExpiresAt: null,
      credits: [{ expiresAt: null, kind: "weekly" }],
      hasWeeklyReset: true,
    },
    "2026-11-26T03:00:00.000Z",
    Date.parse("2026-11-20T00:00:00.000Z"),
  );
  assert.equal(result.nextExpiresAt, "2026-11-26T03:00:00.000Z");
  assert.equal(result.credits[0]?.expiresAt, "2026-11-26T03:00:00.000Z");
});
