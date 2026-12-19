import { afterEach, expect, test } from "bun:test";
import { IlinkClient, type FetchLike } from "../src/client.ts";
import { encryptAes128Ecb, toHex } from "../src/crypto.ts";
import type { MediaSink, WxEvent } from "../src/events.ts";
import { Inbox } from "../src/inbox.ts";
import { MAX_POLL_TIMEOUT_MS, Poller, type PollerStore, type PollHealth } from "../src/poller.ts";
import { ItemType, type GetUpdatesResponse } from "../src/types.ts";
import { memorySql, serve, until } from "./helpers.ts";

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((s) => s()));

/** Fake iLink that replays scripted getupdates bodies (raw JSON strings). */
function fakeIlink(bodies: string[]) {
  const requests: { headers: Headers; body: string }[] = [];
  let i = 0;
  const srv = serve(async (req) => {
    requests.push({ headers: req.headers, body: await req.text() });
    if (i < bodies.length) return new Response(bodies[i++]);
    await Bun.sleep(30);
    return Response.json({});
  });
  stops.push(srv.stop);
  return { url: srv.url, requests };
}

function memStore() {
  const s = { cursor: "", tokens: {} as Record<string, string>, expired: false };
  const store: PollerStore = {
    loadCursor: async () => s.cursor,
    saveCursor: async (c) => void (s.cursor = c),
    saveTokens: async (t) => void (s.tokens = { ...t }),
    markExpired: async () => void (s.expired = true),
  };
  return { s, store };
}

const memSink = (): MediaSink & { files: Map<string, Uint8Array> } => {
  const files = new Map<string, Uint8Array>();
  const sink = (async (m) => {
    const path = `/media/${m.binding}/${m.messageId}_${m.fileName}`;
    files.set(path, m.data);
    return { path };
  }) as MediaSink & { files: Map<string, Uint8Array> };
  sink.files = files;
  return sink;
};

function setup(bodies: string[], opts: Partial<{ allow: string[]; extra?: Record<string, unknown> }> = {}) {
  const il = fakeIlink(bodies);
  const client = new IlinkClient({ bot_token: "bot-secret", base_url: il.url, ilink_bot_id: "bot@im.bot", ilink_user_id: "wxid_owner" });
  const inbox = new Inbox(memorySql());
  const { s, store } = memStore();
  const sink = memSink();
  const health: PollHealth[] = [];
  const poller = new Poller({
    binding: "xiaox",
    client,
    store,
    inbox,
    media: sink,
    allow: new Set(opts.allow ?? ["wxid_owner"]),
    pollTimeoutMs: 200,
    retryDelayMs: 10,
    backoffDelayMs: 20,
    onHealth: (h) => health.push(h),
    ...opts.extra,
  } as ConstructorParameters<typeof Poller>[0]);
  const ctl = new AbortController();
  const done = poller.run(ctl.signal);
  const events = () =>
    inbox.claim(["xiaox"], 100, 3_600_000).map((e) => JSON.parse(new TextDecoder().decode(e.payload)) as WxEvent);
  return { il, client, inbox, s, sink, ctl, done, events, health };
}

