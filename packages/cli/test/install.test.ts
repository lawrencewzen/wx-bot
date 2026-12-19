import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const installer = join(import.meta.dir, "../../../install.sh");
const oldBin = "#!/bin/sh\necho 'wx-bot old'\n";
const newBin = "#!/bin/sh\necho 'wx-bot new'\n";
const helper = '#!/bin/sh\n# release helper: $HOME/.local/bin/wx-bot\n';
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

// Isolated HOME and command path. No service manager or real curl.
function install(tag: string, mode: "normal" | "missing" | "corrupt" = "normal") {
  const home = mkdtempSync(join(tmpdir(), "wx-install-"));
  try {
    const bin = join(home, ".local/bin");
    mkdirSync(bin, { recursive: true });
    const target = join(bin, "wx-bot");
    writeFileSync(target, oldBin, { mode: 0o755 });
    writeFileSync(join(bin, "wx-bot-keepalive"), "previous");
    for (const tool of ["cat", "dirname", "mkdir", "mktemp", "rm", "awk", "chmod", "cp", "mv", "install", "sed", "env", "grep", "sort",
      Bun.which("sha256sum") ? "sha256sum" : "shasum"]) symlinkSync(Bun.which(tool)!, join(home, tool));
    const stub = (name: string, body: string) => writeFileSync(join(home, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    stub("uname", 'case "$1" in -s) echo Linux;; -m) echo x86_64;; esac');
    // Match the fake glibc asset regardless of the host's libc.
    stub("ls", "exit 1");
    stub("ldd", "exit 1");
    stub("curl", [
      'while [ "$1" != -o ]; do [ "$#" -gt 1 ] || exit 1; shift; done',
      'case "$3" in https://fixture.invalid/*) cp "$HOME/${3##*/}" "$2";; *) exit 1;; esac',
    ].join("\n"));
    writeFileSync(join(home, "wx-bot_linux_amd64"), newBin);
    writeFileSync(join(home, "wx-bot-keepalive"), mode === "corrupt" ? helper + "# changed\n" : helper);
    writeFileSync(join(home, "checksums.txt"), digest(newBin) + "  wx-bot_linux_amd64\n" +
      (mode === "missing" ? "" : digest(helper) + "  wx-bot-keepalive\n"));
    const result = Bun.spawnSync(["/bin/bash", installer, "--release", "--version", tag], {
      cwd: home,
      env: { HOME: home, TMPDIR: home, PATH: home, WXBOT_RELEASE_URL: "https://fixture.invalid" },
    });
    return {
      error: result.stderr.toString(), ok: result.exitCode === 0, target, binary: readFileSync(target, "utf8"),
      script: readFileSync(join(bin, "wx-bot-keepalive"), "utf8"),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("install uses the matching release helper and renders its binary path", () => {
  const result = install("v0.4.6");
  expect(result.ok, result.error).toBe(true);
  expect(result.binary).toBe(newBin);
  expect(result.script).toBe(helper.replace("$HOME/.local/bin/wx-bot", result.target));
});

test("a missing checksum or corrupt helper stops a release install before replacing either file", () => {
  for (const mode of ["missing", "corrupt"] as const) {
    expect(install("v0.5.1", mode)).toMatchObject({ ok: false, binary: oldBin, script: "previous" });
  }
});

test("releases before v0.4.6 leave the existing helper alone", () => {
  expect(install("v0.4.5", "missing")).toMatchObject({ ok: true, binary: newBin, script: "previous" });
});
