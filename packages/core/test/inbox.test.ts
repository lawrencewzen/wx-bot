import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox, pullResponseBody, pullScope } from "../src/inbox.ts";
import { memorySql } from "./helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);

function make() {
  let t = 1_760_000_000_000;
  const clock = { now: () => t, add: (ms: number) => (t += ms) };
  return { inbox: new Inbox(memorySql(), clock.now), clock };
}

test("add deduplicates", () => {
  const { inbox } = make();
  expect(inbox.add("a", "a:1", enc('{"n":1}'))).toBe(true);
  expect(inbox.add("a", "a:1", enc('{"n":2}'))).toBe(false);
  const evs = inbox.claim(["a"], 10, 60_000);
  expect(evs.length).toBe(1);
  expect(new TextDecoder().decode(evs[0]!.payload)).toBe('{"n":1}');
});

test("claim, lease, ack, lease expiry", () => {
  const { inbox, clock } = make();
  for (const id of ["a:1", "a:2", "b:1"]) inbox.add(id[0]!, id, enc("{}"));
  const evs = inbox.claim(["a"], 10, 60_000);
  expect(evs.map((e) => e.eventId)).toEqual(["a:1", "a:2"]);
  expect(evs[0]!.attempts).toBe(1);
  expect(inbox.count(["a"])).toBe(0);
  expect(inbox.ack([], ["a:1"])).toBe(1);
  expect(inbox.ack([], ["a:1"])).toBe(0);
  clock.add(120_000);
  const again = inbox.claim(["a"], 10, 60_000);
  expect(again.map((e) => e.eventId)).toEqual(["a:2"]);
  expect(again[0]!.attempts).toBe(2);
  expect(inbox.stats("a")).toEqual({ pending: 1, dead: 0 });
});

test("ack restricted to bindings", () => {
  const { inbox } = make();
  inbox.add("a", "a:1", enc("{}"));
  expect(inbox.ack(["b"], ["a:1"])).toBe(0);
});

test("retry and dead", () => {
  const { inbox, clock } = make();
  inbox.add("a", "a:1", enc("{}"));
  inbox.add("a", "a:2", enc("{}"));
  inbox.claim(["a"], 2, 60_000);
  inbox.retry("a:1", "boom", clock.now() + 10_000);
  inbox.dead("a:2", "bad request");
  expect(inbox.count(["a"])).toBe(0);
  expect(inbox.nextReadyAt(["a"])).toBe(clock.now() + 10_000);
  clock.add(11_000);
  const evs = inbox.claim(["a"], 10, 60_000);
  expect(evs.map((e) => [e.eventId, e.lastError])).toEqual([["a:1", "boom"]]);
  expect(inbox.stats("a")).toEqual({ pending: 1, dead: 1 });
});

test("requeueDead makes a dead event claimable again", () => {
  const { inbox } = make();
  inbox.add("a", "a:1", enc("{}"));
  inbox.claim(["a"], 1, 60_000);
  inbox.dead("a:1", "bad request");
  expect(inbox.claim(["a"], 10, 60_000)).toEqual([]);
  expect(inbox.requeueDead([])).toBe(1);
  const evs = inbox.claim(["a"], 10, 60_000);
  expect(evs.map((e) => [e.eventId, e.attempts, e.lastError])).toEqual([["a:1", 1, "bad request"]]);
  expect(inbox.stats("a")).toEqual({ pending: 1, dead: 0 });
});

test("requeueDead only moves the given event ids", () => {
  const { inbox } = make();
  inbox.add("a", "a:1", enc("{}"));
  inbox.add("a", "a:2", enc("{}"));
  inbox.claim(["a"], 2, 60_000);
  inbox.dead("a:1", "x");
  inbox.dead("a:2", "y");
  expect(inbox.requeueDead([], ["a:1"])).toBe(1);
  expect(inbox.claim(["a"], 10, 60_000).map((e) => e.eventId)).toEqual(["a:1"]);
  expect(inbox.stats("a")).toEqual({ pending: 1, dead: 1 });
});

test("requeueDead leaves non-dead events alone", () => {
  const { inbox } = make();
  inbox.add("a", "a:pending", enc("{}"));
  inbox.add("a", "a:done", enc("{}"));
  inbox.add("a", "a:dead", enc("{}"));
  expect(inbox.ack([], ["a:done"])).toBe(1);
  inbox.claim(["a"], 10, 60_000);
  inbox.dead("a:dead", "nope");
  expect(inbox.requeueDead([], ["a:pending", "a:done", "a:dead", "a:missing"])).toBe(1);
  expect(inbox.stats("a")).toEqual({ pending: 2, dead: 0 });
  expect(inbox.ack([], ["a:done"])).toBe(0);
});

test("requeueDead filters by binding", () => {
  const { inbox } = make();
  inbox.add("a", "a:1", enc("{}"));
  inbox.add("b", "b:1", enc("{}"));
  inbox.claim(["a", "b"], 2, 60_000);
  inbox.dead("a:1", "x");
  inbox.dead("b:1", "x");
  expect(inbox.requeueDead(["b"])).toBe(1);
  expect(inbox.stats("a")).toEqual({ pending: 0, dead: 1 });
  expect(inbox.stats("b")).toEqual({ pending: 1, dead: 0 });
  expect(inbox.requeueDead(["b"], ["a:1"])).toBe(0);
  expect(inbox.requeueDead(["a", "b"])).toBe(1);
  expect(inbox.stats("a")).toEqual({ pending: 1, dead: 0 });
});