test("queues allowed messages with media, skips strangers, saves cursor and tokens", async () => {
  const key = crypto.getRandomValues(new Uint8Array(16));
  const plain = new TextEncoder().encode("fake-jpeg-bytes");
  const cdn = serve(() => new Response(encryptAes128Ecb(plain, key)));
  stops.push(cdn.stop);
  const body = JSON.stringify({
    get_updates_buf: "cursor-42",
    msgs: [
      {
        message_id: 1001,
        from_user_id: "wxid_owner",
        to_user_id: "bot@im.bot",
        create_time_ms: 1760000000000,
        context_token: "ctx-owner",
        item_list: [
          { type: ItemType.Text, text_item: { text: "hello" } },
          { type: ItemType.Voice, voice_item: { media: {}, text: "transcribed speech" } },
          { type: ItemType.Image, image_item: { aeskey: toHex(key), media: { full_url: cdn.url, encrypt_type: 1 } } },
        ],
      },
      { message_id: 1002, from_user_id: "wxid_stranger", context_token: "ctx-x", item_list: [{ type: 1, text_item: { text: "nope" } }] },
    ],
  }).replace('"message_id":1001', '"message_id":7514704890273826440');
  const t = setup([body]);
  await until(() => t.s.cursor === "cursor-42", 3000, "cursor");
  t.ctl.abort();
  expect(await t.done).toBe("stopped");

  const evs = t.events();
  expect(evs.length).toBe(1);
  const e = evs[0]!;
  expect(e.event_id).toBe("xiaox:7514704890273826440");
  expect(e.message_id).toBe("7514704890273826440");
  expect(e.schema).toBe("wxbot.event.v1");
  expect([e.text, e.voice_text, e.create_time, e.has_context_token]).toEqual(["hello", "transcribed speech", 1760000000, true]);
  expect(e.media.length).toBe(1);
  expect(e.media[0]!.type).toBe("image");
  expect(new TextDecoder().decode(t.sink.files.get(e.media[0]!.path))).toBe("fake-jpeg-bytes");
  expect(Object.keys(e)).toEqual([
    "schema", "event_id", "binding", "kind", "message_id", "from_wxid", "to_bot_id", "create_time",
    "text", "voice_text", "media", "has_context_token", "reply_hint",
  ]);
  expect(t.s.tokens).toEqual({ "wxid_owner": "ctx-owner" });
  const h = t.il.requests[0]!.headers;
  expect([h.get("Authorization"), h.get("AuthorizationType")]).toEqual(["Bearer bot-secret", "ilink_bot_token"]);
});

test("business error keeps cursor; replay delivers once", async () => {
  const msg = { message_id: 11, from_user_id: "wxid_owner", item_list: [{ type: 1, text_item: { text: "x" } }] };
  const t = setup([
    JSON.stringify({ ret: -1, get_updates_buf: "bad", msgs: [msg] }),
    JSON.stringify({ get_updates_buf: "c1", msgs: [msg] }),
    JSON.stringify({ get_updates_buf: "c2", msgs: [msg] }),
  ]);
  await until(() => t.s.cursor === "c2", 3000, "cursor c2");
  t.ctl.abort();
  await t.done;
  expect(t.events().length).toBe(1);
  expect(JSON.parse(t.il.requests[1]!.body).get_updates_buf).toBe("");
  expect(JSON.parse(t.il.requests[2]!.body).get_updates_buf).toBe("c1");
  expect(t.health.slice(0, 3)).toEqual([{ ok: false, error: "getupdates ret=-1 errcode=0" }, { ok: true }, { ok: true }]);
});

test("malformed getupdates batches retry from the last good cursor without partial delivery", async () => {
  const malformed = [
    "null", "[]", "\"bad\"",
    '{"get_updates_buf":"lost","msgs":{}}',
    '{"get_updates_buf":"lost","msgs":"bad"}',
    '{"get_updates_buf":"lost","msgs":[{"message_id":9,"from_user_id":"wxid_owner","context_token":"bad"},null]}',
    '{"msgs":[{"message_id":9,"from_user_id":"wxid_owner","item_list":{}}]}',
    '{"msgs":[{"message_id":9,"from_user_id":"wxid_owner","item_list":[null]}]}',
    '{"get_updates_buf":{}}',
  ];
  const t = setup([
    '{"get_updates_buf":"saved","msgs":[{"from_user_id":"stranger","item_list":{}}]}',
    ...malformed,
    '{"get_updates_buf":"next","msgs":[{"message_id":10,"from_user_id":"wxid_owner"}]}',
    '{"errcode":-14,"msgs":[null]}',
  ]);
  expect(await t.done).toBe("expired");
  expect(t.il.requests.map((r) => JSON.parse(r.body).get_updates_buf)).toEqual([
    "", ...malformed.map(() => "saved"), "saved", "next",
  ]);
  expect(t.health).toEqual([
    { ok: true }, ...malformed.map(() => ({ ok: false, error: "getupdates: invalid response" })), { ok: true },
  ]);
  expect(t.events().map((e) => e.event_id)).toEqual(["xiaox:10"]);
  expect(t.s.tokens).toEqual({});
  expect(t.s.cursor).toBe("next");
});

