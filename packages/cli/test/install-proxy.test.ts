import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const installer = join(import.meta.dir, "../../../install.sh");

// Use the local templates, a dummy binary and a private PATH without curl or service managers.
function run(env: Record<string, string>, existing?: string) {
  const home = mkdtempSync(join(tmpdir(), "wx-proxy-"));
  try {
    const file = join(home, ".config/wx-bot/env");
    mkdirSync(join(home, ".config/wx-bot"), { recursive: true });
    if (existing !== undefined) writeFileSync(file, existing, { mode: 0o600 });
    const binary = join(home, "fixture");
    writeFileSync(binary, "#!/bin/sh\necho 'wx-bot test'\n", { mode: 0o755 });
    for (const cmd of ["dirname", "mkdir", "mktemp", "rm", "awk", "chmod", "cp", "mv", "install", "sed", "cat", "env", "grep", "sort", "cmp"]) {
      symlinkSync(Bun.which(cmd)!, join(home, cmd));
    }
    writeFileSync(join(home, "uname"), '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n', { mode: 0o755 });
    const result = Bun.spawnSync(["/bin/bash", installer], {
      cwd: home,
      env: { HOME: home, TMPDIR: home, PATH: home, WXBOT_BINARY: binary, ...env },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    return { file: readFileSync(file, "utf8"), log: result.stdout.toString() + result.stderr.toString() };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("reinstall does not refresh an existing env file from a different shell", () => {
  for (const existing of ["https_proxy=http://saved.invalid\n# keep this comment\n", "NO_PROXY=localhost", ""]) {
    const res = run({ NO_PROXY: "other.invalid" }, existing);
    expect(res.file).toBe(existing);
    expect(res.log).not.toContain("other.invalid");
  }
});

test("new env file gets only literal proxy settings, never unrelated variables", () => {
  const res = run({ HTTPS_PROXY: "http://proxy.invalid:8080", no_proxy: "localhost,127.0.0.1,[::1]", OTHER: "ignored" });
  expect(res.file).toContain("\nHTTPS_PROXY=http://proxy.invalid:8080\n");
  expect(res.file).toContain("\nno_proxy=localhost,127.0.0.1,[::1]\n");
  expect(res.file).not.toContain("OTHER=");
  expect(res.log).not.toContain("proxy.invalid:8080");
});

test("non-portable values skip proxy import as a group with a redacted warning", () => {
  for (const value of ["first\nSECOND=value", "two words", "left&right"]) {
    const res = run({ https_proxy: value, NO_PROXY: "keep-group.invalid" });
    expect(res.file).not.toContain(value);
    expect(res.file).not.toContain("keep-group.invalid");
    expect(res.log).not.toContain(value);
    expect(res.log).toContain("skipped proxy import");
  }
});
