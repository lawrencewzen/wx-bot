import { afterEach, expect, spyOn, test } from "bun:test";
import { BASE_INFO, IlinkClient, allowlist, setTyping } from "../src/index.ts";
import { serve } from "./helpers.ts";

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

function fake(respond: (path: string) => object) {
  const calls: { path: string; method: string; headers: Headers; body: unknown }[] = [];
  const srv = serve(async (req) => {
    const path = new URL(req.url).pathname;
    calls.push({ path, method: req.method, headers: req.headers, body: await req.json() });
    return Response.json(respond(path));
  });
  stops.push(srv.stop);
  const client = new IlinkClient({ bot_token: "test-token", base_url: srv.url, ilink_bot_id: "bot", ilink_user_id: "owner" });
  return { client, calls };
}

const GET_CONFIG = "/ilink/bot/getconfig";
const SEND_TYPING = "/ilink/bot/sendtyping";

test("typing on and off use the same cached ticket and authenticated POSTs", async () => {
  const { client, calls } = fake((path) => (path === GET_CONFIG ? { typing_ticket: "test-ticket" } : { ret: 0 }));
  client.contextTokens.set("owner", "test-context");
  const allow = allowlist("owner");
  await setTyping(client, allow, { binding: "b", to: "owner", on: true });
  await setTyping(client, allow, { binding: "b", to: "owner", on: false });

  expect(calls.map(({ path, body }) => ({ path, body }))).toEqual([
    { path: GET_CONFIG, body: { base_info: BASE_INFO, ilink_user_id: "owner", context_token: "test-context" } },
    { path: SEND_TYPING, body: { base_info: BASE_INFO, ilink_user_id: "owner", typing_ticket: "test-ticket", status: 1 } },
    { path: SEND_TYPING, body: { base_info: BASE_INFO, ilink_user_id: "owner", typing_ticket: "test-ticket", status: 2 } },
  ]);
  for (const { method, headers } of calls) {
    expect(method).toBe("POST");
    expect(headers.get("Authorization")).toBe("Bearer test-token");
    expect(headers.get("AuthorizationType")).toBe("ilink_bot_token");
    expect(headers.get("iLink-App-Id")).toBe("bot");
    expect(headers.get("Content-Type")).toBe("application/json");
  }
});

test("typing tickets are cached per wxid and refreshed after 20 hours", async () => {
  let count = 0;
  const { client, calls } = fake(() => ({ typing_ticket: `test-ticket-${++count}` }));
  const now = Date.now();
  const clock = spyOn(Date, "now");
  try {
    clock.mockReturnValue(now);
    expect(await client.getTypingTicket("owner")).toBe("test-ticket-1");
    expect(await client.getTypingTicket("other")).toBe("test-ticket-2");
    const expiresAt = now + 20 * 60 * 60_000;
    clock.mockReturnValue(expiresAt - 1);
    expect(await client.getTypingTicket("owner")).toBe("test-ticket-1");
    clock.mockReturnValue(expiresAt);
    expect(await client.getTypingTicket("owner")).toBe("test-ticket-3");
  } finally {
    clock.mockRestore();
  }
  expect(calls.map(({ body }) => body)).toEqual([
    { base_info: BASE_INFO, ilink_user_id: "owner" },
    { base_info: BASE_INFO, ilink_user_id: "other" },
    { base_info: BASE_INFO, ilink_user_id: "owner" },
  ]);
});

test.each(["ret", "errcode"])("sendtyping rejects nonzero %s and clears the cached ticket", async (field) => {
  let count = 0;
  const { client, calls } = fake((path) => {
    if (path === GET_CONFIG) return { typing_ticket: `test-ticket-${++count}` };
    return { ret: 0, [field]: count === 1 ? 7 : 0 };
  });

  await expect(client.sendTyping("owner", true)).rejects.toMatchObject({ kind: "upstream", message: `${SEND_TYPING}: ${field}=7` });
  await client.sendTyping("owner", true);
  expect(calls.map(({ path }) => path)).toEqual([GET_CONFIG, SEND_TYPING, GET_CONFIG, SEND_TYPING]);
  expect(calls[3]?.body).toEqual({ base_info: BASE_INFO, ilink_user_id: "owner", typing_ticket: "test-ticket-2", status: 1 });
});

test("getconfig rejects nonzero errcode even with a ticket", async () => {
  const { client, calls } = fake(() => ({ ret: 0, errcode: 7, typing_ticket: "invalid" }));
  await expect(client.sendTyping("owner", true)).rejects.toMatchObject({ kind: "upstream", message: `${GET_CONFIG}: errcode=7` });
  expect(calls.map(({ path }) => path)).toEqual([GET_CONFIG]);
});

test("getconfig without a ticket fails before sendtyping", async () => {
  const { client, calls } = fake(() => ({ ret: 0 }));
  await expect(client.sendTyping("owner", true)).rejects.toMatchObject({
    kind: "upstream",
    message: `${GET_CONFIG}: response missing typing_ticket`,
  });
  expect(calls.map(({ path }) => path)).toEqual([GET_CONFIG]);
});

test("sendtyping reports an expired session", async () => {
  const { client } = fake((path) => (path === GET_CONFIG ? { typing_ticket: "test-ticket" } : { ret: -14 }));
  await expect(client.sendTyping("owner", true)).rejects.toMatchObject({ kind: "expired" });
});

test("typing requires the owner and a context token", async () => {
  const { client, calls } = fake(() => ({}));
  const allow = allowlist("owner");
  client.contextTokens.set("other", "test-context");
  await expect(setTyping(client, allow, { binding: "b", to: "other", on: true })).rejects.toMatchObject({ kind: "forbidden" });
  await expect(setTyping(client, allow, { binding: "b", to: "owner", on: true })).rejects.toMatchObject({ kind: "no_context" });
  expect(calls).toHaveLength(0);
});