test("a malformed message list cannot mask an expired session or business error", async () => {
  const t = setup(['{"ret":2,"msgs":{}}', '{"ret":-14,"msgs":{}}']);
  expect(await t.done).toBe("expired");
  expect(t.health).toEqual([{ ok: false, error: "getupdates ret=2 errcode=0" }]);
  expect(t.s.expired).toBe(true);
  expect(t.il.requests).toHaveLength(2);
});

test("transport errors are reported as unhealthy until a poll succeeds", async () => {
  const t = setup([]);
  await until(() => t.health.some((h) => h.ok), 3000, "first ok");
  t.ctl.abort();
  await t.done;
  const c = new IlinkClient({ bot_token: "x", base_url: "http://127.0.0.1:1", ilink_bot_id: "b", ilink_user_id: "u" });
  const health: PollHealth[] = [];
  const ctl = new AbortController();
  const p = new Poller({
    binding: "x", client: c, store: memStore().store, inbox: t.inbox, media: memSink(), allow: new Set(),
    pollTimeoutMs: 200, retryDelayMs: 10, backoffDelayMs: 10, onHealth: (h) => health.push(h),
  });
  const done = p.run(ctl.signal);
  await until(() => health.length >= 2, 3000, "two failures");
  ctl.abort();
  await done;
  expect(health.every((h) => !h.ok && h.error.length > 0)).toBe(true);
});

test("-14 marks expired and stops", async () => {
  const t = setup([JSON.stringify({ errcode: -14, get_updates_buf: "x" })]);
  expect(await t.done).toBe("expired");
  expect(t.s.expired).toBe(true);
  expect(t.s.cursor).toBe("");
});

test("queue failure keeps cursor", async () => {
  const t = setup([JSON.stringify({ get_updates_buf: "must-not-save", msgs: [{ message_id: 31, from_user_id: "wxid_owner" }] })]);
  (t.inbox as unknown as { add: () => never }).add = () => {
    throw new Error("disk full");
  };
  await Bun.sleep(300);
  t.ctl.abort();
  await t.done;
  expect(t.s.cursor).toBe("");
  expect(t.health[0]).toEqual({ ok: false, error: "queue message: disk full" });
});

test("retry a failed checkpoint without fetching or queueing the batch again", async () => {
  const { s, store } = memStore();
  s.cursor = "saved";
  const attempts: string[] = [];
  const queued: string[] = [];
  store.saveCursor = async (c) => {
    attempts.push(c);
    if (attempts.length === 1) throw new Error("disk full");
    s.cursor = c;
  };
  const batch = JSON.stringify({ get_updates_buf: "next", msgs: [{ message_id: 42, from_user_id: "wxid_owner" }] });
  const t = setup([batch, '{"errcode":-14}'], { extra: { store, onQueued: (ev: WxEvent) => void queued.push(ev.event_id) } });
  expect(await t.done).toBe("expired");
  expect(attempts).toEqual(["next", "next"]);
  expect(s.cursor).toBe("next");
  expect(t.il.requests.map((r) => JSON.parse(r.body).get_updates_buf)).toEqual(["saved", "next"]);
  expect(t.health).toEqual([{ ok: false, error: "save cursor failed; check state storage" }, { ok: true }]);
  expect(queued).toEqual(["xiaox:42"]);
  expect(t.events()).toHaveLength(1);
});

test("abort interrupts a cursor retry and leaves the old checkpoint intact", async () => {
  const { s, store } = memStore();
  s.cursor = "saved";
  let writes = 0;
  store.saveCursor = async () => {
    writes++;
    throw new Error("disk full");
  };
  const t = setup(['{"get_updates_buf":"next"}', '{"errcode":-14}'], { extra: { store, retryDelayMs: 60_000 } });
  await until(() => writes > 0, 3000, "failed write");
  t.ctl.abort();
  expect(await t.done).toBe("stopped");
  expect(writes).toBe(1);
  expect(s.cursor).toBe("saved");
  expect(t.il.requests).toHaveLength(1);
  expect(t.health).toEqual([{ ok: false, error: "save cursor failed; check state storage" }]);
});

