import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseFrom, baseKey, parseBase, recordedBase, recordedBases } from "./renga-base.ts";

test("parseBase trims a configured base and treats blank values as absent", () => {
  expect(parseBase("feat/topic", 0, " origin/main\n")).toEqual({ ok: true, base: "origin/main" });
  expect(parseBase("feat/topic", 0, " \n")).toEqual({ ok: true, base: undefined });
});

test("parseBase treats exit one as absent even with output", () => {
  expect(parseBase("feat/topic", 1, "ignored")).toEqual({ ok: true, base: undefined });
});

test.each([2, -1])("parseBase refuses exit %i", (code) => {
  expect(parseBase("feat/topic", code, "ignored")).toEqual({
    ok: false,
    reason: `cannot read ${baseKey("feat/topic")} (git config exited ${code})`,
  });
});

test("baseFrom reports a transport failure with the config key", () => {
  expect(
    baseFrom("feat/topic", {
      ok: false,
      failure: { kind: "deadline", read: "git config --get", deadline: 5000 },
      stderr: "",
    }),
  ).toEqual({
    ok: false,
    reason: `cannot read ${baseKey("feat/topic")} (git config --get: no exit within 5 s)`,
  });
});

test("baseFrom parses a completed read", () => {
  expect(
    baseFrom("feat/topic", {
      ok: true,
      code: 0,
      stdout: "origin/main\n",
      bytes: new Uint8Array(),
      stderr: "",
    }),
  ).toEqual({ ok: true, base: "origin/main" });
});

test("a base under the former key is still read and the current key wins", async () => {
  const repo = mkdtempSync(join(tmpdir(), "renga-base-former-"));
  const config = (key: string, value: string) =>
    Bun.spawnSync(["git", "-C", repo, "config", key, value]);

  try {
    Bun.spawnSync(["git", "init", "--quiet", repo]);
    config("branch.feat/a.skills-base", "origin/main");
    config("branch.feat/b.skills-base", "feat/a");
    config("branch.feat/b.renga-base", "origin/main");
    config("branch.feat/c.renga-base", "feat/b");

    config("branch.feat/e.skills-base", "feat/a");
    config("branch.feat/e.renga-base", "");

    expect(await recordedBase(repo, "feat/a")).toEqual({ ok: true, base: "origin/main" });
    expect(await recordedBase(repo, "feat/b")).toEqual({ ok: true, base: "origin/main" });
    expect(await recordedBase(repo, "feat/d")).toEqual({ ok: true, base: undefined });
    expect(await recordedBase(repo, "feat/e")).toEqual({ ok: true, base: "feat/a" });

    const all = await recordedBases(repo);

    expect(all.ok && [...all.bases].sort()).toEqual([
      ["feat/a", "origin/main"],
      ["feat/b", "origin/main"],
      ["feat/c", "feat/b"],
      ["feat/e", "feat/a"],
    ]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
