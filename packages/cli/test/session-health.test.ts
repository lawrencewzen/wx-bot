import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge } from "../src/cmd/health.ts";
import { statusOf } from "../src/cmd/status.ts";
import { parseConfig } from "../src/config.ts";
import { HealthWriter, healthPath, STALE_MS } from "../src/health.ts";
import { Store } from "../src/state.ts";

test("a good poll from a previous login is not readiness for the saved login", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wx-session-"));
  try {
    const cfg = parseConfig(JSON.stringify({ state_dir: dir, bindings: [{ name: "muse", delivery: "pull" }] }));
    const store = new Store(dir, "muse");
    const file = join(store.root, "session.json");
    const save = (created_at?: string) => writeFileSync(file, JSON.stringify({ bot_token: "fixture", base_url: "https://example.invalid", created_at }));
    const health = healthPath(dir, "muse");
    const status = () => statusOf(cfg, cfg.bindings[0]!);
    const old = "2026-10-10T12:00:00.000Z";
    const next = "2026-10-10T11:00:00.000Z"; // The wall clock can move backwards.
    save(old);
    const writer = new HealthWriter(health, Date.now, old);
    writer.update({ ok: true });
    expect(judge(status(), 0, "").ok).toBe(true);
    save(next);
    const changed = status();
    expect(judge(changed, 0, "").ok).toBe(false);
    expect(judge(changed, 120_000, "").line).toContain("restart the service");
    expect(judge(changed, 0, "", true).ok).toBe(true);
    expect(changed.login_changed).toBe(true);
    expect(readFileSync(health, "utf8")).not.toContain("fixture");

    await store.markExpired();
    expect(judge(status(), 0, "").line).toContain("login expired");
    store.clearExpired();
    rmSync(file);
    expect(judge(status(), 0, "").line).toContain("not logged in");
    save(next);
    new HealthWriter(health, () => Date.now() - STALE_MS - 1, old);
    expect(judge(status(), 0, "", true).line).toContain("stalled");
    writer.close();
    expect(judge(status(), 0, "").line).toContain("not running");

    // A restart picks up the new login. A legacy heartbeat or a session with
    // no usable creation timestamp must retain the old behavior.
    for (const stamp of [next, undefined, "not-a-timestamp"]) {
      const restarted = new HealthWriter(health, Date.now, stamp);
      restarted.update({ ok: true });
      expect(judge(status(), 0, "").ok).toBe(true);
      expect(readFileSync(health, "utf8")).not.toContain("not-a-timestamp");
      restarted.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
