// Opt-in example, NOT an MCP endpoint or an HTTP client. See README for the host contract.
import type { Database } from "bun:sqlite";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { EVENT_SCHEMA, type WxEvent } from "../../packages/core/src/events.ts";

export const event = {
  name: "wechat.message.received",
  description: "A new message arrived on this WeChat binding. Notification only; no message content.",
  delivery: ["webhook"],
  inputSchema: {
    type: "object", required: ["binding"], additionalProperties: false,
    properties: { binding: { type: "string", pattern: "^[a-z0-9_-]{1,32}$" } },
  },
  payloadSchema: {
    type: "object", required: ["received"], additionalProperties: false,
    properties: { received: { type: "boolean" } },
  },
} as const;

const day = 86_400_000;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

// The host authenticates the principal and verifies the callback before activation.
// Only this opaque id, not the URL or principal, goes into the outbox.
export type Scope = { principal: string; binding: string; verifiedUrl: string };
export function subscriptionId({ principal, binding, verifiedUrl }: Scope) {
  const u = new URL(verifiedUrl);
  if (!principal || !/^[a-z0-9_-]{1,32}$/.test(binding) || u.protocol !== "https:" || u.username || u.password || u.hash) {
    throw new Error("invalid scope");
  }
  return "sub_" + hash(JSON.stringify([principal, u.href, event.name, { binding }]));
}

// Return current (and briefly previous) decoded signing keys only for a still-authorized grant.
// null means revoked; throw for temporary vault failures. Never make network calls in a transaction.
type Grant = (subscription: string, binding: string) => readonly Uint8Array[] | null;
type Post = (subscription: string, headers: Record<string, string>, body: string) => Promise<number>;
type Job = { id: string; sub: string; body: string; tries: number; binding: string };

export class MessageOutbox {
  constructor(private db: Database, private lookup: Grant, private now = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY, binding TEXT NOT NULL, since INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY, sub TEXT NOT NULL, source TEXT NOT NULL, body TEXT NOT NULL,
        occurred INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, due INTEGER, UNIQUE(sub, source)
      );
      CREATE INDEX IF NOT EXISTS age ON notifications(occurred);
      CREATE INDEX IF NOT EXISTS pending ON notifications(due) WHERE due IS NOT NULL;
    `);
  }

  private grant(id: string, binding: string) {
    const keys = this.lookup(id, binding);
    if (keys && (keys.length < 1 || keys.length > 2 || keys.some((k) => k.length < 24 || k.length > 64))) {
      throw new Error("invalid signing keys");
    }
    return keys;
  }

  private remove(id: string) {
    this.db.query("DELETE FROM notifications WHERE sub=?").run(id);
    this.db.query("DELETE FROM subscriptions WHERE id=?").run(id);
  }

  private sweep(now: number) {
    this.db.query("DELETE FROM notifications WHERE sub IN (SELECT id FROM subscriptions WHERE expires<=?)").run(now);
    this.db.query("DELETE FROM subscriptions WHERE expires<=?").run(now);
    this.db.query("DELETE FROM notifications WHERE occurred<?").run(now - 7 * day);
  }

  activate(scope: Scope, ttlMs: number | null = day) {
    const id = subscriptionId(scope);
    const ttl = ttlMs ?? day;
    if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new Error("invalid TTL");
    const granted = this.db.transaction(() => {
      const now = this.now(), expires = now + Math.min(ttl, day);
      this.sweep(now);
      if (!this.grant(id, scope.binding)) { this.remove(id); return null; }
      this.db.query(`INSERT INTO subscriptions VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET expires=excluded.expires`).run(id, scope.binding, now, expires);
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
    }).immediate();
    if (!granted) throw new Error("not authorized");
    return granted;
  }

  unsubscribe(scope: Scope) {
    this.db.transaction(() => this.remove(subscriptionId(scope))).immediate();
    return {};
  }

  // Accept only trusted, already authenticated wx-bot events, never raw user input.
  // Caller owns the source ack. A zero count can also mean no eligible subscriptions.
  stage(e: WxEvent) {
    const occurred = e.create_time * 1000;
    if (e.schema !== EVENT_SCHEMA || e.kind !== "message" || typeof e.message_id !== "string" || !/^\d+$/.test(e.message_id) ||
      e.event_id !== e.binding + ":" + e.message_id || !Number.isSafeInteger(e.create_time) || occurred <= 0) {
      throw new Error("not a supported message");
    }
    return this.db.transaction(() => {
      const now = this.now();
      this.sweep(now);
      if (occurred < now - 7 * day || occurred > now) throw new Error("outside notification window");
      const subs = this.db.query<{ id: string }, [string, number]>(
        "SELECT id FROM subscriptions WHERE binding=? AND since<=?",
      ).all(e.binding, occurred);
      let inserted = 0;
      for (const { id } of subs) {
        if (!this.grant(id, e.binding)) { this.remove(id); continue; }
        const eventId = "evt_" + randomUUID();
        const body = JSON.stringify({
          eventId, name: event.name, timestamp: new Date(occurred).toISOString(), data: { received: true }, cursor: null,
        });
        inserted += this.db.query(`INSERT INTO notifications(id,sub,source,body,occurred,due)
          VALUES(?,?,?,?,?,?) ON CONFLICT(sub,source) DO NOTHING`).run(eventId, id, hash(e.event_id), body, occurred, now).changes;
      }
      return inserted;
    }).immediate();
  }

  // One dispatcher. Reserve before sending; after a crash the same body becomes eligible again.
  async deliverNext(post: Post) {
    const job = this.db.transaction(() => {
      const now = this.now();
      this.sweep(now);
      const row = this.db.query<Job, [number]>(`
        SELECT n.id, n.sub, n.body, n.tries, s.binding FROM notifications n
        JOIN subscriptions s ON s.id=n.sub WHERE n.due<=? ORDER BY n.due, n.rowid LIMIT 1`).get(now);
      if (!row) return null;
      const keys = this.grant(row.sub, row.binding);
      if (!keys) { this.remove(row.sub); return "revoked"; }
      const stamp = String(Math.floor(now / 1000));
      const signature = keys.map((key) => "v1," + createHmac("sha256", key)
        .update(row.id + "." + stamp + "." + row.body).digest("base64")).join(" ");
      const headers = {
        "Content-Type": "application/json", "webhook-id": row.id, "webhook-timestamp": stamp,
        "webhook-signature": signature, "X-MCP-Subscription-Id": row.sub,
      };
      this.db.query("UPDATE notifications SET tries=tries+1, due=? WHERE id=?")
        .run(row.tries < 2 ? now + 60_000 : null, row.id);
      return { ...row, headers };
    }).immediate();
    if (!job) return "idle";
    if (job === "revoked") return job;
    let status: number;
    try { status = await post(job.sub, job.headers, job.body); }
    catch { status = 0; }
    const retry = (status === 0 || status === 429 || status >= 500) && job.tries < 2;
    const due = retry ? this.now() + 1000 * 2 ** job.tries : null;
    // A late result cannot reinsert a cancelled delivery or overwrite a later attempt.
    this.db.query("UPDATE notifications SET due=? WHERE id=? AND tries=?").run(due, job.id, job.tries + 1);
    return retry ? "retry" : status >= 200 && status < 300 ? "received" : "stopped";
  }
}
