import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import {
  applyOpenCodeGoUsage,
  createOpenCodeGoReader,
  fetchOpenCodeGoUsage,
  OpenCodeGoRateLimitError,
  readOpenCodeGoKey,
  resolveOpenCodeAuthPath,
} from "../lib/opencode-go-usage.ts";
import { sidebarUsageDetailRows } from "../lib/sidebar-usage.ts";
import {
  classifyUsageWindowKind,
  normalizeUsage,
  type ProviderUsage,
  type RawUsageResponse,
} from "../lib/usage.ts";

describe("baseline", () => {
  test("normalizeUsage keeps bb error for openCode when bb reports nothing", () => {
    const response: RawUsageResponse = {
      codex: { status: "expired" },
      "claude-code": { status: "expired" },
      "acp-cursor": { status: "unauthenticated" },
      "acp-grok": { status: "not_installed" },
    };

    const snapshot = normalizeUsage(response, { id: null, name: null });
    const openCode = snapshot.providers.find(
      (provider) => provider.id === "openCode",
    );

    assert.equal(openCode?.id, "openCode");
    assert.equal(openCode?.status, "error");
    assert.equal(openCode?.message, "OpenCode usage was not reported by bb.");
    assert.deepEqual(openCode?.windows, []);
  });

  test("sidebarUsageDetailRows shows custom Monthly limit row after five-hour and weekly", () => {
    const provider: ProviderUsage = {
      id: "openCode",
      name: "OpenCode",
      status: "ok",
      accountEmail: null,
      planLabel: "Go",
      message: null,
      windows: [
        {
          label: "5-hour limit",
          usedPercent: 40,
          barPercent: 40,
          resetsAt: null,
          cost: null,
          kind: "five-hour",
        },
        {
          label: "Weekly limit",
          usedPercent: 10,
          barPercent: 10,
          resetsAt: null,
          cost: null,
          kind: "weekly",
        },
        {
          label: "Monthly limit",
          usedPercent: 5,
          barPercent: 5,
          resetsAt: "2026-12-01T00:00:00.000Z",
          cost: null,
          kind: "custom",
        },
      ],
    };

    const rows = sidebarUsageDetailRows(provider);

    assert.deepEqual(
      rows.map((row) => [row.label, row.window?.usedPercent ?? null]),
      [
        ["5-hour limit", 40],
        ["Weekly limit", 10],
        ["Monthly limit", 5],
      ],
    );
    assert.equal(rows[2]?.window?.resetsAt, "2026-12-01T00:00:00.000Z");
    assert.equal(
      classifyUsageWindowKind({ label: "Monthly limit", kind: "custom" }),
      "other",
    );
  });
});

