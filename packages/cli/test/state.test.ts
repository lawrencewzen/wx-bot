import { expect, test } from "bun:test";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/state.ts";

async function fixture(run: (store: Store, file: string, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "wxtokens-"));
  try {
    const store = new Store(dir, "test");
    await run(store, join(store.root, "context_tokens.json"), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("identical saved token sets reuse the file; a changed token or fresh store publishes a new one", () =>
  fixture(async (store, file, dir) => {
    const tokens = { owner: "a", second: "b" };
    await store.saveTokens(tokens);
    const first = lstatSync(file).ino;
    await store.saveTokens({ ...tokens });
    expect(lstatSync(file).ino).toBe(first);
    tokens.second = "c";
    await store.saveTokens(tokens);
    expect(store.loadTokensSync()).toEqual(tokens);
    const changed = lstatSync(file).ino;
    expect(changed).not.toBe(first);
    await new Store(dir, "test").saveTokens(tokens);
    expect(lstatSync(file).ino).not.toBe(changed);
  }));

test("missing, externally changed or unsafe state must not satisfy a saved token snapshot", () =>
  fixture(async (store, file) => {
    const tokens = { owner: "中文" };
    await store.saveTokens(tokens);
    writeFileSync(file, JSON.stringify({ owner: "不同" }, null, 2) + "\n");
    await store.saveTokens(tokens);
    expect(store.loadTokensSync()).toEqual(tokens);
    rmSync(file);
    await store.saveTokens(tokens);
    expect(store.loadTokensSync()).toEqual(tokens);
    chmodSync(store.root, 0o755);
    await store.saveTokens(tokens);
    expect(lstatSync(store.root).mode & 0o777).toBe(0o700);
    chmodSync(file, 0o644);
    await store.saveTokens(tokens);
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
  }));

test("a failed write invalidates the snapshot even if the original contents reappear", () =>
  fixture(async (store, file) => {
    const tokens = { owner: "same" };
    await store.saveTokens(tokens);
    rmSync(file);
    mkdirSync(file);
    await expect(store.saveTokens(tokens)).rejects.toThrow();
    rmSync(file, { recursive: true });
    writeFileSync(file, JSON.stringify(tokens, null, 2) + "\n", { mode: 0o600 });
    const replacement = lstatSync(file).ino;
    await store.saveTokens(tokens);
    expect(lstatSync(file).ino).not.toBe(replacement);
    expect(store.loadTokensSync()).toEqual(tokens);
  }));

test("a new login or a hard-linked state file forces a private write", () =>
  fixture(async (store, file, dir) => {
    const tokens = { owner: "synthetic-token" };
    await store.saveTokens(tokens);
    expect(JSON.stringify(store)).not.toContain(tokens.owner);
    const beforeLogin = lstatSync(file).ino;
    store.saveSession({ bot_token: "fixture", ilink_bot_id: "test", ilink_user_id: "owner", base_url: "https://test.invalid" });
    await store.saveTokens(tokens);
    expect(lstatSync(file).ino).not.toBe(beforeLogin);
    const alias = join(dir, "alias");
    linkSync(file, alias);
    await store.saveTokens(tokens);
    expect(lstatSync(alias).ino).not.toBe(lstatSync(file).ino);
    expect(lstatSync(file).nlink).toBe(1);
  }));
