import { expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/state.ts";

test("typing shares the daemon ticket, respects its rejection and falls back only when offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wx-typing-"));
  const config = join(dir, "config.json");
  const log = join(dir, "run.log");
  const cli = [process.execPath, fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--config", config];
  const configure = (listen: string, token = "local") => writeFileSync(config, JSON.stringify({
    state_dir: dir, local_api: { listen, token }, bindings: [{ name: "muse", delivery: "pull" }],
  }));
  const typing = async (mode: string) => {
    const proc = Bun.spawn([...cli, "typing", "--binding", "muse", "--to", "owner", mode], { stdout: "ignore", stderr: "pipe" });
    return { code: await proc.exited, error: await new Response(proc.stderr).text() };
  };
  const calls: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/ilink/bot/getupdates") {
        await Bun.sleep(100);
        return Response.json({ msgs: [] });
      }
      if (path === "/ilink/bot/getconfig") {
        calls.push("getconfig");
        return Response.json({ typing_ticket: "ticket" });
      }
      const body = await req.json() as { status: number };
      calls.push(`${path} ${body.status}`);
      return Response.json({ ret: 0 });
    },
  });
  let daemon: Bun.Subprocess | undefined;
  try {
    const store = new Store(dir, "muse");
    store.saveSession({ bot_token: "test", base_url: upstream.url.href, ilink_bot_id: "bot", ilink_user_id: "owner" });
    await store.saveTokens({ owner: "context" });
    configure("127.0.0.1:0");
    const fd = openSync(log, "w");
    daemon = Bun.spawn([...cli, "run"], { stdout: "ignore", stderr: fd });
    closeSync(fd);
    const deadline = Date.now() + 5000;
    while (!readFileSync(log, "utf8").includes("wx-bot running")) {
      if (daemon.exitCode !== null || Date.now() > deadline) throw new Error(readFileSync(log, "utf8"));
      await Bun.sleep(20);
    }
    const listen = /addr=(127\.0\.0\.1:\d+)/.exec(readFileSync(log, "utf8"))![1]!;
    configure(listen);
    expect(await typing("on")).toEqual({ code: 0, error: "" });
    expect(await typing("off")).toEqual({ code: 0, error: "" });
    configure(listen, "wrong");
    expect(await typing("on")).toEqual({ code: 1, error: "wx-bot typing: unauthorized (HTTP 401)\n" });
    expect(calls).toEqual(["getconfig", "/ilink/bot/sendtyping 1", "/ilink/bot/sendtyping 2"]);

    daemon.kill("SIGTERM");
    expect(await daemon.exited).toBe(0);
    configure(listen);
    expect((await typing("on")).code).toBe(0);
    expect(calls.slice(3)).toEqual(["getconfig", "/ilink/bot/sendtyping 1"]);
  } finally {
    if (daemon && daemon.exitCode === null) {
      daemon.kill("SIGKILL");
      await daemon.exited;
    }
    await upstream.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