test("prune", () => {
  const { inbox, clock } = make();
  inbox.add("a", "a:old-pending", enc("{}"));
  inbox.add("a", "a:old-done", enc("{}"));
  inbox.ack([], ["a:old-done"]);
  clock.add(8 * 86_400_000);
  inbox.add("a", "a:new", enc("{}"));
  expect(inbox.prune(7 * 86_400_000)).toEqual({ expired: 1, deleted: 1 });
  expect(inbox.stats("a")).toEqual({ pending: 1, dead: 1 });
});

test("two handles on one file share the queue", () => {
  const path = join(mkdtempSync(join(tmpdir(), "inbox-")), "inbox.db");
  const a = new Inbox(memorySql(path));
  const b = new Inbox(memorySql(path));
  a.add("x", "x:1", enc("{}"));
  expect(b.claim(["x"], 1, 60_000).length).toBe(1);
  expect(a.claim(["x"], 1, 60_000).length).toBe(0);
});

test("pull helpers", () => {
  expect(() => pullScope([], "")).toThrow("pull");
  expect(pullScope(["a", "b"], "")).toEqual(["a", "b"]);
  expect(() => pullScope(["a"], "w")).toThrow("does not use pull");
  const { inbox } = make();
  inbox.add("a", "a:1", enc('{"event_id":"a:1"}\n'));
  expect(pullResponseBody(inbox.claim(["a"], 5, 1000))).toBe('{"events":[{"event_id":"a:1"}]}');
  expect(pullResponseBody([])).toBe('{"events":[]}');
});

test("renewable pull fences each claim, including across restarts and legacy redelivery", () => {
  const path = join(mkdtempSync(join(tmpdir(), "lease-")), "inbox.db");
  let now = 1_000_000;
  const a = new Inbox(memorySql(path), () => now);
  for (const id of ["a:1", "b:1"]) a.add(id[0]!, id, enc("{}"));
  const [first, second] = a.claim(["a", "b"], 2, 60_000, true);
  const old = first!.leaseToken!;
  expect(old).toBeTruthy();
  expect(second!.leaseToken).toBe(old);
  const b = new Inbox(memorySql(path), () => now);
  now += 30_000;
  const ids = ["a:1", "b:1"];
  expect(b.renew(["a"], ids, old, 60_000)).toBe(1);
  expect(b.renew(["a"], ids, old, 1000)).toBe(1); // cannot shorten
  expect(b.ack([], ids)).toBe(0);
  b.retry("a:1", "late worker", now);
  b.dead("a:1", "late worker");
  now += 30_000;
  expect(a.renew(["b"], ids, old, 60_000)).toBe(0);
  expect(b.ack(["b"], ids, old)).toBe(0);
  const next = b.claim(["a", "b"], 2, 60_000, true);
  expect(next.map((e) => e.eventId)).toEqual(["b:1"]);
  expect(next[0]!.leaseToken).not.toBe(old);
  expect(a.ack(["b"], ids, old)).toBe(0);
  expect(a.renew(["b"], ids, old, 60_000)).toBe(0);
  expect(a.ack(["b"], ids, next[0]!.leaseToken)).toBe(1);
  now += 30_000;
  const legacy = b.claim(["a"], 1, 60_000);
  expect(legacy[0]!.leaseToken).toBeUndefined();
  expect(a.ack(["a"], ids, old)).toBe(0);
  expect(a.ack(["a"], ids)).toBe(1);
});

test("retention removes owners without retaining a token on a requeued event", () => {
  const db = memorySql();
  let now = 10_000;
  const a = new Inbox(db, () => now);
  a.add("a", "a:1", enc("{}"));
  const token = a.claim(["a"], 1, 1000, true)[0]!.leaseToken!;
  now += 2000;
  expect(a.prune(1500)).toEqual({ expired: 1, deleted: 0 });
  expect(db.all("SELECT seq FROM pull_leases")).toEqual([]);
  expect(a.requeueDead(["a"])).toBe(1);
  a.claim(["a"], 1, 1000);
  expect(a.renew(["a"], ["a:1"], token, 10_000)).toBe(0);
  expect(a.ack(["a"], ["a:1"])).toBe(1);
});

test("renew and ack a full batch within the Durable Object SQL parameter limit", () => {
  const db = memorySql();
  const run = db.run;
  db.run = (sql, ...params) => {
    if (params.length > 100) throw new Error("too many SQL parameters");
    return run(sql, ...params);
  };
  const a = new Inbox(db, () => 1_000_000);
  const ids = Array.from({ length: 100 }, (_, i) => "a:" + i);
  for (const id of ids) a.add("a", id, enc("{}"));
  const token = a.claim(["a"], 100, 60_000, true)[0]!.leaseToken!;
  expect(a.renew(["a"], [...ids.slice(0, 99), ids[0]!], token, 60_000)).toBe(99);
  expect(a.renew(["a"], ids, token, 60_000)).toBe(100);
  expect(a.ack(["a"], ids, token)).toBe(100);
});
