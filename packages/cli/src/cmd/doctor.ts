// A static inventory, not a health probe. In particular, don't load config
// (may resolve DNS), open the Store (creates dirs), or call a service manager.
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Kind = "file" | "directory" | "executable";
type Finding = "present" | "missing" | "unknown" | "unexpected type" | "no execute bit";

export function inspect(path: string, kind: Kind): Finding {
  try {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) return "unknown"; // may be masked or dangling
    if (kind === "directory") return entry.isDirectory() ? "present" : "unexpected type";
    if (!entry.isFile()) return "unexpected type";
    if (kind === "executable" && !(entry.mode & 0o111)) return "no execute bit";
    return "present";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown";
  }
}

export function startupReport(configPath: string, home: string, platform: string, check = inspect): string {
  const result = ["Startup inventory (standard locations only; not a health check)"];
  function note(label: string, path: string, kind: Kind = "file") {
    const finding = check(path, kind);
    result.push(`  ${label}: ${finding}`);
    return finding;
  }
  note("selected config", configPath);
  note("service env file (optional)", join(home, ".config/wx-bot/env"));
  note("user keepalive helper", join(home, ".local/bin/wx-bot-keepalive"), "executable");
  if (platform === "linux") {
    const manager = note("systemd boot directory", "/run/systemd/system", "directory");
    const user = note("user unit", join(home, ".config/systemd/user/wx-bot.service"));
    const system = note("system unit", "/etc/systemd/system/wx-bot.service");
    if (user === "present" && system === "present") {
      result.push("Both units exist. Check which one owns this installation before starting either.");
    }
    if (manager === "missing") {
      result.push("Do not assume boot startup. Check for an authorized scheduler or an always-on bridge.");
    } else if (manager === "present") {
      if (user === "present") result.push("Check the user service and loginctl linger separately before relying on reboot recovery.");
      if (system === "present") result.push("Check the system service and its configured user before relying on reboot recovery.");
      if (user === "missing" && system === "missing") result.push("Check for a custom unit or an intentional stop before considering setup.");
    }
  } else if (platform === "darwin") {
    const plist = "Library/LaunchAgents/com.lawrencewzen.wx-bot.plist";
    note("user LaunchAgent", join(home, plist));
    note("global LaunchAgent", join("/", plist));
    result.push("Check launchd in the intended login session. A LaunchAgent does not establish pre-login startup.");
  }
  result.push("Unknown: actual service state, startup permissions, HOME persistence, sleep behavior and agent hooks.");
  return result.join("\n");
}

export function cmdDoctor(configPath: string, args: string[]): number {
  if (args.length) return console.error("usage: wx-bot doctor"), 2;
  console.log(startupReport(configPath, homedir(), process.platform));
  return 0;
}
