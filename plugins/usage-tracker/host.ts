import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  consumeCodexRateLimitResetCredit,
  readCodexAccountEmail,
  readCodexResetCreditsInfo,
} from "./lib/codex-reset-credits.ts";
import { hostContract } from "./lib/host-contract.ts";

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
      return {
        availableCount: creditInfo?.availableCount ?? null,
        accountEmail: email.status === "fulfilled" ? email.value : null,
        nextExpiresAt: creditInfo?.nextExpiresAt ?? null,
        credits: creditInfo?.credits ?? [],
      };
    },
    async consumeCodexReset({ idempotencyKey }) {
      const outcome = await consumeCodexRateLimitResetCredit(idempotencyKey);
      return { outcome };
    },
  },
});
