import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileMediaSink } from "../src/live.ts";

const item = {
  binding: "demo", messageId: "202", fileName: "image.jpg", type: "image" as const,
  createdAt: new Date(2026, 0, 2, 12), data: new Uint8Array([1, 2, 3]),
};

test("a replay replaces the file without truncating a reader's open copy", async () => {
  const root = mkdtempSync(join(tmpdir(), "wx-media-"));
  try {
    const save = fileMediaSink(root);
    const dir = join(root, "demo", "20260102");
    const { path } = await save(item);
    expect(path).toBe(join(dir, "202_image.jpg"));
    const reader = await open(path, "r");
    try {
      const next = new Uint8Array([9, 8, 7, 6]).subarray(1, 3);
      expect(await save({ ...item, data: next })).toEqual({ path });
      expect([...await reader.readFile()]).toEqual([1, 2, 3]);
      expect([...readFileSync(path)]).toEqual([8, 7]);
    } finally {
      await reader.close();
    }
    expect(readdirSync(dir)).toEqual(["202_image.jpg"]);
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed media rename does not remove the destination or leave a partial file", async () => {
  const root = mkdtempSync(join(tmpdir(), "wx-media-"));
  try {
    const dir = join(root, "demo", "20260102");
    const target = join(dir, "202_image.jpg");
    mkdirSync(target, { recursive: true });
    await expect(fileMediaSink(root)(item)).rejects.toThrow();
    expect(statSync(target).isDirectory()).toBe(true);
    expect(readdirSync(dir)).toEqual(["202_image.jpg"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
