/**
 * bun examples/delivery-latency.ts — opt-in, synthetic text only. No network or user config.
 * A fresh temporary CLI inbox (SQLite WAL/FULL) and state directory per case.
 * Time from a prepared response to onQueued (includes parsing and token persistence),
 * then from onQueued to a mock POST (includes claim and HMAC). Dispatch is immediate:
 * no CLI worker scheduling, long-poll wait, network, receiver work or cursor write
 * in these numbers. Compare the same filesystem, Bun version and workload.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInbox } from "../packages/cli/src/sqlite.ts";
import { Store } from "../packages/cli/src/state.ts";
import { deliverNext, IlinkClient, ItemType, Poller } from "../packages/core/src/index.ts";

const warmup = 20;
const samples = 100;
const total = warmup + samples;

function summarize(values: number[]) {
  if (values.length !== samples || values.some((v) => !Number.isFinite(v) || v < 0)) throw new Error("invalid samples");
  values.sort((a, b) => a - b);
  const at = (p: number) => Number(values[Math.ceil(p * samples) - 1]!.toFixed(4));
  return { p50: at(0.5), p95: at(0.95) };
}

async function measure(root: string, changeContext: boolean) {
  const binding = "demo";
  const store = new Store(root, binding);
  const stop = new AbortController();
  const enqueue: number[] = [], dispatch: number[] = [];
  let polls = 0, delivered = 0, readyAt = 0, failed = false;
  const fail = () => { failed = true; stop.abort(); };
  const client = new IlinkClient(
    { base_url: "https://example.invalid", bot_token: "fixture", ilink_bot_id: "demo", ilink_user_id: "owner" },
    { fetch: async () => {
      const id = String(++polls);
      const response = Response.json({ get_updates_buf: id, msgs: [{
        message_id: id, from_user_id: "owner", context_token: changeContext ? id.padStart(8, "0") : "constant",
        item_list: [{ type: ItemType.Text, text_item: { text: "hello" } }],
      }] });
      readyAt = performance.now();
      return response;
    } },
  );
  const inbox = openInbox(join(root, "inbox.sqlite"));
  try {
    const hook = { url: "https://example.invalid", secret: "fixture" };
    const poller = new Poller({
      binding, store, client, inbox, allow: new Set(["owner"]), log: fail,
      media: async () => { throw new Error("unexpected media"); },
      onQueued: async () => {
        const queuedAt = performance.now();
        let postAt = -1;
        const result = await deliverNext(inbox, binding, hook, { fetch: async () => {
          postAt = performance.now();
          return new Response(null, { status: 204 });
        } });
        if (result !== "delivered" || postAt < queuedAt) return fail();
        if (++delivered > warmup) {
          enqueue.push(queuedAt - readyAt);
          dispatch.push(postAt - queuedAt);
        }
      },
      onHealth: (h) => {
        if (!h.ok || delivered !== polls) return fail();
        if (polls >= total) stop.abort();
      },
    });
    await poller.run(AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]));
    const { pending, dead } = inbox.stats(binding);
    if (failed || pending || dead || polls !== total || delivered !== total || await store.loadCursor() !== String(total)) {
      throw new Error("incomplete run");
    }
    return { response_to_queue_ms: summarize(enqueue), queue_to_mock_post_ms: summarize(dispatch) };
  } finally {
    inbox.close();
  }
}

async function run() {
  const root = mkdtempSync(join(tmpdir(), "wx-bench-"));
  try {
    const same_context = await measure(join(root, "same"), false);
    const changed_context = await measure(join(root, "changed"), true);
    return { warmup, samples, same_context, changed_context };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await run()));
  } catch {
    console.error("Delivery benchmark failed; no timings reported.");
    process.exitCode = 1;
  }
}
