import { expect, mock, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";

// Only replace the runtime base class. Exercise the Worker router, DO and inbox offline.
mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
}));
const { default: worker, WxBinding } = await import("../src/index.ts");

test("status distinguishes queued and running alarms without scheduling one", async () => {
  const db = new Database(":memory:");
  let next: number | null = null;
  let pause: Promise<string> | undefined;
  const storage = {
    sql: { exec: (q: string, ...params: SQLQueryBindings[]) => ({ toArray: () => db.query(q).all(...params) }) },
    get: async (key: string) => {
      if (key !== "binding") return;
      const pending = pause;
      pause = undefined;
      return pending ?? "muse";
    },
    getAlarm: async () => next,
    setAlarm: () => { throw new Error("unexpected scheduling"); },
  };
  const env = {
    API_TOKEN: "test-only",
    WXBOT: { idFromName: () => "muse", get: () => binding },
  } as unknown as Parameters<typeof worker.fetch>[1];
  const binding = new WxBinding({ storage } as unknown as ConstructorParameters<typeof WxBinding>[0], env);
  const request = (token: string) => worker.fetch(new Request("https://example.invalid/b/muse/v1/status", {
    headers: { Authorization: "Bearer " + token },
  }), env);
  const status = async () => {
    const res = await request("test-only");
    expect(res.status).toBe(200);
    const body = await res.json() as { bindings: { name: string; alarm: unknown }[] };
    expect(body.bindings[0]?.name).toBe("muse");
    return body.bindings[0]?.alarm;
  };
  try {
    expect((await request("wrong")).status).toBe(401);
    expect(await status()).toEqual({ running_since_ms: null, scheduled_at_ms: null });
    next = 100;
    expect(await status()).toEqual({ running_since_ms: null, scheduled_at_ms: 100 });

    // getAlarm returns null during the handler unless another alarm is queued.
    next = null;
    const gate = Promise.withResolvers<string>();
    pause = gate.promise;
    const run = binding.alarm();
    try {
      expect(await status()).toEqual({ running_since_ms: expect.any(Number), scheduled_at_ms: null });
      next = 200;
      expect(await status()).toEqual({ running_since_ms: expect.any(Number), scheduled_at_ms: 200 });
    } finally {
      gate.resolve("muse");
      await run;
    }
    expect(await status()).toEqual({ running_since_ms: null, scheduled_at_ms: 200 });

    next = null;
    pause = Promise.reject(new Error("storage unavailable"));
    await expect(binding.alarm()).rejects.toThrow("storage unavailable");
    expect(await status()).toEqual({ running_since_ms: null, scheduled_at_ms: null });
  } finally {
    db.close();
  }
});