describe("auth key", () => {
  let dir: string;
  let counter = 0;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-auth-"));
  });

  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function authFile(content: string): Promise<string> {
    const file = path.join(dir, `auth-${counter++}.json`);
    await fs.writeFile(file, content);
    return file;
  }

  test("resolveOpenCodeAuthPath uses XDG_DATA_HOME when set", () => {
    assert.equal(
      resolveOpenCodeAuthPath({ XDG_DATA_HOME: "/x" }, "/home/u"),
      "/x/opencode/auth.json",
    );
  });

  test("resolveOpenCodeAuthPath falls back to ~/.local/share", () => {
    assert.equal(
      resolveOpenCodeAuthPath({}, "/home/u"),
      "/home/u/.local/share/opencode/auth.json",
    );
  });

  test("resolveOpenCodeAuthPath treats empty XDG_DATA_HOME as unset", () => {
    assert.equal(
      resolveOpenCodeAuthPath({ XDG_DATA_HOME: "" }, "/home/u"),
      "/home/u/.local/share/opencode/auth.json",
    );
  });

  test("readOpenCodeGoKey prefers the opencode-go entry", async () => {
    const file = await authFile(JSON.stringify({
      opencode: { type: "api", key: "test-key-stub-zen" },
      "opencode-go": { type: "api", key: "test-key-stub-go" },
    }));
    assert.equal(await readOpenCodeGoKey(file), "test-key-stub-go");
  });

  test("readOpenCodeGoKey falls back to the opencode entry", async () => {
    const file = await authFile(JSON.stringify({
      opencode: { type: "api", key: "test-key-stub" },
    }));
    assert.equal(await readOpenCodeGoKey(file), "test-key-stub");
  });

  test("readOpenCodeGoKey ignores extra fields and other providers", async () => {
    const file = await authFile(JSON.stringify({
      anthropic: { type: "oauth", refresh: "r", access: "a", expires: 1 },
      "opencode-go": { type: "api", key: "test-key-stub", extra: true },
    }));
    assert.equal(await readOpenCodeGoKey(file), "test-key-stub");
  });

  test("readOpenCodeGoKey returns null for an entry without type api", async () => {
    const file = await authFile(JSON.stringify({
      "opencode-go": { type: "oauth", key: "test-key-stub" },
    }));
    assert.equal(await readOpenCodeGoKey(file), null);
  });

  test("readOpenCodeGoKey returns null for an entry without key", async () => {
    const file = await authFile(JSON.stringify({
      "opencode-go": { type: "api" },
    }));
    assert.equal(await readOpenCodeGoKey(file), null);
  });

  test("readOpenCodeGoKey returns null for an empty key", async () => {
    const file = await authFile(JSON.stringify({
      "opencode-go": { type: "api", key: "" },
    }));
    assert.equal(await readOpenCodeGoKey(file), null);
  });

  test("readOpenCodeGoKey returns null when neither entry exists", async () => {
    const file = await authFile(JSON.stringify({
      anthropic: { type: "api", key: "test-key-stub" },
    }));
    assert.equal(await readOpenCodeGoKey(file), null);
  });

  test("readOpenCodeGoKey returns null for a missing file", async () => {
    assert.equal(await readOpenCodeGoKey(path.join(dir, "missing.json")), null);
  });

  test("readOpenCodeGoKey returns null for malformed JSON", async () => {
    const file = await authFile("{ not json");
    assert.equal(await readOpenCodeGoKey(file), null);
  });

  test("readOpenCodeGoKey returns null for a non-object document", async () => {
    const file = await authFile("[1, 2]");
    assert.equal(await readOpenCodeGoKey(file), null);
  });
});

const STUB_KEY = "test-key-stub";
const GO_URL = "https://opencode.ai/inference/go/v1/usage";

