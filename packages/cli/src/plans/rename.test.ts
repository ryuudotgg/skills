import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { COLUMNS, LOG_HEADER } from "@renga/core";
import { captureIo, fixtureGit } from "../test/fixtures.ts";
import { installerEnvironment, runCommand } from "../test/process.ts";
import { FOLDER_MAP, localPath, projectKey, storedPath } from "./folders.ts";
import { projectIgnore } from "./ignore.ts";
import { importStore } from "./import.ts";
import { projectArguments } from "./project-arguments.ts";
import { renameVerb } from "./rename.ts";
import { openStore, recordView } from "./store.ts";
import { frontierVerb } from "./verbs.ts";

let home: string;
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "renga-folder-"));
  root = join(home, "Plans");
  env = installerEnvironment({ HOME: home, PLANS_DIR: root });

  mkdirSync(join(root, "Library", "done"), { recursive: true });
  const row = ["001", "book", "TODO", "P1", "S", "-", "-", "-", "2026-11-07", "-"].join("\t");
  writeFileSync(join(root, "Library", "index.tsv"), [COLUMNS.join("\t"), row, ""].join("\n"));
  writeFileSync(join(root, "Library", "001-book.md"), "first\n");
  writeFileSync(join(root, "Library", "done", "002-old.md"), "done\n");

  writeFileSync(join(root, "log.tsv"), LOG_HEADER);
  await importStore(env);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

