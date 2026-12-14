import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { compressedRelease } from "../src/compressed-release.ts";
import { assetName, cmdUpdate } from "../src/cmd/update.ts";

const base = "https://releases.invalid/download/v0.4.5";
const asset = assetName("linux", "arm64", true);
const raw = Buffer.from("synthetic release ".repeat(20));
const gz = gzipSync(raw);
const sum = (bytes: Uint8Array, name: string) => createHash("sha256").update(bytes).digest("hex") + "  " + name + "\n";
const bare = sum(raw, asset);
const listed = bare + sum(gz, asset + ".gz");
const manifest = base + "/checksums.txt";
const packed = base + "/" + asset + ".gz";

function fixture(sums: string, response: Response, limit?: number) {
  const calls: string[] = [];
  const result = compressedRelease(base, asset, async (url) => {
    calls.push(url);
    return url === manifest ? new Response(sums) : response;
  }, limit);
  return { calls, result };
}

test("compressed binary is verified twice; the helper keeps the same manifest", async () => {
  const sums = listed + sum(Buffer.from("helper"), "wx-bot-keepalive");
  const { result, calls } = fixture(sums, new Response(gz));
  const release = await result;
  expect(Buffer.from(release.bin)).toEqual(raw);
  expect(release.sums).toBe(sums);
  expect(calls).toEqual([manifest, packed]);
});

test("rollback to a bare-only release uses its original, verified platform file", async () => {
  const sums = bare.replace("  ", " *") + sum(gz, "wx-bot_linux_arm64.gz");
  const { calls, result } = fixture(sums, new Response(raw));
  expect(Buffer.from((await result).bin)).toEqual(raw);
  expect(calls).toEqual([manifest, base + "/" + asset]);
  await expect(fixture(sums, new Response("wrong")).result).rejects.toThrow("sha256 mismatch");
  // Explicit --check and --version do not fetch, install or restart anything.
  expect(await cmdUpdate("v0.5.1", ["--check", "--version", "v0.4.5", "--gzip"])).toBe(0);
});

test("missing, duplicate, malformed or oversized checksums stop before asset download", async () => {
  for (const sums of [
    sum(gz, asset + ".gz"), listed + bare, listed + listed, bare + "bad  " + asset + ".gz\n",
    bare + asset + ".gz\n", bare + "bad line " + asset + ".gz\n",
    listed.trim() + " extra", listed + " ".repeat(128 * 1024),
  ]) {
    const { calls, result } = fixture(sums, new Response(gz));
    await expect(result).rejects.toThrow();
    expect(calls).toEqual([manifest]);
  }
});

test("archive errors or either digest mismatch cannot fall back to a raw download", async () => {
  const broken = gz.subarray(0, gz.length - 4);
  for (const [sums, data] of [
    [listed, raw], [sum(gz, asset) + sum(gz, asset + ".gz"), gz], [bare + sum(broken, asset + ".gz"), broken],
  ] as const) {
    const { calls, result } = fixture(sums, new Response(data));
    await expect(result).rejects.toThrow();
    expect(calls).toEqual([manifest, packed]);
  }
});

test("reject missing, partial and interrupted transfers without a second request", async () => {
  for (const response of [
    new Response(null, { status: 404 }), new Response(gz, { status: 206 }),
    new Response(gz, { headers: { "content-length": String(gz.length + 1) } }),
    new Response(new ReadableStream({ pull(controller) { controller.error(new Error("interrupted")); } })),
  ]) {
    const { calls, result } = fixture(listed, response);
    await expect(result).rejects.toThrow();
    expect(calls).toEqual([manifest, packed]);
  }
});

test("cap both an unknown-length stream and decompressed output", async () => {
  let cancelled = false;
  const stream = new ReadableStream({ pull(c) { c.enqueue(gz); }, cancel() { cancelled = true; } });
  await expect(fixture(listed, new Response(stream), gz.length).result).rejects.toThrow("size limit");
  expect(cancelled).toBe(true);
  await expect(fixture(listed, new Response(gz), raw.length - 1).result).rejects.toThrow();
  await expect(fixture(bare, new Response(raw), raw.length - 1).result).rejects.toThrow();
  expect(Buffer.from((await fixture(listed, new Response(gz), raw.length).result).bin)).toEqual(raw);
});
