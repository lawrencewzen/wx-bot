import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge } from "../src/cmd/health.ts";
import type { BindingStatus } from "../src/cmd/status.ts";

const script = join(import.meta.dir, "../../../deploy/keepalive.sh");

// Exercise the no-systemd fallback. Expose only harmless utilities and stubs:
// no real service manager, process signalling or network access.
function probe(diagnostic: string, rc = 1) {
  const home = mkdtempSync(join(tmpdir(), "wx-keepalive-"));
  try {
    for (const name of ["head", "dirname", "mkdir", "grep"]) symlinkSync(Bun.which(name)!, join(home, name));
    const fake = (name: string, body: string) => writeFileSync(join(home, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fake("wx-bot", `
      if [ ! -f "$HOME/checked" ]; then
        : > "$HOME/checked"
        echo "$DIAGNOSTIC"
        exit "$RC"
      fi
      echo 'muse: ok'
    `);
    fake("pkill", ': > "$HOME/killed"');
    fake("nohup", "exit 0");
    fake("sleep", "exit 0");
    const result = Bun.spawnSync(["/bin/sh", script], {
      env: { HOME: home, PATH: home, WXBOT: join(home, "wx-bot"), DIAGNOSTIC: diagnostic, RC: String(rc) },
    });
    return { code: result.exitCode, line: result.stdout.toString().trim(), killed: existsSync(join(home, "killed")) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const binding: BindingStatus = {
  name: "grok_1", logged_in: true, expired: false, bot_id: "", cursor_set: true, allowlist: [],
  delivery: "webhook", webhook_host: "", poll: { state: "not_running" },
};
const stopped = judge(binding, 0, "", true).line;
const stalled = judge({ ...binding, poll: { state: "stalled", for_ms: 400_000 } }, 0, "", true).line;

test("keepalive does not restart on config errors containing liveness words", () => {
  for (const line of [
    "wx-bot: load config /home/installed/config.json: invalid",
    'wx-bot: duplicate binding name "stalled"',
    "service is not running",
  ]) {
    expect(probe(line)).toEqual({ code: 1, line: `NEED_USER: wx-bot health 无法运行：${line}`, killed: false });
  }
  expect(probe(stalled, 2)).toMatchObject({ code: 1, killed: false });
});

test("keepalive starts a stopped poller without signalling other processes", () => {
  expect(probe(`muse: running (ok)\n${stopped}`)).toMatchObject({ code: 0, line: expect.stringContaining("restarted: nohup"), killed: false });
});

test("keepalive still recovers a stalled poller, even after a stopped binding", () => {
  expect(probe(`${stopped}\n${stalled.replace("grok_1:", "muse:")}`)).toMatchObject({ code: 0, line: expect.stringContaining("restarted: nohup"), killed: true });
});