test("onQueued fires once for a new event and swallows callback errors", async () => {
  const msg = { message_id: 41, from_user_id: "wxid_owner", create_time_ms: 1760000000000, item_list: [{ type: 1, text_item: { text: "hi" } }] };
  const queued: WxEvent[] = [];
  const logs: [string, string][] = [];
  const il = fakeIlink([
    JSON.stringify({ get_updates_buf: "c1", msgs: [msg] }),
    JSON.stringify({ get_updates_buf: "c2", msgs: [msg] }),
  ]);
  const client = new IlinkClient({ bot_token: "bot-secret", base_url: il.url, ilink_bot_id: "bot@im.bot", ilink_user_id: "wxid_owner" });
  const inbox = new Inbox(memorySql());
  const { s, store } = memStore();
  const poller = new Poller({
    binding: "xiaox",
    client,
    store,
    inbox,
    media: memSink(),
    allow: new Set(["wxid_owner"]),
    pollTimeoutMs: 200,
    retryDelayMs: 10,
    backoffDelayMs: 20,
    log: (level, msg) => logs.push([level, msg]),
    onQueued: (ev) => {
      queued.push(ev);
      throw new Error("disk full");
    },
  });
  const ctl = new AbortController();
  const done = poller.run(ctl.signal);
  await until(() => s.cursor === "c2", 3000, "cursor c2");
  ctl.abort();
  await done;
  expect(queued.length).toBe(1);
  expect(queued[0]!.event_id).toBe("xiaox:41");
  expect(queued[0]!.kind).toBe("message");
  expect(logs.some(([level, msg]) => level === "warn" && msg.includes("onQueued") && msg.includes("disk full"))).toBe(true);
  const events = inbox.claim(["xiaox"], 100, 3_600_000).map((e) => JSON.parse(new TextDecoder().decode(e.payload)) as WxEvent);
  expect(events.length).toBe(1);
});

test("a transient cursor read error cannot start a poll from the beginning", async () => {
  const { store } = memStore();
  let reads = 0;
  store.loadCursor = async () => {
    if (++reads < 4) throw new Error("private storage detail");
    return "saved";
  };
  const t = setup(['{"get_updates_buf":"next"}', '{"ret":-14}'], { extra: { store } });
  expect(await t.done).toBe("expired");
  expect(reads).toBe(4);
  expect(t.il.requests.map((r) => JSON.parse(r.body).get_updates_buf)).toEqual(["saved", "next"]);
  expect(t.health).toEqual([
    ...Array(3).fill({ ok: false, error: "load cursor failed; check state storage" }), { ok: true },
  ]);
});

test("stopping a cursor read retry never starts a new poll", async () => {
  const { store } = memStore();
  let reads = 0;
  store.loadCursor = async () => { reads++; throw new Error("unavailable"); };
  const t = setup(['{"ret":-14}'], { extra: { store, retryDelayMs: 60_000 } });
  await until(() => t.health.length > 0 || t.il.requests.length > 0, 1000, "first attempt");
  t.ctl.abort();
  expect(await t.done).toBe("stopped");
  expect(reads).toBe(1);
  expect(t.il.requests).toHaveLength(0);
});

test("cursor retry respects the poll deadline and does not overwrite the checkpoint", async () => {
  const { store } = memStore();
  let writes = 0;
  store.loadCursor = async () => { throw new Error("unavailable"); };
  store.saveCursor = async () => { writes++; };
  const il = fakeIlink(['{"ret":-14}']);
  const client = new IlinkClient({ bot_token: "x", base_url: il.url, ilink_bot_id: "b", ilink_user_id: "u" });
  const poller = new Poller({
    binding: "b", client, store, inbox: new Inbox(memorySql()), media: memSink(), allow: new Set(),
    retryDelayMs: 90_000,
  });
  expect(await poller.run(undefined, Date.now() + 60_000)).toBe("deadline");
  expect(il.requests).toHaveLength(0);
  expect(writes).toBe(0);
});

