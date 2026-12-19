import { expect, spyOn, test } from "bun:test";
import { IlinkClient } from "../src/client.ts";
import { allowlist, sendMessage } from "../src/send.ts";

function setup(upload: (n: number) => Response, failSend = false) {
  const paths: string[] = [];
  const bodies: Uint8Array[] = [];
  const client = new IlinkClient(
    { bot_token: "stub", base_url: "https://ilink.test", ilink_bot_id: "bot", ilink_user_id: "owner" },
    { fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === "/ilink/bot/getuploadurl") return Response.json({ upload_full_url: "https://cdn.test/upload" });
      if (path === "/upload") {
        bodies.push((init!.body as Uint8Array).slice());
        return upload(bodies.length);
      }
      if (failSend) throw new Error("no reply");
      return Response.json({ ret: 0 });
    } },
  );
  client.contextTokens.set("owner", "ctx");
  const send = () => sendMessage(client, allowlist("owner"), {
    binding: "b", to: "owner", media: { kind: "file", data: new Uint8Array([1, 2, 3]), fileName: "demo.bin" },
  });
  return { send, paths, bodies };
}

const ok = () => new Response(null, { headers: { "x-encrypted-param": "ready" } });

test("retry the same encrypted upload after 1s and 3s, then send the message just once", async () => {
  const t = setup((n) => {
    if (n === 1) throw new Error("connection lost");
    if (n === 2) return new Response(null, { status: 503 });
    return ok();
  });
  const delays: number[] = [];
  type Timer = (...args: Parameters<typeof setTimeout>) => ReturnType<typeof setTimeout>;
  const host: { setTimeout: Timer } = globalThis;
  const original = host.setTimeout;
  const timer = spyOn(host, "setTimeout").mockImplementation((fn, delay, ...args) => {
    delays.push(delay ?? 0);
    return original(fn, 0, ...args);
  });
  try {
    await t.send();
    expect(delays).toEqual([1000, 3000]);
    expect(t.bodies).toEqual([t.bodies[0]!, t.bodies[0]!, t.bodies[0]!]);
    expect(t.paths).toEqual(["/ilink/bot/getuploadurl", "/upload", "/upload", "/upload", "/ilink/bot/sendmessage"]);
  } finally {
    timer.mockRestore();
  }
});

test("a 4xx upload or an ambiguous send is still final", async () => {
  const rejected = setup(() => new Response(null, { status: 429 }));
  await expect(rejected.send()).rejects.toMatchObject({ kind: "upstream" });
  expect(rejected.paths).toEqual(["/ilink/bot/getuploadurl", "/upload"]);
  const unknown = setup(ok, true);
  await expect(unknown.send()).rejects.toMatchObject({ kind: "upstream" });
  expect(unknown.paths).toEqual(["/ilink/bot/getuploadurl", "/upload", "/ilink/bot/sendmessage"]);
});
