import type { Config } from "./config.ts";

/** Fall back only when the daemon is unavailable. Never replay a POST directly. */
export async function tryLocalPost(
  cfg: Config,
  operation: "send" | "typing",
  body: object,
  signal: AbortSignal,
): Promise<{ reached: boolean; error?: string }> {
  const base = `http://${cfg.local_api.listen}`;
  try {
    const h = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(3000) });
    await h.body?.cancel();
    if (h.status !== 200) return { reached: false };
  } catch {
    return { reached: false };
  }
  let resp: Response;
  try {
    resp = await fetch(`${base}/v1/${operation}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(cfg.local_api.token ? { Authorization: `Bearer ${cfg.local_api.token}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    // The request may have been sent; do not retry directly.
    return { reached: true, error: `local api ${operation} (outcome unknown, not retried): ${(err as Error).message}` };
  }
  // Only HTTP 200 confirms success (docs/protocol.md).
  // Discarding that response must not delay or overturn the confirmation.
  if (resp.status < 300) {
    void resp.body?.cancel().catch(() => undefined);
    if (resp.status === 200) return { reached: true };
    return { reached: true, error: `local api ${operation} (outcome unknown, not retried): HTTP ${resp.status}` };
  }
  let raw: string;
  try {
    raw = await resp.text();
  } catch {
    return { reached: true, error: `local api ${operation}: HTTP ${resp.status} (response body unavailable, not retried)` };
  }
  try {
    const e = JSON.parse(raw) as { error?: string };
    if (e.error) return { reached: true, error: `${e.error} (HTTP ${resp.status})` };
  } catch {}
  return { reached: true, error: `local api ${operation}: ${resp.status}: ${raw.trim()}` };
}