test("non-owner senders are not queued even if forwardUnallowed is true", async () => {
  const body = JSON.stringify({
    get_updates_buf: "c-drop",
    msgs: [
      {
        message_id: 77,
        from_user_id: "wxid_stranger",
        context_token: "ctx-x",
        item_list: [{ type: 1, text_item: { text: "nope" } }],
      },
    ],
  });
  const logs: [string, string][] = [];
  const t = setup([body], { extra: { forwardUnallowed: true, log: (level: string, msg: string) => logs.push([level, msg]) } });
  await until(() => t.s.cursor === "c-drop", 3000, "cursor");
  t.ctl.abort();
  await t.done;
  expect(t.events().length).toBe(0);
  expect(t.s.tokens).toEqual({});
  expect(logs.some(([, msg]) => msg.includes("unallowed sender wxid_stranger"))).toBe(true);
});

test("server longpolling_timeout_ms is capped; a normal value is kept", async () => {
  const bodies = [
    JSON.stringify({ get_updates_buf: "c1", longpolling_timeout_ms: 9_999_999 }),
    JSON.stringify({ get_updates_buf: "c2", longpolling_timeout_ms: 9_999_999 }),
    JSON.stringify({ get_updates_buf: "c3", longpolling_timeout_ms: 35_000 }),
    JSON.stringify({ get_updates_buf: "c4", longpolling_timeout_ms: 50_000 }),
    JSON.stringify({ get_updates_buf: "c5", longpolling_timeout_ms: 0 }),
    JSON.stringify({ get_updates_buf: "c6" }),
  ];
  const il = fakeIlink(bodies);
  const client = new IlinkClient({ bot_token: "bot-secret", base_url: il.url, ilink_bot_id: "bot@im.bot", ilink_user_id: "wxid_owner" });
  const seen: number[] = [];
  const orig = client.getUpdates.bind(client);
  client.getUpdates = (cursor, timeoutMs, signal) => {
    seen.push(timeoutMs);
    return orig(cursor, timeoutMs, signal);
  };
  const logs: string[] = [];
  const { s, store } = memStore();
  const poller = new Poller({
    binding: "xiaox",
    client,
    store,
    inbox: new Inbox(memorySql()),
    media: memSink(),
    allow: new Set(["wxid_owner"]),
    pollTimeoutMs: 200,
    retryDelayMs: 10,
    backoffDelayMs: 20,
    log: (_level, msg) => logs.push(msg),
  });
  const ctl = new AbortController();
  const done = poller.run(ctl.signal);
  await until(() => s.cursor === "c6", 3000, "cursor c6");
  ctl.abort();
  expect(await done).toBe("stopped");
  expect(seen.slice(0, 6)).toEqual([200, MAX_POLL_TIMEOUT_MS, MAX_POLL_TIMEOUT_MS, 35_000, 50_000, 50_000]);
  expect(logs.filter((m) => m.includes("capped"))).toEqual([
    `longpolling_timeout_ms 9999999 capped at ${MAX_POLL_TIMEOUT_MS}`,
  ]);
});

test("a configured poll timeout above the cap still polls", async () => {
  const il = fakeIlink([JSON.stringify({ get_updates_buf: "c1" })]);
  const client = new IlinkClient({ bot_token: "bot-secret", base_url: il.url, ilink_bot_id: "bot@im.bot", ilink_user_id: "wxid_owner" });
  const seen: number[] = [];
  const orig = client.getUpdates.bind(client);
  client.getUpdates = (cursor, timeoutMs, signal) => {
    seen.push(timeoutMs);
    return orig(cursor, timeoutMs, signal);
  };
  const { s, store } = memStore();
  const poller = new Poller({
    binding: "xiaox",
    client,
    store,
    inbox: new Inbox(memorySql()),
    media: memSink(),
    allow: new Set(),
    pollTimeoutMs: 9_999_999,
  });
  const ctl = new AbortController();
  const done = poller.run(ctl.signal, Date.now() + 4 * 60_000);
  await until(() => s.cursor === "c1", 3000, "cursor");
  ctl.abort();
  expect(await done).toBe("stopped");
  expect(seen[0]).toBe(MAX_POLL_TIMEOUT_MS);
});

