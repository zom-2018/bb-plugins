import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  consumeCodexRateLimitResetCredit,
  readCodexAccountEmail,
  readCodexResetCreditsInfo,
} from "./lib/codex-reset-credits.ts";
import { hostContract } from "./lib/host-contract.ts";
import {
  readPiCodexProviderUsage,
  readPiCodexResetCredits,
} from "./lib/pi-codex-usage.ts";

// Runs on every machine, so each machine reports the Codex login that lives there.
export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async readCodexResets() {
      const [info, email] = await Promise.allSettled([
        readCodexResetCreditsInfo(),
        readCodexAccountEmail(),
      ]);
      const creditInfo = info.status === "fulfilled" ? info.value : null;
      if (creditInfo !== null) {
        return {
          availableCount: creditInfo.availableCount,
          accountEmail: email.status === "fulfilled" ? email.value : null,
          nextExpiresAt: creditInfo.nextExpiresAt,
          credits: creditInfo.credits,
          canConsume: true,
        };
      }
      const piCodex = await readPiCodexResetCredits().catch(() => null);
      if (piCodex !== null) {
        return {
          availableCount: piCodex.availableCount,
          accountEmail: piCodex.accountEmail,
          nextExpiresAt: null,
          credits: [],
          canConsume: false,
        };
      }
      return {
        availableCount: null,
        accountEmail: email.status === "fulfilled" ? email.value : null,
        nextExpiresAt: null,
        credits: [],
      };
    },
    async readCodexUsage() {
      return { usage: await readPiCodexProviderUsage().catch(() => null) };
    },
    async consumeCodexReset({ idempotencyKey }) {
      const outcome = await consumeCodexRateLimitResetCredit(idempotencyKey);
      return { outcome };
    },
  },
});
