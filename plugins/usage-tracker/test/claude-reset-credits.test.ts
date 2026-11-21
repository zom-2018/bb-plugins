import assert from "node:assert/strict";
import test from "node:test";
import { claudeResetCount, claudeResetInfo } from "../lib/claude-reset-credits.ts";

test("counts the weekly session reset and granted resets", () => {
  assert.equal(
    claudeResetCount({
      juniper_tide: { available: true },
      cedar_ember: { grants: [{ resets_left: 2 }, { resets_left: 0 }] },
    }),
    3,
  );
  assert.equal(claudeResetCount({ juniper_tide: { available: false }, cedar_ember: { grants: [] } }), null);
  assert.equal(claudeResetCount({ juniper_tide: null, cedar_ember: null }), null);
  assert.equal(claudeResetCount("nope"), null);
});

test("extracts earliest future expiry from cedar_ember grants and juniper_tide", () => {
  const now = Date.parse("2026-11-21T12:00:00Z");
  const info = claudeResetInfo(
    {
      juniper_tide: { available: true, resets_at: "2026-11-26T03:00:00Z" },
      cedar_ember: {
        grants: [
          { resets_left: 1, expires_at: "2026-11-24T00:00:00Z" },
          { resets_left: 0, expires_at: "2026-11-22T00:00:00Z" },
        ],
      },
    },
    now,
  );
  assert.equal(info?.availableCount, 2);
  assert.equal(info?.nextExpiresAt, "2026-11-24T00:00:00.000Z");
  assert.equal(info?.hasWeeklyReset, true);
});