test("a hung getupdates is logged and the next poll runs", async () => {
  let calls = 0;
  const fetch: FetchLike = (_input, init) => {
    calls++;
    if (calls === 1) {
      return new Promise(() => {
        init?.signal?.addEventListener("abort", () => {});
      });
    }
    if (calls === 2) return Promise.resolve(new Response(JSON.stringify({ get_updates_buf: "recovered" })));
    // Later rounds hold, the way a real long-poll does, so the loop yields until shutdown.
    return new Promise((_resolve, reject) => {
      const stop = () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
      if (init?.signal?.aborted) stop();
      else init?.signal?.addEventListener("abort", stop, { once: true });
    });
  };
  const c = new IlinkClient(
    { bot_token: "t", base_url: "https://ilink.test", ilink_bot_id: "b", ilink_user_id: "u" },
    { fetch, pollSlackMs: 30 },
  );
  const logs: string[] = [];
  const health: PollHealth[] = [];
  const { s, store } = memStore();
  const poller = new Poller({
    binding: "xiaox",
    client: c,
    store,
    inbox: new Inbox(memorySql()),
    media: memSink(),
    allow: new Set(),
    pollTimeoutMs: 40,
    retryDelayMs: 10,
    backoffDelayMs: 20,
    log: (_level, msg) => logs.push(msg),
    onHealth: (h) => health.push(h),
  });
  const ctl = new AbortController();
  const done = poller.run(ctl.signal);
  await until(() => s.cursor === "recovered", 3000, "recovered");
  ctl.abort();
  expect(await done).toBe("stopped");
  expect(calls).toBeGreaterThanOrEqual(2);
  expect(health[0]?.ok).toBe(false);
  if (health[0] && !health[0].ok) expect(health[0].error).toContain("abort did not settle");
  expect(health.at(-1)).toEqual({ ok: true });
  expect(logs.some((m) => m.includes("getupdates error") && m.includes("abort did not settle"))).toBe(true);
});

test("abort during a hung getupdates stops the poller without a health error", async () => {
  const fetch: FetchLike = (_input, init) =>
    new Promise(() => {
      init?.signal?.addEventListener("abort", () => {});
    });
  const c = new IlinkClient(
    { bot_token: "t", base_url: "https://ilink.test", ilink_bot_id: "b", ilink_user_id: "u" },
    { fetch, pollSlackMs: 5_000 },
  );
  const health: PollHealth[] = [];
  const poller = new Poller({
    binding: "xiaox",
    client: c,
    store: memStore().store,
    inbox: new Inbox(memorySql()),
    media: memSink(),
    allow: new Set(),
    pollTimeoutMs: 30_000,
    onHealth: (h) => health.push(h),
  });
  const ctl = new AbortController();
  const started = Date.now();
  const done = poller.run(ctl.signal);
  setTimeout(() => ctl.abort(), 20);
  expect(await done).toBe("stopped");
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(health).toEqual([]);
});

