import { isIPv4 } from "node:net";
import type { Config } from "./config.ts";

/** This GET grants a lease. A lost response is not permission to claim again. */
export async function pullLocalApi(
  api: Config["local_api"], binding: string, limit: number, leaseMs: number, waitMs: number, signal: AbortSignal,
): Promise<string> {
  // loadConfig checked the listen address. Require a literal here as well: a
  // second name lookup must not send a local bearer token to another host.
  const match = /^(127\.[\d.]+|\[::1\]):(\d+)$/.exec(api.listen);
  const host = match?.[1] ?? "";
  const port = Number(match?.[2]);
  if (!match || (host !== "[::1]" && !isIPv4(host)) || port < 1 || port > 65535) {
    throw new Error("local API pull requires a numeric loopback address and port");
  }
  if (!binding) throw new Error("local API pull requires one binding");
  const url = new URL(`http://${api.listen}/v1/events`);
  // Bun honors HTTP_PROXY even on loopback. Don't mutate the caller's environment.
  const env = process.env;
  if (env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY) {
    // Do not depend on precedence when lowercase and uppercase settings disagree.
    const rules = [env.no_proxy, env.NO_PROXY].filter((s): s is string => !!s);
    if (!rules.length || !rules.every((s) => s === "*" || s.split(",").includes(host))) {
      throw new Error(`exclude ${host} from the HTTP proxy with NO_PROXY before using local API pull`);
    }
  }
  url.search = new URLSearchParams({
    binding, limit: String(limit), lease: `${leaseMs}ms`, wait: `${Math.ceil(waitMs)}ms`,
  }).toString();
  if (signal.aborted) throw new Error("local API pull cancelled before dispatch");

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(waitMs) + 5000)]);
  let detail = "request failed";
  try {
    const resp = await fetch(url, {
      headers: api.token ? { Authorization: `Bearer ${api.token}` } : {},
      redirect: "manual", keepalive: false, signal: deadline,
    });
    if (resp.status !== 200) {
      detail = `HTTP ${resp.status}`;
      void resp.body?.cancel().catch(() => {});
      throw new Error();
    }
    detail = "invalid response";
    const raw = await resp.text();
    const body = JSON.parse(raw);
    if (!Array.isArray(body?.events) || Object.keys(body).length !== 1 || body.events.length > limit) throw new Error();
    const seen = new Set<string>();
    for (const event of body.events) {
      if (event?.binding !== binding || typeof event.event_id !== "string" ||
          !event.event_id.startsWith(binding + ":") || seen.has(event.event_id)) throw new Error();
      seen.add(event.event_id);
    }
    deadline.throwIfAborted();
    return raw.trimEnd(); // Preserve event fields verbatim instead of round-tripping large IDs.
  } catch {
    if (deadline.aborted) detail = "cancelled or timed out";
    throw new Error(`local API pull: ${detail}; lease outcome unknown, not retried`);
  }
}
