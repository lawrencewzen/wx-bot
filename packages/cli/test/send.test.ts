import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike } from "@wx-bot/core";
import { cmdSend } from "../src/cmd/send.ts";

async function send(response: () => Response) {
  const state_dir = mkdtempSync(join(tmpdir(), "wx-send-"));
  const cfg = join(state_dir, "config.json");
  const calls: string[] = [];
  const lines: string[] = [];
  const host: { fetch: FetchLike } = globalThis;
  const fetch = spyOn(host, "fetch");
  const log = spyOn(console, "log").mockImplementation((s) => void lines.push(String(s)));
  const error = spyOn(console, "error").mockImplementation((s) => void lines.push(String(s)));
  try {
    writeFileSync(cfg, JSON.stringify({ state_dir, bindings: [{ name: "test", delivery: "pull" }] }));
    fetch.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push((init?.method ?? "GET") + " " + path);
      return path === "/healthz" ? new Response("ok") : response();
    });
    const code = await cmdSend(cfg, ["--binding", "test", "--to", "owner", "--text", "hello"]);
    expect(calls).toEqual(["GET /healthz", "POST /v1/send"]);
    return { code, lines };
  } finally {
    fetch.mockRestore();
    log.mockRestore();
    error.mockRestore();
    rmSync(state_dir, { recursive: true, force: true });
  }
}

const broken = (status: number) => new Response(new ReadableStream({
  pull(c) { c.error(new Error("response interrupted")); },
  cancel() { throw new Error("cleanup interrupted"); },
}, { highWaterMark: 0 }), { status });

test("send does not read the body after the local API confirms delivery", async () => {
  expect(await send(() => broken(200))).toEqual({ code: 0, lines: ["sent"] });
});

test("a broken rejection body preserves the HTTP failure and cannot cause a direct resend", async () => {
  const result = await send(() => broken(502));
  expect(result.code).toBe(1);
  expect(result.lines[0]).toContain("HTTP 502");
  expect(result.lines[0]).toContain("not retried");
  expect((await send(() => Response.json({ error: "expired" }, { status: 401 }))).lines[0]).toContain("expired (HTTP 401)");
});

test("ambiguous sends do not report success or retry directly", async () => {
  for (const response of [() => { throw new Error("lost"); }, () => Response.error(), () => broken(202)]) {
    const result = await send(response);
    expect(result.code).toBe(1);
    expect(result.lines[0]).toContain("outcome unknown, not retried");
  }
});