async function run(...args: string[]) {
  const result = await runCommand(
    [process.execPath, resolve(import.meta.dir, "../cli.ts"), "plans", ...args],
    { cwd: home, env },
  );

  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

test("renaming, editing and undoing a folder move keep one project and one revision chain", async () => {
  const original = await run("history", "Library", "001");
  const src = join(root, "Library");
  const dest = join(root, "Books");

  expect(await run("rename", "Library", "Books", "--dry-run")).toContain("would move");
  expect(existsSync(dest)).toBe(false);
  expect(existsSync(join(root, FOLDER_MAP))).toBe(false);

  await run("rename", "Library", "Books");
  expect(existsSync(src)).toBe(false);
  expect(await run("history", "Books", "001")).toBe(original);

  expect(await run("show", "Books", "002")).toBe("done\n");
  expect(await run("frontier", "Books")).toMatch(/001\s+P1\s+S\s+book/u);
  expect(await importStore(env)).toEqual({ rows: 0, events: 0, files: 0 });

  writeFileSync(join(dest, "001-book.md"), "second\n");
  expect(await importStore(env)).toEqual({ rows: 0, events: 0, files: 1 });

  const updated = await run("history", "Books", "001");
  expect(updated).toStartWith(original);
  expect(updated.trim().split("\n")).toHaveLength(2);
  expect(await run("history", "Library", "001")).toBe(updated);

  await run("add", "Books", "new-plan", "P2", "S", "-", "-", "Books");
  expect(readFileSync(join(dest, "index.tsv"), "utf8")).toContain("new-plan");
  expect(await run("checkout", "Books", "001")).toContain("Books/001-book.md current");

  await run("rename", "Books", "Shelf");
  expect(await run("history", "Shelf", "001")).toBe(updated);

  await run("rename", "Shelf", "Library");
  expect(existsSync(dest)).toBe(false);
  expect(await run("history", "Library", "001")).toBe(updated);
  expect(await importStore(env)).toEqual({ rows: 0, events: 0, files: 0 });
});

test("root ignore rules match both folder names in order after a rename", async () => {
  writeFileSync(
    join(root, ".plansignore"),
    "/Library/old.txt\n/Books/new.txt\n/Library/*.bin\n!/Books/keep.bin\n",
  );

  await run("rename", "Library", "Books");

  const ignore = projectIgnore(root, "Library");
  expect(ignore.ignores("Library/old.txt", false)).toBe(true);
  expect(ignore.ignores("Library/new.txt", false)).toBe(true);
  expect(ignore.ignores("Library/keep.bin", false)).toBe(false);
});

test("the directory verb resolves both names and leaves a stray old directory alone", async () => {
  await run("rename", "Library", "Books");
  const old = join(root, "Library");
  const current = join(root, "Books");
  expect((await run("dir", "Books")).trim()).toBe(current);
  expect((await run("dir", "Library")).trim()).toBe(current);

  mkdirSync(old);
  writeFileSync(join(old, "001-book.md"), "stray\n");
  expect((await run("dir", "Other")).trim()).toBe(join(root, "Other"));
  expect(await run("show", "Library", "001")).toBe("first\n");
  expect(() => storedPath(root, join(old, "001-book.md"))).toThrow("Books");

  const warning = captureIo(env);
  expect(await frontierVerb(["Books"], "usage", warning)).toBe(0);
  expect(warning.stderr).toContain("extra directory");

  const io = captureIo(env);
  expect(await renameVerb(["Books", "Library"], "usage", io)).toBe(1);
  expect(readFileSync(join(old, "001-book.md"), "utf8")).toBe("stray\n");

  renameSync(old, join(home, "saved"));
  await run("rename", "Books", "Library");
  expect((await run("dir", "Library")).trim()).toBe(old);
});

test("a restore to the old name cannot bootstrap an empty replacement", async () => {
  await run("rename", "Library", "Books");
  renameSync(join(root, "Books"), join(root, "Library"));

  expect(() => localPath(root, "Library")).toThrow("Books is missing");
  expect(localPath(root, "Other")).toBe(join(root, "Other"));
});

test("a rename cannot hide a second spelling of the source project", async () => {
  const twin = join(root, "library");
  if (!existsSync(twin)) {
    mkdirSync(twin);
    writeFileSync(join(twin, "index.tsv"), COLUMNS.join("\t") + "\n");
    expect(await renameVerb(["Library", "Books", "--dry-run"], "usage", captureIo(env))).toBe(1);
    renameSync(twin, join(home, "saved"));
  }

  const store = openStore(join(root, "plans.db"));
  try {
    recordView(store, "library/index.tsv");
  } finally {
    store.db.close();
  }

  const io = captureIo(env);
  expect(await renameVerb(["Library", "Books"], "usage", io)).toBe(1);
  expect(io.stderr).toContain("library");
  expect(existsSync(join(root, FOLDER_MAP))).toBe(false);
  expect(await run("show", "Library", "001")).toBe("first\n");
});

test("a conflicting remote project can reclaim its name after another move", async () => {
  await run("rename", "Library", "Books");
  const store = openStore(join(root, "plans.db"));
  try {
    recordView(store, "Books/index.tsv");
  } finally {
    store.db.close();
  }

  expect(() => localPath(root, "Books/index.tsv")).toThrow("renga plans rename Library");
  await run("rename", "Library", "Shelf");
  expect(await run("frontier", "Shelf")).toContain("001");
  expect(localPath(root, "Books/index.tsv")).toBe(join(root, "Books/index.tsv"));
});

test("leading time flags leave the project argument available for lookup", async () => {
  await run("rename", "Library", "Books");
  expect(await run("show", "--at", "2099-01-01", "Books", "001")).toBe("first\n");
  expect(await run("frontier", "--at", "2099-01-01", "Books")).toContain("001");
});

test("checkout detection accepts the local folder and an independent original project pin", async () => {
  await run("rename", "Library", "Books");
  const cwd = join(home, "unrelated");
  mkdirSync(cwd);
  await fixtureGit(cwd, ["init", "-q", "-b", "main"]);

  const frontier = async (cwd: string) => {
    const result = await runCommand(
      [process.execPath, resolve(import.meta.dir, "../cli.ts"), "plans", "frontier"],
      { cwd, env },
    );

    return result.stdout;
  };

  expect(await frontier(cwd)).not.toContain("001");
  await fixtureGit(cwd, ["config", "renga.project", "Library"]);
  expect(await frontier(cwd)).toMatch(/001\s+P1\s+S\s+book/u);

  const named = join(home, "books");
  mkdirSync(named);
  await fixtureGit(named, ["init", "-q", "-b", "main"]);
  expect(await frontier(named)).toMatch(/001\s+P1\s+S\s+book/u);
});

test("refuses unsafe folders, symlinks, occupied names and retired projects", async () => {
  mkdirSync(join(root, "Other"));
  writeFileSync(join(root, "Other", "index.tsv"), COLUMNS.join("\t") + "\n");
  await importStore(env);
  renameSync(join(root, "Other"), join(root, "Occupied"));
  symlinkSync(home, join(root, "Link"));

  for (const name of [
    "../escape",
    ".hidden",
    "a/b",
    "plans.db",
    "Other",
    "Occupied",
    "Link",
    "library",
  ]) {
    const io = captureIo(env);
    expect(await renameVerb(["Library", name], "usage", io), name).not.toBe(0);
  }

  expect(await renameVerb(["Link", "Books"], "usage", captureIo(env))).not.toBe(0);
  expect(existsSync(join(root, FOLDER_MAP))).toBe(false);
  expect(existsSync(join(root, "Library", "001-book.md"))).toBe(true);
});

test("a move between the two folder checks resolves the new name", () => {
  const file = join(root, FOLDER_MAP);
  const from = join(root, "Library");
  const to = join(root, "Books");
  writeFileSync(file, JSON.stringify({ Library: ["Library", "Books"] }));

  const read = fs.lstatSync;
  const stats = spyOn(fs, "lstatSync").mockImplementation(((path, options) => {
    const stat = read(path, options);
    if (path === from && stat) {
      renameSync(from, to);
      writeFileSync(file, JSON.stringify({ Library: "Books" }));
    }

    return stat;
  }) as typeof fs.lstatSync);

  try {
    expect(localPath(root, "Library")).toBe(to);
  } finally {
    stats.mockRestore();
  }
});

test("an interrupted move uses the only existing folder on either side of the rename", () => {
  writeFileSync(join(root, FOLDER_MAP), JSON.stringify({ Library: ["Library", "Books"] }));
  expect(localPath(root, "Library/index.tsv")).toBe(join(root, "Library/index.tsv"));

  renameSync(join(root, "Library"), join(root, "Books"));
  expect(localPath(root, "Library/index.tsv")).toBe(join(root, "Books/index.tsv"));
  expect(projectKey(root, "Books")).toBe("Library");
  expect(() => localPath(root, "Books/index.tsv")).toThrow("conflicts");

  mkdirSync(join(root, "Library"));
  expect(() => localPath(root, "Library/index.tsv")).toThrow("cannot determine");
});

test("only project arguments and references use the history name", async () => {
  await run("rename", "Library", "Books");
  expect(
    projectArguments(
      root,
      ["plans", "add"],
      ["Books", "book", "P1", "S", "Books/001,Next/002", "-", "Books"],
    ),
  ).toEqual(["Library", "book", "P1", "S", "Library/001,Next/002", "-", "Books"]);

  expect(projectArguments(root, ["plans", "chain"], ["Books"])).toEqual(["Books"]);
  expect(
    projectArguments(root, ["issues", "file"], ["Books", "Books", "--from", "Books/001"]),
  ).toEqual(["Library", "Books", "--from", "Library/001"]);

  expect(
    projectArguments(root, ["recall"], ["Books", "--project", "Books", "--project", "Books"]),
  ).toEqual(["Books", "--project", "Library", "--project", "Library"]);
});