const GO_BODY = {
  usage: {
    rolling: { status: "ok", percent: 30, resetsAt: "2026-11-23T15:00:00.000Z" },
    weekly: { status: "ok", percent: 12, resetsAt: "2026-11-30T00:00:00.000Z" },
    monthly: { status: "ok", percent: 50, resetsAt: "2026-12-08T17:04:24.000Z" },
  },
};

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(
  respond: () => Response | Promise<Response>,
): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return respond();
  };
  return { fetch: impl as typeof fetch, calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

describe("fetchOpenCodeGoUsage", () => {
  test("requests the Go usage endpoint with the key only in Authorization", async () => {
    const { fetch, calls } = fakeFetch(() => json(GO_BODY));

    await fetchOpenCodeGoUsage(STUB_KEY, fetch);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, GO_URL);
    const init = calls[0]?.init;
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal instanceof AbortSignal);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${STUB_KEY}`);
    assert.equal(headers.get("user-agent"), "bb-usage-tracker");
    assert.equal(calls[0]?.url.includes(STUB_KEY), false);
  });

  test("maps rolling, weekly and monthly to three labelled windows", async () => {
    const { fetch } = fakeFetch(() => json(GO_BODY));

    const usage = await fetchOpenCodeGoUsage(STUB_KEY, fetch);

    assert.deepEqual(usage, {
      status: "ok",
      accountEmail: null,
      planLabel: "Go",
      windows: [
        {
          label: "5-hour limit",
          kind: "five-hour",
          usedPercent: 30,
          resetsAt: "2026-11-23T15:00:00.000Z",
        },
        {
          label: "Weekly limit",
          kind: "weekly",
          usedPercent: 12,
          resetsAt: "2026-11-30T00:00:00.000Z",
        },
        {
          label: "Monthly limit",
          kind: "custom",
          usedPercent: 50,
          resetsAt: "2026-12-08T17:04:24.000Z",
        },
      ],
    });
  });

  test("drops the floating five-hour reset while nothing is used", async () => {
    const body = {
      usage: {
        ...GO_BODY.usage,
        rolling: { status: "ok", percent: 0, resetsAt: "2026-11-23T20:00:00.000Z" },
        weekly: { status: "ok", percent: 0, resetsAt: "2026-11-30T00:00:00.000Z" },
      },
    };
    const { fetch } = fakeFetch(() => json(body));

    const usage = await fetchOpenCodeGoUsage(STUB_KEY, fetch);

    assert.deepEqual(
      usage?.windows.map((w) => [w.label, w.usedPercent, w.resetsAt]),
      [
        ["5-hour limit", 0, null],
        ["Weekly limit", 0, "2026-11-30T00:00:00.000Z"],
        ["Monthly limit", 50, "2026-12-08T17:04:24.000Z"],
      ],
    );
  });

  test("reports a rate-limited window as an ordinary window at its percent", async () => {
    const body = {
      usage: {
        weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-11-30T00:00:00.000Z" },
      },
    };
    const { fetch } = fakeFetch(() => json(body));

    const usage = await fetchOpenCodeGoUsage(STUB_KEY, fetch);

    assert.deepEqual(
      usage?.windows.map((w) => [w.label, w.usedPercent, w.resetsAt]),
      [["Weekly limit", 100, "2026-11-30T00:00:00.000Z"]],
    );
  });

  test("skips a malformed window but keeps the others", async () => {
    const body = {
      usage: {
        rolling: { status: "ok", percent: "lots" },
        weekly: { status: "ok", percent: 12, resetsAt: "2026-11-30T00:00:00.000Z" },
      },
    };
    const { fetch } = fakeFetch(() => json(body));

    const usage = await fetchOpenCodeGoUsage(STUB_KEY, fetch);

    assert.deepEqual(usage?.windows.map((w) => w.label), ["Weekly limit"]);
  });

  test("returns null when the body has no usable window", async () => {
    for (const body of [{}, { usage: {} }, { usage: { rolling: null } }, "x", null]) {
      const { fetch } = fakeFetch(() => json(body));
      assert.equal(await fetchOpenCodeGoUsage(STUB_KEY, fetch), null);
    }
  });

  test("returns null for 401 and 403 (no key or no subscription)", async () => {
    for (const status of [401, 403]) {
      const { fetch } = fakeFetch(() => json({ type: "error" }, status));
      assert.equal(await fetchOpenCodeGoUsage(STUB_KEY, fetch), null);
    }
  });

  test("throws a rate-limit error carrying Retry-After for 429", async () => {
    const { fetch } = fakeFetch(() => json({}, 429, { "retry-after": "30" }));

    await assert.rejects(fetchOpenCodeGoUsage(STUB_KEY, fetch), (err: unknown) => {
      assert.ok(err instanceof OpenCodeGoRateLimitError);
      assert.equal(err.retryAfterMs, 30_000);
      return true;
    });
  });

  test("throws for a server error without leaking the key", async () => {
    const { fetch } = fakeFetch(() => json({}, 503));

    await assert.rejects(fetchOpenCodeGoUsage(STUB_KEY, fetch), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /503/u);
      assert.equal(err.message.includes(STUB_KEY), false);
      return true;
    });
  });

  test("rewraps a network failure so the key cannot leak through its message", async () => {
    const failing = (async () => {
      throw new Error(`connect failed for Bearer ${STUB_KEY}`);
    }) as typeof fetch;

    await assert.rejects(fetchOpenCodeGoUsage(STUB_KEY, failing), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(STUB_KEY), false);
      return true;
    });
  });
});

describe("createOpenCodeGoReader", () => {
  let dir: string;
  let keyFile: string;
  let clock = 0;
  const now = () => clock;

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-reader-"));
    keyFile = path.join(dir, "auth.json");
    await fs.writeFile(
      keyFile,
      JSON.stringify({ "opencode-go": { type: "api", key: STUB_KEY } }),
    );
  });

  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function reader(respond: () => Response | Promise<Response>, authPath = keyFile) {
    clock = 1_000_000;
    const { fetch, calls } = fakeFetch(respond);
    return { read: createOpenCodeGoReader({ fetch, authPath, now }), calls };
  }

  test("reads the key from the auth file and returns the three windows", async () => {
    const { read, calls } = reader(() => json(GO_BODY));

    const usage = await read();

    assert.equal(usage?.windows.length, 3);
    assert.equal(
      new Headers(calls[0]?.init?.headers).get("authorization"),
      `Bearer ${STUB_KEY}`,
    );
  });

  test("serves the cache for 60 s, then re-reads", async () => {
    const { read, calls } = reader(() => json(GO_BODY));

    await read();
    clock += 59_000;
    await read();
    assert.equal(calls.length, 1);

    clock += 2_000;
    await read();
    assert.equal(calls.length, 2);
  });

  test("keeps the last good value on 429 and waits Retry-After before retrying", async () => {
    let attempt = 0;
    const { read, calls } = reader(() =>
      ++attempt === 1 ? json(GO_BODY) : json({}, 429, { "retry-after": "300" }),
    );

    const first = await read();
    clock += 61_000;
    const limited = await read();
    assert.deepEqual(limited, first);
    assert.equal(calls.length, 2);

    clock += 200_000; // inside the 300 s Retry-After
    await read();
    assert.equal(calls.length, 2);

    clock += 101_000; // past it
    await read();
    assert.equal(calls.length, 3);
  });

  test("keeps the last good value on a network error and retries after 2 minutes", async () => {
    let attempt = 0;
    const { read, calls } = reader(() => {
      if (++attempt === 1) return json(GO_BODY);
      throw new Error("offline");
    });

    const first = await read();
    clock += 61_000;
    assert.deepEqual(await read(), first);

    clock += 119_000;
    await read();
    assert.equal(calls.length, 2);

    clock += 2_000;
    await read();
    assert.equal(calls.length, 3);
  });

  test("drops the old value when the subscription is gone (401), not masked", async () => {
    let attempt = 0;
    const { read } = reader(() => (++attempt === 1 ? json(GO_BODY) : json({}, 401)));

    assert.ok(await read());
    clock += 61_000;
    assert.equal(await read(), null);
  });

  test("recovers after a 403 once the API answers again", async () => {
    let attempt = 0;
    const { read } = reader(() => (++attempt === 1 ? json({}, 403) : json(GO_BODY)));

    assert.equal(await read(), null);
    clock += 121_000;
    assert.equal((await read())?.windows.length, 3);
  });

  test("returns null without any request when there is no key", async () => {
    const { read, calls } = reader(() => json(GO_BODY), path.join(dir, "absent.json"));

    assert.equal(await read(), null);
    assert.equal(calls.length, 0);
  });
});

describe("applyOpenCodeGoUsage", () => {
  const host = { id: null, name: null };
  const goUsage = {
    status: "ok" as const,
    accountEmail: null,
    planLabel: "Go",
    windows: [
      { label: "5-hour limit", kind: "five-hour" as const, usedPercent: 30, resetsAt: null },
      { label: "Monthly limit", kind: "custom" as const, usedPercent: 50, resetsAt: "2026-12-08T17:04:24.000Z" },
    ],
  };

  function snapshotWithOpenCodeError() {
    const base = normalizeUsage({}, host);
    return {
      ...base,
      providers: base.providers.map((provider) =>
        provider.id === "openCode" ? { ...provider, inUse: true } : provider,
      ),
    };
  }

  test("replaces only the openCode provider and keeps inUse", () => {
    const snapshot = snapshotWithOpenCodeError();

    const result = applyOpenCodeGoUsage(snapshot, goUsage);

    const openCode = result.providers.find((p) => p.id === "openCode");
    assert.equal(openCode?.status, "ok");
    assert.equal(openCode?.planLabel, "Go");
    assert.equal(openCode?.message, null);
    assert.equal(openCode?.inUse, true);
    assert.deepEqual(
      openCode?.windows.map((w) => [w.label, w.usedPercent, w.barPercent, w.kind, w.cost]),
      [
        ["5-hour limit", 30, 30, "five-hour", null],
        ["Monthly limit", 50, 50, "custom", null],
      ],
    );
    assert.deepEqual(
      result.providers.map((p) => p.id),
      snapshot.providers.map((p) => p.id),
    );
    for (const provider of result.providers.filter((p) => p.id !== "openCode")) {
      assert.deepEqual(provider, snapshot.providers.find((p) => p.id === provider.id));
    }
  });

  test("returns the snapshot untouched when Go has no data", () => {
    const snapshot = snapshotWithOpenCodeError();

    assert.equal(applyOpenCodeGoUsage(snapshot, null), snapshot);
  });

  test("does not mutate the input snapshot", () => {
    const snapshot = snapshotWithOpenCodeError();
    const before = JSON.stringify(snapshot);

    applyOpenCodeGoUsage(snapshot, goUsage);

    assert.equal(JSON.stringify(snapshot), before);
  });
});
