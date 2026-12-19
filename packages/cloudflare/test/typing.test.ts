import { expect, mock, spyOn, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { IlinkClient } from "@wx-bot/core";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
}));
const { default: worker, WxBinding } = await import("../src/index.ts");

test("Worker typing uses the authenticated binding and the same recipient checks as send", async () => {
  const db = new Database(":memory:");
  const state: Record<string, unknown> = {
    binding: "muse",
    session: { bot_token: "test", base_url: "https://example.invalid", ilink_bot_id: "bot", ilink_user_id: "owner" },
    context_tokens: { owner: "context" },
  };
  const storage = {
    sql: { exec: (q: string, ...params: SQLQueryBindings[]) => ({ toArray: () => db.query(q).all(...params) }) },
    get: async (key: string) => state[key],
  };
  const env = {
    API_TOKEN: "test",
    WXBOT: { idFromName: () => "muse", get: () => binding },
  } as unknown as Parameters<typeof worker.fetch>[1];
  const binding = new WxBinding({ storage } as unknown as ConstructorParameters<typeof WxBinding>[0], env);
  const post = (token: string, to: string) => worker.fetch(new Request("https://example.invalid/b/muse/v1/typing", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ binding: "muse", to, on: false }),
  }), env);
  const send = spyOn(IlinkClient.prototype, "sendTyping").mockResolvedValue(undefined);
  try {
    expect((await post("wrong", "owner")).status).toBe(401);
    expect((await post("test", "other")).status).toBe(403);
    expect((await post("test", "owner")).status).toBe(200);
    await binding.typing({ to: "owner", on: true });
    expect(send.mock.calls).toEqual([["owner", false], ["owner", true]]);
  } finally {
    send.mockRestore();
    db.close();
  }
});
