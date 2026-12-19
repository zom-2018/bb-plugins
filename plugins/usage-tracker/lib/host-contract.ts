import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const resetCreditItemSchema = z
  .object({
    expiresAt: z.string().nullable(),
    kind: z.enum(["weekly", "grant", "credit"]).optional(),
  })
  .strict();

const codexConsumptionOutcomeSchema = z.enum([
  "reset",
  "nothingToReset",
  "noCredit",
  "alreadyRedeemed",
]);
const codexUsageWindowSchema = z
  .object({
    label: z.string(),
    usedPercent: z.number().finite(),
    resetsAt: z.string().nullable(),
    kind: z.enum(["five-hour", "daily", "weekly", "custom"]).optional(),
  })
  .strict();
const codexUsageSchema = z
  .object({
    status: z.literal("ok"),
    accountEmail: z.string().nullable(),
    planLabel: z.string().nullable(),
    windows: z.array(codexUsageWindowSchema),
  })
  .strict();

/** Calls the plugin server makes on each machine's `bb.host` entry. */
export const hostContract = defineRpcContract({
  readCodexResets: {
    input: z.null(),
    output: z
      .object({
        availableCount: z.number().int().min(0).nullable(),
        accountEmail: z.string().nullable(),
        nextExpiresAt: z.string().nullable().optional(),
        credits: z.array(resetCreditItemSchema).optional(),
        canConsume: z.boolean().optional(),
      })
      .strict(),
  },
  readCodexUsage: {
    input: z.null(),
    output: z.object({ usage: codexUsageSchema.nullable() }).strict(),
  },
  consumeCodexReset: {
    input: z.object({ idempotencyKey: z.string().min(1) }).strict(),
    output: z.object({ outcome: codexConsumptionOutcomeSchema }).strict(),
  },
});
