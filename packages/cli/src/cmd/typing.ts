import { setTyping } from "@wx-bot/core";
import { loadConfig } from "../config.ts";
import { FlagError, parseFlags, usageLines } from "../flags.ts";
import { openLive } from "../live.ts";
import { tryLocalPost } from "../local-api.ts";

const SPEC = {
  binding: { type: "string", usage: "binding name", default: "" },
  to: { type: "string", usage: "destination wxid", default: "" },
} as const;

const USAGE = `usage: wx-bot typing --binding B --to WXID on|off
${usageLines(SPEC)}`;

export async function cmdTyping(configPath: string, args: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseFlags<typeof SPEC>>;
  try {
    parsed = parseFlags(args, SPEC);
  } catch (err) {
    if (err instanceof FlagError && err.message !== "help") console.error(err.message);
    return console.error(USAGE), 2;
  }
  const { binding, to } = parsed.values;
  const [mode] = parsed.rest;
  if (!binding || !to || parsed.rest.length !== 1 || (mode !== "on" && mode !== "off")) {
    return console.error(USAGE), 2;
  }

  try {
    const cfg = await loadConfig(configPath);
    const req = { binding, to, on: mode === "on" };
    // Allow for the health probe and two 15s iLink calls on a cold cache.
    const local = await tryLocalPost(cfg, "typing", req, AbortSignal.timeout(35_000));
    if (local.error) return console.error(`wx-bot typing: ${local.error}`), 1;
    if (!local.reached) {
      const lb = openLive(cfg, binding);
      await setTyping(lb.client, lb.allow, req);
    }
  } catch (err) {
    return console.error(`wx-bot typing: ${(err as Error).message}`), 1;
  }
  console.log(`typing ${mode}`);
  return 0;
}