test("a client timeout that aborts the fetch stays a healthy empty poll", async () => {
  let calls = 0;
  const fetch: FetchLike = (_input, init) =>
    new Promise((resolve, reject) => {
      calls++;
      if (calls === 1) {
        const timer = setTimeout(() => resolve(new Response("{}")), 60_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
        return;
      }
      if (calls === 2) {
        resolve(new Response(JSON.stringify({ get_updates_buf: "after-timeout" })));
        return;
      }
      const stop = () => {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        reject(err);
      };
      if (init?.signal?.aborted) stop();
      else init?.signal?.addEventListener("abort", stop, { once: true });
    });
  const c = new IlinkClient(
    { bot_token: "t", base_url: "https://ilink.test", ilink_bot_id: "b", ilink_user_id: "u" },
    { fetch, pollSlackMs: 30 },
  );
  const health: PollHealth[] = [];
  const { s, store } = memStore();
  const poller = new Poller({
    binding: "xiaox",
    client: c,
    store,
    inbox: new Inbox(memorySql()),
    media: memSink(),
    allow: new Set(),
    pollTimeoutMs: 40,
    retryDelayMs: 10,
    backoffDelayMs: 20,
    onHealth: (h) => health.push(h),
  });
  const ctl = new AbortController();
  const done = poller.run(ctl.signal);
  await until(() => s.cursor === "after-timeout", 3000, "after timeout");
  ctl.abort();
  expect(await done).toBe("stopped");
  expect(health.length).toBeGreaterThanOrEqual(2);
  expect(health.every((h) => h.ok)).toBe(true);
});

test("deadline stops before a poll that would overrun", async () => {
  const t = setup([]);
  t.ctl.abort();
  await t.done;
  const p = new Poller({
    binding: "x",
    client: t.client,
    store: memStore().store,
    inbox: t.inbox,
    media: memSink(),
    allow: new Set(),
    pollTimeoutMs: 200,
  });
  expect(await p.run(undefined, Date.now() + 5_000)).toBe("deadline");
});

test("stopping during a CDN body read leaves the message and cursor for replay", async () => {
  const key = new Uint8Array(16);
  const plain = new TextEncoder().encode("replayed");
  let downloads = 0;
  const cdn = serve(() => {
    if (++downloads > 1) return new Response(encryptAes128Ecb(plain, key));
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
    }));
  });
  stops.push(cdn.stop);
  const body = JSON.stringify({
    get_updates_buf: "c1",
    msgs: [{
      message_id: 72, from_user_id: "wxid_owner",
      item_list: [{ type: ItemType.Image, image_item: { aeskey: toHex(key), media: { full_url: cdn.url } } }],
    }],
  });
  const il = fakeIlink([body, body]);
  const { s, store } = memStore();
  const inbox = new Inbox(memorySql());
  const sink = memSink();
  const health: PollHealth[] = [];
  const client = new IlinkClient({ bot_token: "t", base_url: il.url, ilink_bot_id: "bot", ilink_user_id: "wxid_owner" });
  const poller = new Poller({
    binding: "x", client, store, inbox, media: sink, allow: new Set(["wxid_owner"]), onHealth: (h) => health.push(h),
  });
  const ctl = new AbortController();
  const done = poller.run(ctl.signal);
  await until(() => downloads === 1, 3000, "first media request");
  ctl.abort();
  expect(await done).toBe("stopped");
  expect(downloads).toBe(1);
  expect(s.cursor).toBe("");
  expect(inbox.claim(["x"], 1, 1000)).toEqual([]);
  expect(sink.files.size).toBe(0);
  expect(health).toEqual([]);

  const retryCtl = new AbortController();
  const replay = poller.run(retryCtl.signal);
  await until(() => s.cursor === "c1", 3000, "replayed message");
  retryCtl.abort();
  expect(await replay).toBe("stopped");
  expect(downloads).toBe(2);
  expect(JSON.parse(il.requests[1]!.body).get_updates_buf).toBe("");
  expect(inbox.claim(["x"], 10, 1000)).toHaveLength(1);
  expect([...sink.files.values()]).toEqual([plain]);
});

test("stopping during the CDN retry delay prevents the next download attempt", async () => {
  let downloads = 0;
  const client = new IlinkClient({ bot_token: "t", base_url: "http://ilink.test", ilink_bot_id: "bot", ilink_user_id: "owner" }, {
    downloadRetryDelaysMs: [60_000],
    fetch: async () => {
      downloads++;
      return new Response(null, { status: 503 });
    },
  });
  const ctl = new AbortController();
  const done = client.downloadMedia({ full_url: "https://cdn.test/img" }, new Uint8Array(16), ctl.signal);
  await Bun.sleep(10);
  ctl.abort(new Error("stop"));
  await expect(done).rejects.toThrow("stop");
  expect(downloads).toBe(1);
});
