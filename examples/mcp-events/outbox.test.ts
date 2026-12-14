import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_SCHEMA, type WxEvent } from "../../packages/core/src/events.ts";
import { MessageOutbox, event, subscriptionId } from "./outbox.ts";

const alice = { principal: "alice", binding: "muse", verifiedUrl: "https://example.invalid/fixture" };
const bob = { ...alice, principal: "bob" };
const source = (time: number, id = "1"): WxEvent => ({
  schema: EVENT_SCHEMA, kind: "message", message_id: id, binding: "muse", event_id: "muse:" + id,
  create_time: Math.floor(time / 1000), text: "sensitive", from_wxid: "sensitive", to_bot_id: "sensitive",
  has_context_token: true, reply_hint: "sensitive", media: [{ type: "image", path: "sensitive", file_name: "sensitive", size: 1 }],
});

test("verified scopes, notification-only payload, durable deduplication and signed retry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "wx-events-"));
  const open = () => new Database(join(directory, "test.sqlite"), { create: true, strict: true });
  let db = open();
  let now = Date.UTC(2026, 1, 1);
  const keys = [randomBytes(32)];
  const id = subscriptionId(alice);
  const connect = () => new MessageOutbox(db, (sub, binding) => sub === id && binding === alice.binding ? keys : null, () => now);
  const attempts: { headers: Record<string, string>; body: string }[] = [];
  const receive = async (_: string, headers: Record<string, string>, body: string) => {
    attempts.push({ headers, body });
    return attempts.length === 1 ? 503 : 204;
  };
  try {
    let q = connect();
    expect(() => q.activate(bob)).toThrow("not authorized");
    expect(() => q.activate({ ...alice, binding: "other" })).toThrow();
    expect(() => q.activate({ ...alice, verifiedUrl: "http://example.invalid" })).toThrow();
    expect(q.activate(alice, 2000)).toEqual({ id, refreshBefore: new Date(now + 2000).toISOString(), cursor: null, truncated: false });
    expect(q.activate(alice).id).toBe(id);
    expect(q.stage(source(now - 1000))).toBe(0);
    const msg = source(now);
    expect(() => q.stage({ ...msg, kind: "alert" })).toThrow();
    expect(q.stage({ ...msg, binding: "other", event_id: "other:1" })).toBe(0);
    expect(q.stage(msg)).toBe(1);
    expect(await q.deliverNext(receive)).toBe("retry");
    db.close();
    db = open();
    q = connect();
    expect(q.stage(msg)).toBe(0);
    expect(await q.deliverNext(receive)).toBe("idle");
    now += 1000;
    keys.unshift(randomBytes(32));
    expect(await q.deliverNext(receive)).toBe("received");
    expect(q.stage(msg)).toBe(0);
    expect(await q.deliverNext(receive)).toBe("idle");
    expect(attempts).toHaveLength(2);
    const [first, last] = [attempts[0]!, attempts[1]!];
    expect(last.body).toBe(first.body);
    expect(last.headers["webhook-timestamp"]).not.toBe(first.headers["webhook-timestamp"]);
    expect(last.headers["X-MCP-Subscription-Id"]).toBe(id);
    const payload = JSON.parse(last.body);
    expect(payload).toEqual({
      name: event.name, eventId: last.headers["webhook-id"], cursor: null,
      timestamp: new Date(msg.create_time * 1000).toISOString(), data: { received: true },
    });
    const signatures = last.headers["webhook-signature"]!.split(" ");
    expect(signatures).toHaveLength(2);
    for (const [i, key] of keys.entries()) {
      const verify = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      const bytes = new TextEncoder().encode(payload.eventId + "." + last.headers["webhook-timestamp"] + "." + last.body);
      expect(await crypto.subtle.verify("HMAC", verify, Buffer.from(signatures[i]!.slice(3), "base64"), bytes)).toBe(true);
    }
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("isolate grants, stop on expiry, access loss or unsubscribe, and bound retries", async () => {
  using db = new Database(":memory:");
  let now = Date.UTC(2026, 1, 1);
  const key = randomBytes(32);
  const revoked = new Set<string>();
  const q = new MessageOutbox(db, (id) => revoked.has(id) ? null : [key], () => now);
  const a = q.activate(alice);
  const b = q.activate(bob);
  expect(b.id).not.toBe(a.id);
  expect(q.stage(source(now))).toBe(2);
  expect(q.unsubscribe(bob)).toEqual({});
  expect(q.unsubscribe(bob)).toEqual({});
  const calls: string[] = [];
  const transient = async (id: string) => { calls.push(id); return 429; };
  expect(await q.deliverNext(transient)).toBe("retry");
  revoked.add(a.id);
  now += 1000;
  expect(await q.deliverNext(transient)).toBe("revoked");
  expect(calls).toEqual([a.id]);
  revoked.clear();
  q.activate(alice, 2000);
  q.stage(source(now, "2"));
  now += 2000;
  expect(await q.deliverNext(transient)).toBe("idle");
  q.activate(alice);
  for (const code of [410, 413]) {
    expect(q.stage(source(now, String(code)))).toBe(1);
    expect(await q.deliverNext(async () => code)).toBe("stopped");
  }
  q.stage(source(now, "3"));
  expect(await q.deliverNext(async () => { throw Error("timeout"); })).toBe("retry");
  now += 1000;
  expect(await q.deliverNext(transient)).toBe("retry");
  now += 1000;
  expect(await q.deliverNext(transient)).toBe("idle");
  now += 1000;
  expect(await q.deliverNext(transient)).toBe("stopped");
  now += 60_000;
  expect(await q.deliverNext(transient)).toBe("idle");
  expect(calls).toEqual([a.id, a.id, a.id]);
});

test("late delivery results cannot resurrect unsubscribed jobs; vault errors fail closed", async () => {
  using db = new Database(":memory:");
  const key = randomBytes(32);
  let now = Date.UTC(2026, 1, 1);
  let unavailable = true;
  const q = new MessageOutbox(db, () => {
    if (unavailable) throw new Error("vault unavailable");
    return [key];
  }, () => now);
  expect(() => q.activate(alice)).toThrow("vault unavailable");
  unavailable = false;
  q.activate(alice);
  expect(q.stage(source(now))).toBe(1);
  unavailable = true;
  await expect(q.deliverNext(async () => 200)).rejects.toThrow("vault unavailable");
  unavailable = false;
  const gate = Promise.withResolvers<number>();
  const inFlight = q.deliverNext(() => gate.promise);
  q.unsubscribe(alice);
  now += 1000;
  q.activate(alice);
  gate.resolve(500);
  await inFlight;
  now += 60_000;
  expect(await q.deliverNext(async () => 200)).toBe("idle");
  expect(q.stage(source(now - 61_000))).toBe(0);
  expect(() => q.activate(alice, 0)).toThrow("invalid TTL");
});
