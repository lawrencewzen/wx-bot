// Optional transfer format. The verified raw binary remains the release artifact.
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

const getAsset = (url: string) => fetch(url, {
  signal: AbortSignal.timeout(10 * 60_000),
  headers: { "Accept-Encoding": "identity" },
  decompress: false, // hash the .gz itself before decompressing its contents
});

async function readAsset(resp: Response, limit: number): Promise<Uint8Array> {
  const length = resp.headers.get("content-length");
  if (resp.status !== 200 || !resp.body || (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))) {
    await resp.body?.cancel();
    throw new Error(`invalid or oversized release response (HTTP ${resp.status})`);
  }
  const reader = resp.body.getReader();
  const bytes = new Bun.ArrayBufferSink();
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error("release download exceeds size limit");
      }
      bytes.write(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size || (length !== null && size !== Number(length))) throw new Error("incomplete release download");
  return new Uint8Array(bytes.end());
}

function checksum(sums: string, name: string): string | undefined {
  // A malformed entry for the requested asset is not an absent entry.
  const namesAsset = (field: string) => field === name || field === "*" + name;
  const matches = sums.split("\n").map((l) => l.trim().split(/\s+/)).filter((fields) => fields.some(namesAsset));
  if (!matches.length) return;
  const [hash, file, extra] = matches[0]!;
  if (matches.length !== 1 || !file || !namesAsset(file) || !hash || !/^[a-fA-F0-9]{64}$/.test(hash) || extra !== undefined) {
    throw new Error(`expected one SHA-256 checksum for ${name}`);
  }
  return hash.toLowerCase();
}

function verify(name: string, data: Uint8Array, want: string) {
  if (createHash("sha256").update(data).digest("hex") !== want) throw new Error(`sha256 mismatch for ${name}`);
}

/** Only an absent .gz entry permits falling back to a verified bare asset. */
export async function compressedRelease(base: string, asset: string, get = getAsset, limit = 128 * 1024 * 1024) {
  const sums = new TextDecoder().decode(await readAsset(await get(`${base}/checksums.txt`), 128 * 1024));
  const raw = checksum(sums, asset);
  if (!raw) throw new Error(`checksums.txt has no entry for ${asset}`);
  const gz = asset + ".gz";
  const zipped = checksum(sums, gz);
  const data = await readAsset(await get(`${base}/${zipped ? gz : asset}`), limit);
  if (zipped) verify(gz, data, zipped);
  const bin = zipped ? gunzipSync(data, { maxOutputLength: limit }) : data;
  if (!bin.byteLength) throw new Error("empty release binary");
  verify(asset, bin, raw);
  return { sums, bin };
}
