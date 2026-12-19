import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../../../deploy/keepalive.sh");
const ok = "grok: ok (last poll 0s ago)";

// Only the clock advances. No real daemon, signal, systemd, or network.
function probe(overrides: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "wx-wait-"));
  try {
    for (const name of ["head", "dirname", "mkdir", "grep"]) symlinkSync(Bun.which(name)!, join(home, name));
    const fake = (name: string, body: string) => writeFileSync(join(home, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fake("pkill", "exit 0");
    fake("nohup", "exit 0");
    writeFileSync(join(home, "clock"), "0\n");
    fake("sleep", 'read -r t < "$HOME/clock"; echo $((t + $1)) > "$HOME/clock"');
    fake("wx-bot", `
      read -r t < "$HOME/clock"
      echo "$t $*" >> "$HOME/calls"
      case "$*" in
        "health --liveness")
          if [ "$t" -eq 0 ] || [ "$DOWN" = 1 ]; then echo "grok: wx-bot run is not running; start or restart the service"; exit 1; fi ;;
        "health --grace 0") [ "$t" -ge "$READY" ] || exit 1; echo "$STRICT"; exit "$RC" ;;
        health) if [ "$FINAL" = 1 ]; then echo "grok: login expired"; exit 1; fi ;;
        *) exit 2 ;;
      esac
    `);
    const result = Bun.spawnSync(["/bin/sh", script], {
      env: { HOME: home, PATH: home, WXBOT: join(home, "wx-bot"), READY: "1", STRICT: ok, RC: "0", ...overrides },
    });
    return {
      code: result.exitCode, line: result.stdout.toString().trim(),
      calls: readFileSync(join(home, "calls"), "utf8").trim().split("\n"),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("keepalive only shortens the post-restart wait when opted in and all bindings report ok", () => {
  expect(probe().calls).toEqual(["0 health --liveness", "15 health --liveness", "15 health"]);
  const result = probe({ WXBOT_KEEPALIVE_FAST: "1", READY: "3", STRICT: ok + "\nmuse: ok (last poll 1s ago)" });
  expect(result.line).toStartWith("restarted:");
  expect(result.code).toBe(0);
  expect(result.calls).toEqual(["0 health --liveness", "1 health --grace 0", "3 health --grace 0", "3 health --liveness", "3 health"]);
});

test("legacy starting, failed and empty probes retain the full wait and final checks", () => {
  for (const opts of [{ STRICT: ok + "\nmuse: starting" }, { STRICT: "" }, { RC: "1" }]) {
    const result = probe({ WXBOT_KEEPALIVE_FAST: "1", ...opts });
    expect(result.calls).toEqual(["0 health --liveness", "1 health --grace 0", "3 health --grace 0", "7 health --grace 0", "15 health --liveness", "15 health"]);
  }
  for (const opts of [{ DOWN: "1" }, { FINAL: "1" }]) {
    const result = probe({ WXBOT_KEEPALIVE_FAST: "1", ...opts });
    expect(result.code).toBe(1);
    expect(result.line).toStartWith("NEED_USER:");
  }
});
