import { CURSOR_SAVE_ERROR } from "@wx-bot/core";
import { expect, test } from "bun:test";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge } from "../src/cmd/health.ts";
import type { BindingStatus } from "../src/cmd/status.ts";
import { HealthWriter, pollStatus, proxyFromEnv, readHealth, type PollStatus } from "../src/health.ts";

test("HealthWriter tracks failures, recovery and heartbeat throttling", () => {
  const path = join(mkdtempSync(join(tmpdir(), "wxh-")), "health.json");
  let now = Date.parse("2026-10-10T12:00:00Z");
  const w = new HealthWriter(path, () => now);
  const alive = () => true;
  expect(pollStatus(readHealth(path), now, alive).state).toBe("starting");
  now += 1000;
  w.update({ ok: true });
  expect(pollStatus(readHealth(path), now, alive).state).toBe("ok");

  now += 1000;
  w.update({ ok: false, error: "Unable to connect" });
  now += 5000;
  w.update({ ok: false, error: "Unable to connect" });
  let p = pollStatus(readHealth(path), now, alive);
  expect([p.state, p.failures, p.error, p.for_ms]).toEqual(["failing", 2, "Unable to connect", 5000]);

  now += 1000;
  w.update({ ok: true });
  expect(pollStatus(readHealth(path), now, alive).state).toBe("ok");

  // Healthy rounds within 30s are not written; the file still reads ok.
  const before = readHealth(path)!.updated_at;
  now += 10_000;
  w.update({ ok: true });
  expect(readHealth(path)!.updated_at).toBe(before);
  now += 25_000;
  w.update({ ok: true });
  expect(readHealth(path)!.updated_at).not.toBe(before);

  expect(pollStatus(readHealth(path), now + 6 * 60_000, alive).state).toBe("stalled");
  expect(pollStatus(readHealth(path), now, () => false).state).toBe("not_running");
  w.close();
  expect(existsSync(path)).toBe(false);
  expect(pollStatus(readHealth(path), now, alive).state).toBe("not_running");
});

test("a clock rollback does not suppress healthy heartbeats or extend a failure's grace", () => {
  const path = join(mkdtempSync(join(tmpdir(), "wxh-")), "health.json");
  let now = Date.parse("2026-10-10T12:00:00Z");
  const w = new HealthWriter(path, () => now);
  const poll = () => pollStatus(readHealth(path), now, () => true);
  try {
    w.update({ ok: true });
    now -= 3_600_000;
    w.update({ ok: true });
    expect(poll().for_ms).toBe(0);
    now += 301_000;
    expect(poll().state).toBe("stalled");

    const fail = { ok: false, error: "offline" } as const;
    w.update(fail);
    now += 90_000;
    w.update(fail);
    now -= 3_600_000;
    w.update(fail);
    expect(poll().for_ms).toBe(90_000);
    now += 30_000;
    w.update(fail);
    expect(judge(st(poll()), 120_000, "").ok).toBe(false);
    w.update({ ok: true });
    expect(poll().state).toBe("ok");
  } finally {
    w.close();
  }
});

test("proxyFromEnv strips credentials", () => {
  expect(proxyFromEnv({ https_proxy: "http://user:pass@hatch-egress-proxy:3128" })).toBe("http://hatch-egress-proxy:3128");
  expect(proxyFromEnv({ HTTPS_PROXY: "http://p:8080/" })).toBe("http://p:8080");
  expect(proxyFromEnv({})).toBe("");
});

const st = (poll: PollStatus, extra: Partial<BindingStatus> = {}): BindingStatus => ({
  name: "muse", logged_in: true, expired: false, bot_id: "", cursor_set: true, allowlist: [], delivery: "pull", webhook_host: "", poll, ...extra,
});
const failing = (proxy: string, for_ms = 180_000): PollStatus => ({ state: "failing", for_ms, failures: 9, error: "Unable to connect", proxy });

test("a local cursor read failure is not a proxy failure or a reason to restart", () => {
  const status = st({ ...failing(""), error: "load cursor failed; check state storage" });
  const verdict = judge(status, 0, "http://proxy:3128");
  expect(verdict.ok).toBe(false);
  expect(verdict.line).toContain("state directory");
  expect(verdict.line).not.toContain("proxy");
  expect(judge(status, 0, "", true).ok).toBe(true);
});

test("judge", () => {
  expect(judge(st({ state: "ok", for_ms: 3000 }), 120_000, "").ok).toBe(true);
  expect(judge(st({ state: "starting" }), 120_000, "").ok).toBe(true);
  expect(judge(st({ state: "not_running" }), 120_000, "").line).toContain("not running");
  expect(judge(st({ state: "ok" }, { expired: true }), 120_000, "").line).toContain("wx-bot login muse");
  expect(judge(st({ state: "ok" }, { logged_in: false }), 120_000, "").ok).toBe(false);

  expect(judge(st(failing("", 30_000)), 120_000, "http://proxy:3128").ok).toBe(true);
  const noProxy = judge(st(failing("")), 120_000, "http://proxy:3128");
  expect(noProxy.ok).toBe(false);
  expect(noProxy.line).toContain("the service has no proxy but this shell uses http://proxy:3128");
  expect(judge(st(failing("http://old:1")), 120_000, "http://new:2").line).toContain("update the proxy lines");
  expect(judge(st(failing("http://p:1")), 120_000, "http://p:1").line).toContain("if its credentials changed");
  expect(judge(st(failing("")), 120_000, "").line).toContain("check the network");
});

test("zero grace requires a recorded successful poll even during startup", () => {
  const starting = st({ state: "starting" });
  const verdict = judge(starting, 0, "");
  expect(verdict.ok).toBe(false);
  expect(verdict.line).toContain("starting");
  expect(verdict.line).toContain("check again");
  expect(judge(starting, 0, "", true).ok).toBe(true);
  expect(judge(st(failing("", -1)), 0, "").ok).toBe(false); // clock moved backwards
  expect(judge(st({ state: "ok", for_ms: 0 }), 0, "").ok).toBe(true);
});

test("judge --liveness only flags a stopped or stuck run", () => {
  expect(judge(st(failing("")), 120_000, "http://p:1", true).ok).toBe(true);
  expect(judge(st({ state: "ok" }, { expired: true }), 120_000, "", true).ok).toBe(true);
  expect(judge(st({ state: "not_running" }), 120_000, "", true).ok).toBe(false);
  expect(judge(st({ state: "stalled", for_ms: 400_000 }), 120_000, "", true).ok).toBe(false);
});

test("health reports a checkpoint error without suggesting network or proxy changes", () => {
  const status = st({ ...failing("http://old:1"), error: CURSOR_SAVE_ERROR });
  const v = judge(status, 120_000, "http://new:2");
  expect(v.ok).toBe(false);
  expect(v.line).toContain("disk space");
  expect(v.line).not.toContain("proxy");
  expect(v.line).not.toContain("network");
  expect(judge(status, 0, "", true).ok).toBe(true);
});
