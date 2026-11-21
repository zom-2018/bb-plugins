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
      })
      .strict(),
  },
  consumeCodexReset: {
    input: z.object({ idempotencyKey: z.string().min(1) }).strict(),
    output: z.object({ outcome: codexConsumptionOutcomeSchema }).strict(),
  },
});
