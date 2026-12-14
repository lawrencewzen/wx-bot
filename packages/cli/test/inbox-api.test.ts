import { expect, test } from "bun:test";
import { createApiHandler } from "@wx-bot/core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInbox } from "../src/sqlite.ts";

const args = ["pull", "--via", "local-api", "--binding", "p", "--limit", "1"];
const event = (id: string, binding = "p") => ({ event_id: binding + ":" + id, binding });
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

function setup() {
  const root = mkdtempSync(join(tmpdir(), "wx-pull-"));
  const config = join(root, "config.json"), box = openInbox(join(root, "inbox.db"));
  const requests: Request[] = [];
  const api = createApiHandler({
    token: "fixture", pullBindings: ["p", "other"], inbox: box, status: () => [],
    send: async () => { throw new Error("unexpected send"); },
  });
  let handle = api;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    requests.push(req);
    return handle(req);
  } });
  writeFileSync(config, JSON.stringify({
    state_dir: root, local_api: { listen: server.url.host, token: "fixture" },
    bindings: [{ name: "p", delivery: "pull" }, { name: "hook", delivery: "webhook" }],
  }));
  function start(flags: string[], env: Record<string, string> = {}) {
    return Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "--config", config, "inbox", ...flags],
      { env, stdout: "pipe", stderr: "pipe", timeout: 4000, killSignal: "SIGKILL" });
  }
  async function finish(child: ReturnType<typeof start>) {
    const [code, out, err] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, out, err };
  }
  const run = (flags: string[], env?: Record<string, string>) => finish(start(flags, env));
  return {
    api, box, requests, run, start, finish, url: server.url, replace: (next: typeof api) => { handle = next; },
    close() { server.stop(true); box.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("only the selected pull binding is claimed; default pull and ack remain local", async () => {
  const t = setup();
  try {
    t.box.add("other", "other:1", encode(event("1", "other")));
    t.box.add("p", "p:1", encode(event("1")));
    t.box.add("p", "p:2", encode(event("2")));
    const r = await t.run([...args, "--wait", "1m", "--lease", "1m30s"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ events: [event("1")] });
    const req = t.requests[0]!;
    expect(req.headers.get("authorization")).toBe("Bearer fixture");
    expect(new URL(req.url).search).toBe("?binding=p&limit=1&lease=90000ms&wait=60000ms");
    expect(JSON.parse((await t.run(["ack", "p:1"])).out)).toEqual({ acked: 1 });
    expect(JSON.parse((await t.run(["pull"])).out)).toEqual({ events: [event("2")] });
    expect(t.box.count(["other"])).toBe(1);
    expect(t.requests).toHaveLength(1);
  } finally { t.close(); }
});

test("bad transport, proxy, binding or limits never dispatch or lease from SQLite", async () => {
  const t = setup();
  try {
    t.box.add("p", "p:1", encode(event("1")));
    for (const extra of [["--via", "bad"], ["--binding", "hook"], ["--binding", "none"],
      ["--limit", "101"], ["--lease", "0s"], ["--wait", "61s"]]) {
      expect((await t.run([...args, ...extra])).code).not.toBe(0);
    }
    expect((await t.run(["pull", "--via", "local-api"])).code).toBe(2);
    expect((await t.run(args, { http_proxy: t.url.href })).err).toContain("NO_PROXY");
    const conflict = { HTTP_PROXY: t.url.href, no_proxy: "127.0.0.1", NO_PROXY: "localhost" };
    expect((await t.run(args, conflict)).err).toContain("NO_PROXY");
    expect(t.requests).toHaveLength(0);
    expect(t.box.count(["p"])).toBe(1);
  } finally { t.close(); }
});

test("a lost response after a real claim never triggers another API or SQLite claim", async () => {
  const t = setup();
  try {
    t.box.add("p", "p:1", encode(event("1")));
    t.box.add("p", "p:2", encode(event("2")));
    t.replace(async (req) => {
      const resp = await t.api(req);
      await resp.body?.cancel();
      return new Response('{"events": [private-detail');
    });
    const r = await t.run(args);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("not retried");
    expect(r.err).not.toContain("private-detail");
    expect(t.requests).toHaveLength(1);
    expect(t.box.count(["p"])).toBe(1);
  } finally { t.close(); }
});

test("reject redirects, errors, oversized or unrelated batches without printing their payload", async () => {
  const t = setup();
  try {
    const responses = [
      Response.redirect(t.url.href, 307), new Response("fixture", { status: 401 }),
      Response.json({ events: [event("1"), event("2")] }), Response.json({ events: [event("1", "other")] }),
    ];
    for (const response of responses) {
      t.replace(async () => response);
      const r = await t.run(args);
      expect(r.code).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).not.toContain("fixture");
    }
    expect(t.requests).toHaveLength(responses.length);
  } finally { t.close(); }
});

test("SIGTERM after dispatch exits without a direct retry", async () => {
  const t = setup();
  try {
    t.box.add("p", "p:1", encode(event("1")));
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    t.replace(async (r) => {
      entered();
      await new Promise<void>((done) => r.signal.addEventListener("abort", () => done(), { once: true }));
      return Response.json({ events: [] });
    });
    const child = t.start([...args, "--wait", "10s"]);
    await Promise.race([waiting, child.exited.then(() => { throw new Error("CLI exited before dispatch"); })]);
    child.kill("SIGTERM");
    const r = await t.finish(child);
    expect(r.code).toBe(1);
    expect(r.err).toContain("cancelled");
    expect(t.requests).toHaveLength(1);
    expect(t.box.count(["p"])).toBe(1);
  } finally { t.close(); }
});
