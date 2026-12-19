import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendMessage, type FetchLike } from "@wx-bot/core";
import { parseConfig } from "../src/config.ts";
import { openLive } from "../src/live.ts";
import { Store } from "../src/state.ts";

test("cached sends recheck their own binding before dispatch, without changing stored state", async () => {
  const state_dir = mkdtempSync(join(tmpdir(), "wx-send-"));
  const host: { fetch: FetchLike } = globalThis;
  const request = spyOn(host, "fetch");
  try {
    request.mockImplementation(async () => Response.json({ ret: 0 }));
    const cfg = parseConfig(JSON.stringify({ state_dir, bindings: [{ name: "a" }, { name: "b" }] }));
    const a = new Store(state_dir, "a");
    const session = { bot_token: "test", base_url: "https://example.invalid", ilink_bot_id: "bot", ilink_user_id: "owner" };
    a.saveSession(session);
    const file = join(a.root, "session.json");
    const first = a.loadSession();
    const { client, allow } = openLive(cfg, "a");
    client.contextTokens.set("owner", "context");
    const send = (to = "owner") => sendMessage(client, allow, { binding: "a", to, text: "hello" });
    await new Store(state_dir, "b").markExpired();
    await send();
    expect(request).toHaveBeenCalledTimes(1);
    for (const key of Object.keys(first)) {
      const next = JSON.stringify({ ...first, [key]: "replacement" });
      writeFileSync(file, next);
      await expect(send()).rejects.toMatchObject({ kind: "expired" });
      expect(readFileSync(file, "utf8")).toBe(next);
      expect(a.isExpired()).toBe(false);
    }
    writeFileSync(file, JSON.stringify(first));
    await a.markExpired();
    await expect(send("other")).rejects.toMatchObject({ kind: "forbidden" });
    await expect(client.sendText("owner", "notice")).rejects.toMatchObject({ kind: "expired" });
    expect(a.isExpired()).toBe(true);
    a.clearExpired();
    writeFileSync(file, "invalid");
    await expect(send()).rejects.toMatchObject({ kind: "expired" });
    rmSync(file);
    await expect(send()).rejects.toMatchObject({ kind: "expired" });
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
    rmSync(state_dir, { recursive: true, force: true });
  }
});
