import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect, startupReport } from "../src/cmd/doctor.ts";

test("the Linux inventory distinguishes unit files from a running service manager", () => {
  const report = (paths: string[]) => startupReport("config", "/home/test", "linux", (p) => paths.includes(p) ? "present" : "missing");
  const manager = "/run/systemd/system";
  const system = "/etc/systemd/system/wx-bot.service";
  const user = "/home/test/.config/systemd/user/wx-bot.service";
  expect(report([user])).toContain("authorized scheduler");
  expect(report([manager])).toContain("intentional stop");
  expect(report([manager, user])).toContain("loginctl linger");
  expect(report([manager, system])).toContain("configured user");
  expect(report([manager, user, system])).toContain("Both units exist");
  expect(report([manager, user])).not.toContain("Both units");
  expect(report([])).toContain("HOME persistence");
});

test("macOS checks the two LaunchAgent locations instead of systemd", () => {
  const report = startupReport("config", "/Users/test", "darwin", (p) =>
    p === "/Library/LaunchAgents/com.lawrencewzen.wx-bot.plist" ? "present" : "missing");
  expect(report).toContain("global LaunchAgent: present");
  expect(report).toContain("user LaunchAgent: missing");
  expect(report).not.toContain("systemd");
});

test("inventory with absent, malformed or linked files changes nothing and does not echo values", () => {
  const home = mkdtempSync(join(tmpdir(), "wx-doctor-"));
  try {
    const config = join(home, "fixture-private-path");
    const report = () => startupReport(config, home, "fixture");
    expect(report()).toContain("selected config: missing");
    expect(readdirSync(home)).toEqual([]);
    writeFileSync(config, "not-json fixture-key");
    const helper = join(home, ".local/bin/wx-bot-keepalive");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(helper, "#!/bin/sh\nexit 1\n", { mode: 0o600 });
    expect(report()).toContain("selected config: present");
    expect(report()).not.toContain("fixture");
    expect(report()).toContain("no execute bit");
    chmodSync(helper, 0o700);
    expect(report()).toContain("user keepalive helper: present");
    symlinkSync(config, join(home, "link"));
    expect(inspect(join(home, "link"), "file")).toBe("unknown");
    expect(inspect(home, "file")).toBe("unexpected type");
    expect(inspect(home, "directory")).toBe("present");
    expect(inspect(join(config, "child"), "file")).toBe("unknown");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
