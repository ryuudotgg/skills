import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COLUMNS, type Facts, TOOLS } from "skills-core";
import { foldsCase } from "../io.ts";
import { tryLock } from "../lock.ts";
import { detectProject } from "../project.ts";
import { encodedName } from "../sessions/claude.ts";
import { captureIo, fixtureGit, fixtureGitEnv } from "../test/fixtures.ts";
import { installerEnvironment, removeTemporary, runCommand } from "../test/process.ts";
import { openPlansStore } from "./commit.ts";
import { newestFacts, recordFacts } from "./machine.ts";
import { readStore } from "./projection.ts";
import { readRelocations } from "./relocations.ts";
import { type RelocateDeps, relocateVerb } from "./relocate.ts";
import { CHANGED, writeTarget } from "../install/settings-file.ts";
import { write } from "./store.ts";

setDefaultTimeout(30_000);

const gitVersion = (
  /(\d+)\.(\d+)/u.exec(Bun.spawnSync(["git", "--version"]).stdout.toString()) ?? []
)
  .slice(1)
  .map(Number);

const relativePaths =
  (gitVersion[0] ?? 0) > 2 || ((gitVersion[0] ?? 0) === 2 && (gitVersion[1] ?? 0) >= 48);

const usage = "skills relocate <from> <to> [--dry-run]";

let root: string;
let plans: string;
let checkout: string;
let env: NodeJS.ProcessEnv;
let source: string;

function gitVariables(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(fixtureGitEnv()).filter(([name]) => name.startsWith("GIT_")),
  );
}

let renameFolder: ((from: string, to: string) => void) | undefined;
let writeFile: RelocateDeps["writeTarget"];
async function relocate(...args: string[]) {
  const io = captureIo({ ...env, PWD: root }, root);
  const code = await relocateVerb(args, usage, io, {
    source,
    lockWait: 300,
    ...(renameFolder ? { rename: renameFolder } : {}),
    ...(writeFile ? { writeTarget: writeFile } : {}),
  });

  return { code, stdout: io.stdout, stderr: io.stderr };
}

async function makeCheckout(path: string): Promise<void> {
  mkdirSync(path, { recursive: true });
  await fixtureGit(path, ["init", "-q", "-b", "main"]);
  await fixtureGit(path, ["commit", "-q", "--allow-empty", "-m", "init"]);
}

async function pinLines(path: string): Promise<string> {
  const read = await runCommand(["git", "config", "--local", "--get-regexp", "^skills\\."], {
    cwd: path,
    env: fixtureGitEnv(),
    timeout: 30_000,
  });

  return read.stdout;
}

function facts(checkouts: Facts["checkouts"]): Facts {
  return {
    label: "fixture",
    environment: null,
    os: { platform: "fixture", version: null },
    arch: "arm64",
    tools: Object.fromEntries(
      TOOLS.map((name) => [name, { version: "fixture" }]),
    ) as Facts["tools"],
    checkouts,
    captured: new Date().toISOString(),
  };
}

async function recordAt(path: string, project = "Demo"): Promise<void> {
  const store = await openPlansStore(plans);
  try {
    write(store, () =>
      recordFacts(store, facts({ [project]: { path, origin: null } }), Date.now()),
    );
  } finally {
    store.db.close();
  }
}

async function recordedPath(project = "Demo"): Promise<string | undefined> {
  const read = await readStore(plans, (store) => newestFacts(store)?.checkouts[project]?.path);
  return read.kind === "read" ? read.value : undefined;
}

function targets(): string[] {
  return [...new Set(readRelocations(plans).map((row) => row.target))].sort();
}

const claudeProjects = () => join(root, "home/.claude/projects");
function claudeFolder(path: string): string {
  return join(claudeProjects(), encodedName(path));
}

function transcriptAt(folder: string, cwd: string, name = "session"): string {
  mkdirSync(folder, { recursive: true });

  const path = join(folder, `${name}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ cwd, sessionId: name })}\n`);
  return path;
}

function expectRefused(result: { code: number; stdout: string; stderr: string }, reason: RegExp) {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(/^relocate: /);
  expect(result.stderr).toMatch(reason);

  expect(existsSync(checkout)).toBe(true);
  expect(targets()).toEqual([]);
}

beforeEach(async () => {
  renameFolder = undefined;
  writeFile = undefined;

  root = realpathSync(await mkdtemp(join(tmpdir(), "skills-relocate-")));
  plans = join(root, "plans");
  checkout = join(root, "work/Demo");
  source = join(root, "cli");

  mkdirSync(join(plans, "Demo"), { recursive: true });
  mkdirSync(source);
  writeFileSync(join(plans, "Demo/index.tsv"), `${COLUMNS.join("\t")}\n`);

  env = {
    ...installerEnvironment({ HOME: join(root, "home") }),
    ...gitVariables(),
    PLANS_DIR: plans,
  };

  await makeCheckout(checkout);
});

afterEach(async () => {
  await removeTemporary(root);
});

describe("a relocation", () => {
  test("moves the checkout, pins it, records it and repairs its worktrees", async () => {
    await recordAt(checkout);
    await fixtureGit(checkout, ["worktree", "add", "-q", "../side", "-b", "feat/side"]);

    const to = join(root, "work/org/renamed");
    const result = await relocate("work/Demo", "work/org/renamed");

    expect(result).toEqual({
      code: 0,
      stdout: `moved ${checkout} to ${to}\nrecorded Demo at ${to}\nrepaired 1 worktrees\n`,
      stderr: "",
    });

    expect(existsSync(checkout)).toBe(false);
    expect(await fixtureGit(join(root, "work/side"), ["rev-parse", "--git-common-dir"])).toBe(
      `${join(to, ".git")}\n`,
    );

    expect(await detectProject(to, plans, true, captureIo(env, to))).toBe("Demo");
    expect(await pinLines(to)).toBe("skills.project Demo\n");
    expect(await recordedPath()).toBe(to);
    expect(targets()).toEqual([to]);
    expect(readRelocations(plans).every((row) => row.at !== null)).toBe(true);
  });

  test("a dry run prints the lines and changes nothing, the flag after the paths", async () => {
    await recordAt(checkout);

    const to = join(root, "work/back");
    const result = await relocate("work/Demo", "work/back", "--dry-run");

    expect(result).toEqual({
      code: 0,
      stdout: `moved ${checkout} to ${to}\nrecorded Demo at ${to}\nrepaired 0 worktrees\n`,
      stderr: "",
    });

    expect(existsSync(checkout)).toBe(true);
    expect(existsSync(join(plans, "relocations.tsv"))).toBe(false);
    expect(await pinLines(checkout)).toBe("");
    expect(await recordedPath()).toBe(checkout);
  });

  test("a relocation that failed after the rename is finished by a second run", async () => {
    await recordAt(checkout);
    const side = join(root, "work/side");
    await fixtureGit(checkout, ["worktree", "add", "-q", "../side", "-b", "feat/side"]);

    chmodSync(join(side, ".git"), 0o444);
    chmodSync(side, 0o555);

    const to = join(root, "work/renamed");
    const failed = await relocate("work/Demo", "work/renamed");

    expect(failed.code).toBe(1);
    expect(failed.stderr).toMatch(/^relocate: repair: /m);
    expect(existsSync(to)).toBe(true);
    expect(existsSync(checkout)).toBe(false);

    chmodSync(side, 0o755);
    chmodSync(join(side, ".git"), 0o644);

    const again = await relocate("work/Demo", "work/renamed");

    expect(again).toEqual({
      code: 0,
      stdout: `moved ${checkout} to ${to}\nrepaired 1 worktrees\n`,
      stderr: "",
    });

    expect(await fixtureGit(side, ["status", "--short"])).toBe("");
    expect(await recordedPath()).toBe(to);
    expect(targets()).toEqual([to]);
    expect(readRelocations(plans).every((row) => row.at !== null)).toBe(true);
  });

  test("a relocation waits out the sync lock", async () => {
    const held = await tryLock(join(plans, "hub.lock"), () => relocate("work/Demo", "work/back"));

    expect(held.held).toBe(false);
    if (held.held) return;

    expectRefused(held.value, /hub\.lock stayed locked/);
  });

  test("a held machine facts lock refuses", async () => {
    const held = await tryLock(join(plans, ".machine.lock"), () =>
      relocate("work/Demo", "work/back"),
    );

    if (held.held) throw new Error("the machine lock was taken");

    expectRefused(held.value, /\.machine\.lock stayed locked/);
  });

  test("a run from inside <from> refuses", async () => {
    const io = captureIo({ ...env, PWD: checkout }, checkout);
    const code = await relocateVerb([checkout, join(root, "work/back")], usage, io, {
      source,
      lockWait: 300,
    });

    expect(code).toBe(1);
    expect(io.stderr).toBe(`relocate: run skills relocate from outside ${checkout}\n`);
    expect(existsSync(checkout)).toBe(true);
  });

  test("a scan that fails refuses", async () => {
    const held = await tryLock(join(plans, ".sessions.lock"), () =>
      relocate("work/Demo", "work/back"),
    );

    if (held.held) throw new Error("the sessions lock was taken");

    expectRefused(held.value, /the session scan failed: another sessions scan is running/);
  });

  test("a checkout resolving to no project gets no pin and no facts", async () => {
    const nameless = join(root, "work/Nameless");
    await makeCheckout(nameless);
    await recordAt(checkout);

    const result = await relocate("work/Nameless", "work/Other");

    expect(result).toEqual({
      code: 0,
      stdout: `moved ${nameless} to ${join(root, "work/Other")}\nrepaired 0 worktrees\n`,
      stderr: "",
    });

    expect(await pinLines(join(root, "work/Other"))).toBe("");
    expect(await recordedPath()).toBe(checkout);
  });

  test("another spelling of <from> is taken as <to>", async () => {
    const to = join(root, "work/demo");
    const result = await relocate("work/Demo", "work/demo");

    expect(result.code).toBe(0);
    expect(result.stdout).toStartWith(`moved ${checkout} to ${to}\n`);
    expect(readdirSync(join(root, "work"))).toEqual(["demo"]);
    expect(targets()).toEqual([to]);
  });

  test("<plans>/audit/<old name>/ follows a changed folder name", async () => {
    mkdirSync(join(plans, "audit/Demo"), { recursive: true });
    writeFileSync(join(plans, "audit/Demo/2026-11-01.json"), "{}\n");

    expect((await relocate("work/Demo", "work/renamed")).code).toBe(0);
    expect(readdirSync(join(plans, "audit"))).toEqual(["renamed"]);
    expect(readFileSync(join(plans, "audit/renamed/2026-11-01.json"), "utf8")).toBe("{}\n");
  });

  test("an audit folder whose new name is taken stays with a left line", async () => {
    mkdirSync(join(plans, "audit/Demo"), { recursive: true });
    mkdirSync(join(plans, "audit/renamed"));

    const result = await relocate("work/Demo", "work/renamed");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      `left ${join(plans, "audit/Demo")}: ${join(plans, "audit/renamed")} is taken\n`,
    );
  });

  test("a left line finds an old path JSON escapes", async () => {
    const quoted = join(root, 'work/de"mo');
    await makeCheckout(quoted);
    mkdirSync(join(root, "home"), { recursive: true });
    writeFileSync(join(root, "home/.claude.json"), JSON.stringify({ mcpServers: { cwd: quoted } }));

    const result = await relocate('work/de"mo', "work/demo2");

    expect(result.stdout).toContain(`left ${join(root, "home/.claude.json")}: names ${quoted}\n`);
  });

  test("a left line passes over the new path that starts with the old one", async () => {
    const to = join(root, "work/Demo new");
    mkdirSync(join(root, "home"), { recursive: true });
    writeFileSync(join(root, "home/.claude.json"), JSON.stringify({ run: `${to}/bin/run` }));

    const result = await relocate("work/Demo", "work/Demo new");

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain(".claude.json");
  });

  test("a Host settings file naming the checkout gets a left line", async () => {
    mkdirSync(join(root, "home"), { recursive: true });
    writeFileSync(
      join(root, "home/.claude.json"),
      JSON.stringify({ projects: { [`${checkout}2`]: {} }, mcpServers: { cwd: checkout } }),
    );

    const result = await relocate("work/Demo", "work/renamed");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`left ${join(root, "home/.claude.json")}: names ${checkout}\n`);
  });

  test("a worktree whose folder is gone is no failure, even under <to>", async () => {
    await fixtureGit(checkout, ["worktree", "add", "-q", "../side", "-b", "feat/side"]);
    rmSync(join(root, "work/side"), { recursive: true });

    const result = await relocate("work/Demo", "work/side/renamed");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("repaired 0 worktrees\n");
  });

  test("a dry run names a checkout's own leftover at its place under <to>", async () => {
    mkdirSync(join(checkout, ".claude"));
    writeFileSync(join(checkout, ".claude/settings.json"), JSON.stringify({ dir: checkout }));

    const result = await relocate("--dry-run", "work/Demo", "work/renamed");

    expect(result.stdout).toContain(
      `left ${join(root, "work/renamed/.claude/settings.json")}: names ${checkout}\n`,
    );
  });

  test("a symlink to the checkout moves the checkout, and a second run through it finishes", async () => {
    const side = join(root, "work/side");
    symlinkSync(checkout, join(root, "alias"));
    await fixtureGit(checkout, ["worktree", "add", "-q", "../side", "-b", "feat/side"]);

    chmodSync(join(side, ".git"), 0o444);
    chmodSync(side, 0o555);
    expect((await relocate("alias", "work/renamed")).code).toBe(1);
    expect(existsSync(checkout)).toBe(false);
    expect(existsSync(join(root, "work/renamed/.git"))).toBe(true);

    chmodSync(side, 0o755);
    chmodSync(join(side, ".git"), 0o644);

    const again = await relocate("alias", "work/renamed");
    expect(again.code).toBe(0);
    expect(await fixtureGit(side, ["status", "--short"])).toBe("");
  });

  test("an alias's folder name never picks another repository's audit folder", async () => {
    symlinkSync(checkout, join(root, "alias"));
    mkdirSync(join(plans, "audit/alias"), { recursive: true });

    expect((await relocate("alias", "work/renamed")).code).toBe(0);
    expect(readdirSync(join(plans, "audit"))).toEqual(["alias"]);
  });

  test("a failed rename puts back the record it found", async () => {
    const before = `${join(root, "elsewhere")}\t${join(root, "far/away/Demo")}\t5\n`;
    writeFileSync(join(plans, "relocations.tsv"), before);
    renameFolder = () => {
      throw new Error("EACCES: permission denied");
    };

    const result = await relocate("work/Demo", "far/away/Demo");

    expect(result.code).toBe(1);
    expect(readFileSync(join(plans, "relocations.tsv"), "utf8")).toBe(before);
  });

  test("a scan held for less than the wait runs once it is free", async () => {
    const holder = tryLock(join(plans, ".sessions.lock"), () => Bun.sleep(100));
    const result = await relocate("work/Demo", "work/renamed");
    await holder;

    expect(result.code).toBe(0);
    expect(existsSync(join(root, "work/renamed"))).toBe(true);
  });

  test("a second run keeps the first run's answer of no project", async () => {
    const scratch = join(root, "work/Scratch");
    const side = join(root, "work/side");
    await makeCheckout(scratch);
    await fixtureGit(scratch, ["worktree", "add", "-q", "../side", "-b", "feat/side"]);
    await recordAt(checkout, "Other");

    chmodSync(join(side, ".git"), 0o444);
    chmodSync(side, 0o555);
    expect((await relocate("work/Scratch", "other/Demo")).code).toBe(1);

    chmodSync(side, 0o755);
    chmodSync(join(side, ".git"), 0o644);
    const again = await relocate("work/Scratch", "other/Demo");

    expect(again.code).toBe(0);
    expect(again.stdout).not.toContain("recorded");
    expect(await recordedPath()).toBeUndefined();
  });

  test.skipIf(!relativePaths)(
    "a second run finds worktrees git records by relative paths",
    async () => {
      const side = join(root, "work/side");
      await fixtureGit(checkout, [
        "worktree",
        "add",
        "-q",
        "--relative-paths",
        "../side",
        "-b",
        "feat/side",
      ]);

      expect(readFileSync(join(checkout, ".git/worktrees/side/gitdir"), "utf8")).not.toStartWith(
        "/",
      );

      chmodSync(join(side, ".git"), 0o444);
      chmodSync(side, 0o555);
      expect((await relocate("work/Demo", "work/deep/er/renamed")).code).toBe(1);

      chmodSync(side, 0o755);
      chmodSync(join(side, ".git"), 0o644);
      const again = await relocate("work/Demo", "work/deep/er/renamed");

      expect(again.stdout).toContain("repaired 1 worktrees\n");
      expect(again.code).toBe(0);
      expect(await fixtureGit(side, ["status", "--short"])).toBe("");
    },
  );

  test("a record it cannot read is a relocate: line", async () => {
    mkdirSync(join(plans, "relocations.tsv"));
    const result = await relocate("work/Demo", "work/renamed");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^relocate: /);
    expect(existsSync(checkout)).toBe(true);
  });
});

describe("a relocation carries Claude folders", () => {
  test("the checkout's folder and a subdirectory's go to the names <to> gives", async () => {
    const own = transcriptAt(claudeFolder(checkout), checkout);
    const sub = transcriptAt(claudeFolder(join(checkout, "sub")), join(checkout, "sub"));
    mkdirSync(join(claudeFolder(checkout), "memory"));
    writeFileSync(join(claudeFolder(checkout), "memory/MEMORY.md"), "kept\n");

    const to = join(root, "work/org/demo");
    const result = await relocate("work/Demo", "work/org/demo");

    expect(result).toEqual({
      code: 0,
      stdout: [
        `moved ${checkout} to ${to}`,
        "repaired 0 worktrees",
        `carried ${claudeFolder(checkout)} to ${claudeFolder(to)}`,
        `carried ${claudeFolder(join(checkout, "sub"))} to ${claudeFolder(join(to, "sub"))}`,
        "",
      ].join("\n"),
      stderr: "",
    });

    expect(readdirSync(claudeProjects()).sort()).toEqual(
      [encodedName(to), encodedName(join(to, "sub"))].sort(),
    );

    expect(readFileSync(join(claudeFolder(to), "memory/MEMORY.md"), "utf8")).toBe("kept\n");
    expect(existsSync(join(claudeFolder(to), "session.jsonl"))).toBe(true);
    expect(existsSync(join(claudeFolder(join(to, "sub")), "session.jsonl"))).toBe(true);
    expect([existsSync(own), existsSync(sub)]).toEqual([false, false]);
  });

  test("a second relocation carries what the first carried", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const middle = join(root, "work/middle");
    const last = join(root, "work/last");

    expect((await relocate("work/Demo", "work/middle")).code).toBe(0);
    const second = await relocate("work/middle", "work/last");

    expect(second.code).toBe(0);
    expect(second.stdout).toContain(`carried ${claudeFolder(middle)} to ${claudeFolder(last)}\n`);
    expect(readdirSync(claudeProjects())).toEqual([encodedName(last)]);
  });

  test("a dry run names the carry and moves no folder", async () => {
    const own = transcriptAt(claudeFolder(checkout), checkout);
    const to = join(root, "work/back");
    const result = await relocate("work/Demo", "work/back", "--dry-run");

    expect(result.stdout).toContain(`carried ${claudeFolder(checkout)} to ${claudeFolder(to)}\n`);
    expect(existsSync(own)).toBe(true);
    expect(existsSync(claudeFolder(to))).toBe(false);
  });

  test("a target holding only directories is removed to make way", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const to = join(root, "work/back");
    mkdirSync(join(claudeFolder(to), "empty/deeper"), { recursive: true });

    const result = await relocate("work/Demo", "work/back");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`carried ${claudeFolder(checkout)} to ${claudeFolder(to)}\n`);
    expect(readdirSync(claudeFolder(to))).toEqual(["session.jsonl"]);
  });

  test("a source that is its own target under another spelling takes the new spelling", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const to = join(root, "work/demo");
    const result = await relocate("work/Demo", "work/demo");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`carried ${claudeFolder(checkout)} to ${claudeFolder(to)}\n`);
    expect(readdirSync(claudeProjects())).toEqual([encodedName(to)]);
    expect(readdirSync(claudeFolder(to))).toEqual(["session.jsonl"]);
  });

  test("a folder whose target is another folder still to be carried goes second", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    transcriptAt(claudeFolder(join(checkout, "sub")), join(checkout, "sub"), "inner");

    const to = join(root, "work/Demo-sub");
    expect(claudeFolder(to)).toBe(claudeFolder(join(checkout, "sub")));

    const result = await relocate("work/Demo", "work/Demo-sub");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      [
        `carried ${claudeFolder(to)} to ${claudeFolder(join(to, "sub"))}`,
        `carried ${claudeFolder(checkout)} to ${claudeFolder(to)}`,
        "",
      ].join("\n"),
    );

    expect(readdirSync(claudeFolder(to))).toEqual(["session.jsonl"]);
    expect(readdirSync(claudeFolder(join(to, "sub")))).toEqual(["inner.jsonl"]);
  });

  test("a checkout with no Claude folder prints no carried line", async () => {
    transcriptAt(claudeFolder(join(root, "work/Other")), join(root, "work/Other"));
    const result = await relocate("work/Demo", "work/back");

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("carried");
    expect(readdirSync(claudeProjects())).toEqual([encodedName(join(root, "work/Other"))]);
  });

  test("with no Claude projects directory the step is skipped", async () => {
    const result = await relocate("work/Demo", "work/back");

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("carried");
    expect(existsSync(claudeProjects())).toBe(false);
  });

  test("a folder named for a subdirectory with no evidence gets a left line", async () => {
    const folder = claudeFolder(join(checkout, "sub"));
    mkdirSync(join(folder, "memory"), { recursive: true });

    const result = await relocate("work/Demo", "work/back");

    expect(result.code).toBe(0);
    expect(result.stdout).toEndWith(`left ${folder}: no transcript in it records a directory\n`);
    expect(readdirSync(folder)).toEqual(["memory"]);
  });

  test("a folder shared with another directory stays with a left line", async () => {
    const folder = claudeFolder(checkout);
    transcriptAt(folder, checkout);
    transcriptAt(folder, "/elsewhere", "other");

    const result = await relocate("work/Demo", "work/moved");

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("carried");
    expect(result.stdout).toContain(
      `left ${folder}: it also holds transcripts recorded at /elsewhere\n`,
    );

    expect(readdirSync(folder).sort()).toEqual(["other.jsonl", "session.jsonl"]);
  });

  test("a folder of a sibling directory is passed over in silence", async () => {
    const sibling = join(root, "work/Demo-old");
    transcriptAt(claudeFolder(sibling), sibling);

    const result = await relocate("work/Demo", "work/moved");

    expect(result.stdout).not.toContain(claudeFolder(sibling));
    expect(existsSync(claudeFolder(sibling))).toBe(true);
  });

  test("a folder spelled in another case is carried only where the disk folds case", async () => {
    const lower = join(root, "work/demo");
    const folder = join(claudeProjects(), encodedName(lower));
    transcriptAt(folder, lower);

    const to = join(root, "work/moved");
    const result = await relocate("work/Demo", "work/moved");

    expect(result.code).toBe(0);

    if (foldsCase(root)) {
      expect(result.stdout).toContain(`carried ${folder} to ${claudeFolder(to)}\n`);
      expect(existsSync(folder)).toBe(false);
    } else {
      expect(result.stdout).not.toContain("carried");
      expect(existsSync(folder)).toBe(true);
    }
  });

  test("a second run carries what the first left behind", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const to = join(root, "work/moved");
    renameFolder = (from, into) => {
      renameSync(from, into);
      chmodSync(claudeProjects(), 0o555);
    };

    try {
      const first = await relocate("work/Demo", "work/moved");
      expect(first.code).toBe(1);
      expect(first.stderr).toMatch(/^relocate: carry: cannot carry /m);

      const dry = await relocate("work/Demo", "work/moved", "--dry-run");
      expect(dry.code).toBe(1);
      expect(dry.stderr).toMatch(/^relocate: carry: cannot write /m);
      expect(dry.stdout).not.toContain("carried");
    } finally {
      chmodSync(claudeProjects(), 0o755);
      renameFolder = undefined;
    }

    const second = await relocate("work/Demo", "work/moved");

    expect(second.code).toBe(0);
    expect(second.stdout).toContain(`carried ${claudeFolder(checkout)} to ${claudeFolder(to)}\n`);
    expect(readdirSync(claudeProjects())).toEqual([encodedName(to)]);
  });

  test("a second run through an alias claims no folder named for the alias", async () => {
    const alias = join(root, "alias");
    symlinkSync(checkout, alias);
    mkdirSync(join(claudeFolder(alias), "memory"), { recursive: true });

    for (const _ of [1, 2]) {
      const result = await relocate("alias", "work/moved");
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain("carried");
    }

    rmSync(alias);
    const again = await relocate("alias", "work/moved");

    expect(again.code).toBe(0);
    expect(again.stdout).not.toContain("carried");

    await makeCheckout(checkout);
    mkdirSync(join(claudeFolder(checkout), "memory"), { recursive: true });
    const replaced = await relocate("alias", "work/moved");

    expect(replaced.code).toBe(0);
    expect(replaced.stdout).not.toContain("carried");
    expect(readdirSync(claudeFolder(checkout))).toEqual(["memory"]);

    expect(readdirSync(claudeFolder(alias))).toEqual(["memory"]);
  });

  test("a second run after a case only move carries what the first left behind", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const to = join(root, "work/demo");
    renameFolder = (from, into) => {
      renameSync(from, into);
      chmodSync(claudeProjects(), 0o555);
    };

    try {
      expect((await relocate("work/Demo", "work/demo")).code).toBe(1);
    } finally {
      chmodSync(claudeProjects(), 0o755);
      renameFolder = undefined;
    }

    const second = await relocate("work/Demo", "work/demo");

    expect(second.code).toBe(0);
    expect(second.stdout).toContain(`carried ${claudeFolder(checkout)} to ${claudeFolder(to)}\n`);
    expect(readdirSync(claudeProjects())).toEqual([encodedName(to)]);
  });

  test("a target it cannot clear fails the step instead of passing as taken", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const to = join(root, "work/back");
    const held = join(claudeFolder(to), "held");
    mkdirSync(join(held, "inner"), { recursive: true });
    chmodSync(held, 0o555);

    try {
      const dry = await relocate("work/Demo", "work/back", "--dry-run");
      expect(dry.code).toBe(1);
      expect(dry.stdout).not.toContain("carried");

      const result = await relocate("work/Demo", "work/back");

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/^relocate: carry: cannot carry /m);
      expect(existsSync(claudeFolder(checkout))).toBe(true);
    } finally {
      chmodSync(held, 0o755);
    }
  });

  test("an empty folder already named for <to> makes way for the checkout's folder", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const to = join(root, "work/Demo-new");
    mkdirSync(claudeFolder(to), { recursive: true });

    const result = await relocate("work/Demo", "work/Demo-new");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`carried ${claudeFolder(checkout)} to ${claudeFolder(to)}\n`);
    expect(result.stdout).not.toContain("left");
    expect(readdirSync(claudeFolder(to))).toEqual(["session.jsonl"]);
  });

  test("a second run reaches a checkout its old path now links to", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const to = join(root, "work/moved");
    renameFolder = (from, into) => {
      renameSync(from, into);
      chmodSync(claudeProjects(), 0o555);
    };

    try {
      expect((await relocate("work/Demo", "work/moved")).code).toBe(1);
    } finally {
      chmodSync(claudeProjects(), 0o755);
      renameFolder = undefined;
    }

    symlinkSync(to, checkout);
    const second = await relocate("work/Demo", "work/moved");

    expect(second.code).toBe(0);
    expect(second.stdout).toContain(`carried ${claudeFolder(checkout)} to ${claudeFolder(to)}\n`);
  });

  test("a matching dangling symlink gets a left line and a matching file is passed over", async () => {
    mkdirSync(claudeProjects(), { recursive: true });
    const link = `${claudeFolder(checkout)}-gone`;
    symlinkSync(join(root, "missing"), link);
    writeFileSync(`${claudeFolder(checkout)}-file`, "x\n");

    const result = await relocate("work/Demo", "work/moved");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`left ${link}: it is a symlink\n`);
    expect(result.stdout).not.toContain("-file");
  });

  test("a dry run names a folder holding a transcript it cannot read as left", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const unread = transcriptAt(claudeFolder(checkout), "/elsewhere", "other");
    chmodSync(unread, 0o000);

    try {
      const result = await relocate("work/Demo", "work/moved", "--dry-run");

      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`left ${claudeFolder(checkout)}: cannot read ${unread}\n`);
      expect(existsSync(claudeFolder(checkout))).toBe(true);
    } finally {
      chmodSync(unread, 0o644);
    }
  });

  test("a linked worktree's own folder stays while the worktree's folder is gone", async () => {
    const dotted = join(root, "work/A.B");
    await makeCheckout(dotted);
    await fixtureGit(dotted, ["worktree", "add", "-q", "../A-B", "-b", "feat/side"]);
    renameSync(join(root, "work/A-B"), join(root, "away"));

    const shared = claudeFolder(dotted);
    mkdirSync(join(shared, "memory"), { recursive: true });

    for (const _ of [1, 2]) {
      const result = await relocate("work/A.B", "work/moved");
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain("carried");
    }

    expect(readdirSync(shared)).toEqual(["memory"]);
  });

  test("a linked worktree's own folder stays when it encodes like the checkout", async () => {
    const dotted = join(root, "work/A.B");
    await makeCheckout(dotted);
    await fixtureGit(dotted, ["worktree", "add", "-q", "../A-B", "-b", "feat/side"]);

    const shared = claudeFolder(dotted);
    expect(shared).toBe(claudeFolder(join(root, "work/A-B")));
    mkdirSync(join(shared, "memory"), { recursive: true });

    const result = await relocate("work/A.B", "work/moved");

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("carried");
    expect(readdirSync(shared)).toEqual(["memory"]);
  });
});

const statePath = () => join(root, "home/.claude.json");
function writeState(text: string): void {
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(statePath(), text);
}

function hostState(at: string): string {
  const projects = { [at]: { hasTrustDialogAccepted: true }, "/elsewhere": {}, [`${at}/sub`]: {} };
  const githubRepoPaths = { "acme/demo": [at, "/elsewhere"] };
  return `${JSON.stringify({ numStartups: 7, projects, githubRepoPaths }, null, 2)}\n`;
}

function movedState(text: string, from: string, to: string): string {
  return text.replaceAll(`"${from}`, `"${to}`);
}

describe("relocate", () => {
  test("moves the checkout's Claude entries and keeps every other byte", async () => {
    const text = hostState(checkout);
    writeState(text);

    const to = join(root, "work/org/demo");
    const expected = {
      code: 0,
      stdout: `moved ${checkout} to ${to}\nrepaired 0 worktrees\nrewrote ${statePath()}: 3 entries\n`,
      stderr: "",
    };

    expect(await relocate("--dry-run", "work/Demo", "work/org/demo")).toEqual(expected);
    expect(readFileSync(statePath(), "utf8")).toBe(text);

    expect(await relocate("work/Demo", "work/org/demo")).toEqual(expected);
    expect(readFileSync(statePath(), "utf8")).toBe(movedState(text, checkout, to));
  });

  test("a case only move respells the checkout's entry", async () => {
    const text = JSON.stringify({ projects: { [checkout]: { kept: true } } });
    writeState(text);

    const to = join(root, "work/demo");
    const result = await relocate("work/Demo", "work/demo");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`rewrote ${statePath()}: 1 entries\n`);
    expect(readFileSync(statePath(), "utf8")).toBe(text.replace(checkout, to));
  });

  test("a second run after a case only move leaves the respelled entry", async () => {
    writeState(JSON.stringify({ projects: { [checkout]: {} } }));
    expect((await relocate("work/Demo", "work/demo")).code).toBe(0);

    const moved = readFileSync(statePath(), "utf8");
    const again = await relocate("work/Demo", "work/demo");

    expect(again.code).toBe(0);
    expect(again.stdout).not.toContain("rewrote");
    expect(readFileSync(statePath(), "utf8")).toBe(moved);
  });

  test("a moved key holding an escaped lone surrogate keeps it escaped", async () => {
    writeState(JSON.stringify({ projects: { [`${checkout}/sub\ud800`]: {} } }));

    const result = await relocate("work/Demo", "work/renamed");

    expect(result.code).toBe(0);
    expect(readFileSync(statePath(), "utf8")).toBe(
      JSON.stringify({ projects: { [`${join(root, "work/renamed")}/sub\ud800`]: {} } }),
    );
  });

  test("a dry run under a symlinked home prints what the run prints", async () => {
    writeState(hostState(checkout));
    symlinkSync(join(root, "home"), join(root, "linked"));
    env = { ...env, HOME: join(root, "linked") };

    const dry = await relocate("--dry-run", "work/Demo", "work/renamed");
    const real = await relocate("work/Demo", "work/renamed");

    expect(dry.code).toBe(0);
    expect(dry).toEqual(real);
    expect(real.stdout).toContain(`rewrote ${join(root, "linked/.claude.json")}: 3 entries\n`);
  });

  test("refuses a state file it cannot parse before the checkout moves", async () => {
    writeState(`{"projects": {${JSON.stringify(checkout)}: {}}`);
    expectRefused(await relocate("work/Demo", "work/renamed"), /\.claude\.json: cannot parse it/);
  });

  test("a state file under a config folder that does not exist is skipped", async () => {
    env = { ...env, CLAUDE_CONFIG_DIR: join(root, "missing") };

    const result = await relocate("work/Demo", "work/renamed");

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("rewrote");
  });

  test("moves a claude entry spelled in another case", async () => {
    const lower = join(root, "work/demo");
    const text = JSON.stringify({ projects: { [`${lower}/sub`]: { kept: true } } });
    writeState(text);

    const to = join(root, "work/moved");
    const result = await relocate("work/Demo", "work/moved");

    expect(result.code).toBe(0);

    if (foldsCase(root)) {
      expect(result.stdout).toContain(`rewrote ${statePath()}: 1 entries\n`);
      expect(readFileSync(statePath(), "utf8")).toBe(text.replace(lower, to));
    } else {
      expect(result.stdout).not.toContain("rewrote");
      expect(readFileSync(statePath(), "utf8")).toBe(text);
    }
  });

  test("finishes claude entries on a second run", async () => {
    const text = hostState(checkout);
    writeState(text);
    renameFolder = (from, to) => {
      writeFileSync(statePath(), "{");
      renameSync(from, to);
    };

    const to = join(root, "work/renamed");
    const failed = await relocate("work/Demo", "work/renamed");

    expect(failed.code).toBe(1);
    expect(failed.stderr).toMatch(/^relocate: settings: /m);
    expect(existsSync(to)).toBe(true);

    renameFolder = undefined;
    writeState(text);
    const again = await relocate("work/Demo", "work/renamed");

    expect(again).toEqual({
      code: 0,
      stdout: `moved ${checkout} to ${to}\nrepaired 0 worktrees\nrewrote ${statePath()}: 3 entries\n`,
      stderr: "",
    });

    expect(readFileSync(statePath(), "utf8")).toBe(movedState(text, checkout, to));
  });

  test("writes a state file that is a symlink at its target and keeps its mode", async () => {
    const real = join(root, "dotfiles/claude.json");
    const text = hostState(checkout);
    mkdirSync(dirname(real), { recursive: true });
    writeFileSync(real, text);
    chmodSync(real, 0o640);

    mkdirSync(join(root, "home"), { recursive: true });
    symlinkSync(real, statePath());

    expect((await relocate("work/Demo", "work/renamed")).code).toBe(0);

    expect(lstatSync(statePath()).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe(movedState(text, checkout, join(root, "work/renamed")));
    expect(statSync(real).mode & 0o777).toBe(0o640);
  });

  test("keeps tabs, \\u escapes and a number spelled 0.10 outside the moved strings", async () => {
    const key = JSON.stringify(checkout);
    const text = `{\n\t"n": 0.10,\n\t"projects": {\n\t\t${key}: {"s": "caf\\u00e9", "e": 1.0E2}\n\t},\n\t"x": "\\u002Fkept"\n}\n`;
    writeState(text);

    const result = await relocate("work/Demo", "work/renamed");

    expect(result.code).toBe(0);
    expect(readFileSync(statePath(), "utf8")).toBe(
      text.replace(key, JSON.stringify(join(root, "work/renamed"))),
    );
  });

  test("moves an entry under the given spelling of <from> under the given <to>", async () => {
    symlinkSync(join(root, "work"), join(root, "link"));
    writeState(JSON.stringify({ projects: { [join(root, "link/Demo/sub")]: {}, [checkout]: {} } }));

    const result = await relocate("link/Demo", "link/renamed");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`rewrote ${statePath()}: 2 entries\n`);
    expect(readFileSync(statePath(), "utf8")).toBe(
      JSON.stringify({
        projects: { [join(root, "link/renamed/sub")]: {}, [join(root, "work/renamed")]: {} },
      }),
    );
  });

  test("reads and edits a state file again when writeTarget reports it changed", async () => {
    const text = hostState(checkout);
    const changed = text.replace('"numStartups": 7', '"numStartups": 8');
    writeState(text);

    let calls = 0;
    writeFile = (file, content) => {
      calls++;
      if (calls === 1) writeFileSync(statePath(), changed);
      return writeTarget(file, content);
    };

    const result = await relocate("work/Demo", "work/renamed");

    expect(result.code).toBe(0);
    expect(calls).toBe(2);
    expect(readFileSync(statePath(), "utf8")).toBe(
      movedState(changed, checkout, join(root, "work/renamed")),
    );
  });

  test("fails the step on a third report of a changed file from writeTarget", async () => {
    const text = hostState(checkout);
    writeState(text);

    let calls = 0;
    writeFile = () => {
      calls++;
      return { outcome: "refused", reason: CHANGED };
    };

    const result = await relocate("work/Demo", "work/renamed");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^relocate: settings: .*\.claude\.json: /m);
    expect(result.stdout).not.toContain("rewrote");
    expect(calls).toBe(3);
    expect(readFileSync(statePath(), "utf8")).toBe(text);
  });

  test("refuses a clash before the checkout moves, in a dry run too", async () => {
    const text = JSON.stringify({ projects: { [checkout]: {}, [join(root, "work/renamed")]: {} } });
    writeState(text);

    expectRefused(await relocate("--dry-run", "work/Demo", "work/renamed"), /\.claude\.json/);
    expectRefused(await relocate("work/Demo", "work/renamed"), /\.claude\.json/);

    expect(readFileSync(statePath(), "utf8")).toBe(text);
    expect(await pinLines(checkout)).toBe("");
  });

  test("refuses a clash on the spelling facts record before the session scan", async () => {
    const alias = join(root, "alias");
    symlinkSync(checkout, alias);
    await recordAt(alias);
    writeState(JSON.stringify({ projects: { [alias]: {}, [join(root, "work/renamed")]: {} } }));

    expectRefused(await relocate("work/Demo", "work/renamed"), /\.claude\.json/);
    expect(existsSync(join(plans, "sessions-scan.db"))).toBe(false);
  });

  test("refuses a dangling state file symlink before the checkout moves", async () => {
    mkdirSync(join(root, "home"), { recursive: true });
    symlinkSync(join(root, "nowhere.json"), statePath());
    expectRefused(await relocate("work/Demo", "work/renamed"), /\.claude\.json/);
  });
});

const configPath = () => join(root, "home/.codex/config.toml");
function writeConfig(...lines: string[]): string {
  const text = `${lines.join("\n")}\n`;
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), text);
  return text;
}

describe("Codex entries", () => {
  test("moves the checkout's codex table after the claude entries, in a dry run too", async () => {
    writeState(hostState(checkout));
    const text = writeConfig(
      "# kept",
      'model = "kept"',
      `[projects."${checkout}"]`,
      'trust_level = "trusted"',
    );

    const to = join(root, "work/org/demo");
    const expected = {
      code: 0,
      stdout: `moved ${checkout} to ${to}\nrepaired 0 worktrees\nrewrote ${statePath()}: 3 entries\nrewrote ${configPath()}: 1 entries\n`,
      stderr: "",
    };

    expect(await relocate("--dry-run", "work/Demo", "work/org/demo")).toEqual(expected);
    expect(readFileSync(configPath(), "utf8")).toBe(text);

    expect(await relocate("work/Demo", "work/org/demo")).toEqual(expected);
    expect(readFileSync(configPath(), "utf8")).toBe(text.replace(checkout, to));
  });

  test("moves a codex key written in single quotes", async () => {
    const text = writeConfig(`[projects.'${checkout}']`, 'trust_level = "trusted"');

    expect((await relocate("work/Demo", "work/renamed")).code).toBe(0);
    expect(readFileSync(configPath(), "utf8")).toBe(
      text.replace(checkout, join(root, "work/renamed")),
    );
  });

  test("moves a codex header naming a table inside the checkout's table", async () => {
    const text = writeConfig(
      `[projects."${checkout}"]`,
      'trust_level = "trusted"',
      `[ projects . "${checkout}" . extra ]`,
      "x = 1",
    );

    const result = await relocate("work/Demo", "work/renamed");

    expect(result.stdout).toContain(`rewrote ${configPath()}: 1 entries\n`);
    expect(readFileSync(configPath(), "utf8")).toBe(
      text.replaceAll(checkout, join(root, "work/renamed")),
    );
  });

  test("moves the codex table of a directory inside the checkout", async () => {
    const text = writeConfig(
      `[projects."${checkout}/sub"]`,
      'trust_level = "untrusted"',
      '[projects."/elsewhere"]',
      'trust_level = "trusted"',
    );

    const result = await relocate("work/Demo", "work/renamed");

    expect(result.stdout).toContain(`rewrote ${configPath()}: 1 entries\n`);
    expect(readFileSync(configPath(), "utf8")).toBe(
      text.replace(checkout, join(root, "work/renamed")),
    );
  });

  test("writes a codex config that is a symlink at its target and keeps its mode", async () => {
    const real = join(root, "dotfiles/config.toml");
    const text = `[projects."${checkout}"]\ntrust_level = "trusted"\n`;
    mkdirSync(dirname(real), { recursive: true });
    writeFileSync(real, text);
    chmodSync(real, 0o640);

    mkdirSync(dirname(configPath()), { recursive: true });
    symlinkSync(real, configPath());

    expect((await relocate("work/Demo", "work/renamed")).code).toBe(0);

    expect(lstatSync(configPath()).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe(text.replace(checkout, join(root, "work/renamed")));
    expect(statSync(real).mode & 0o777).toBe(0o640);
  });

  test("keeps a comment and a blank line between codex tables", async () => {
    const text = writeConfig(
      `[projects."${checkout}"]   # the checkout`,
      'trust_level = "trusted"',
      "",
      "# a comment between tables",
      "",
      '[projects."/elsewhere"]',
      'trust_level = "trusted"\r',
    );

    expect((await relocate("work/Demo", "work/renamed")).code).toBe(0);
    expect(readFileSync(configPath(), "utf8")).toBe(
      text.replace(checkout, join(root, "work/renamed")),
    );
  });

  test("names a directory elsewhere in the codex config in a left line", async () => {
    const text = writeConfig(
      "[sandbox_workspace_write]",
      `writable_roots = ["${checkout}/out"]`,
      `[projects."${checkout}"]`,
      'trust_level = "trusted"',
    );

    const to = join(root, "work/renamed");
    const result = await relocate("work/Demo", "work/renamed");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`rewrote ${configPath()}: 1 entries\n`);
    expect(result.stdout).toMatch(/^left .*config\.toml: /m);
    expect(readFileSync(configPath(), "utf8")).toBe(text.replace(`"${checkout}"]`, `"${to}"]`));
  });

  test("leaves a header shaped line in a comment or a multi-line string", async () => {
    const header = `[projects."${checkout}"]`;
    const text = writeConfig(
      '[projects."\\u0000probe".keep]',
      `# example ${header}`,
      'basic = """',
      header,
      '"""',
      "literal = '''",
      header,
      "'''",
      header,
      'trust_level = "trusted"',
    );

    const to = join(root, "work/renamed");
    const kept = text.slice(0, text.lastIndexOf(header));

    expect((await relocate("work/Demo", "work/renamed")).code).toBe(0);
    expect(readFileSync(configPath(), "utf8")).toBe(
      `${kept}[projects."${to}"]\ntrust_level = "trusted"\n`,
    );
  });

  test("refuses a codex entry written as an array of tables before the checkout moves", async () => {
    const text = writeConfig(`[[projects."${checkout}"]]`, 'trust_level = "trusted"');

    expectRefused(
      await relocate("work/Demo", "work/renamed"),
      /config\.toml: the edit does not reach every entry it moves/,
    );

    expect(readFileSync(configPath(), "utf8")).toBe(text);
  });

  test("moves a codex header after a byte order mark", async () => {
    const text = writeConfig(`﻿[projects."${checkout}"]`, 'trust_level = "trusted"');

    expect((await relocate("work/Demo", "work/renamed")).code).toBe(0);
    expect(readFileSync(configPath(), "utf8")).toBe(
      text.replace(checkout, join(root, "work/renamed")),
    );
  });

  test("escapes a delete character in a moved codex key", async () => {
    writeConfig(`[projects."${checkout}/sub\\u007F"]`);

    expect((await relocate("work/Demo", "work/renamed")).code).toBe(0);
    expect(readFileSync(configPath(), "utf8")).toBe(
      `[projects."${join(root, "work/renamed")}/sub\\u007F"]\n`,
    );
  });

  test("writes a moved single quoted codex key in double quotes when it holds a quote", async () => {
    writeConfig(`[projects.'${checkout}']`);

    expect((await relocate("work/Demo", "work/o'brien")).code).toBe(0);
    expect(readFileSync(configPath(), "utf8")).toBe(
      `[projects.${JSON.stringify(join(root, "work/o'brien"))}]\n`,
    );
  });

  test("refuses a codex entry written as a dotted key before the checkout moves", async () => {
    const text = writeConfig(`projects."${checkout}".trust_level = "trusted"`);

    expectRefused(
      await relocate("work/Demo", "work/renamed"),
      /config\.toml: the edit does not reach every entry it moves/,
    );

    expect(readFileSync(configPath(), "utf8")).toBe(text);
  });

  test("relocate refuses a codex table already at the new path", async () => {
    const text = writeConfig(
      `[projects."${checkout}"]`,
      'trust_level = "trusted"',
      `[projects."${join(root, "work/renamed")}"]`,
      'trust_level = "untrusted"',
    );

    expectRefused(await relocate("--dry-run", "work/Demo", "work/renamed"), /config\.toml/);
    expectRefused(await relocate("work/Demo", "work/renamed"), /config\.toml/);
    expect(readFileSync(configPath(), "utf8")).toBe(text);
  });

  test("refuses a codex config it cannot parse before the checkout moves", async () => {
    writeConfig(`[projects."${checkout}"`);
    expectRefused(await relocate("work/Demo", "work/renamed"), /config\.toml: cannot parse it/);
  });
});

describe("a relocation refuses", () => {
  test("with no plans directory", async () => {
    env.PLANS_DIR = join(root, "missing");
    const result = await relocate("work/Demo", "work/back");

    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`relocate: no plans directory at ${join(root, "missing")}\n`);
  });

  test("a folder that is not a main checkout", async () => {
    mkdirSync(join(checkout, "sub"));
    expectRefused(await relocate("work/Demo/sub", "work/back"), /is not a main checkout/);
  });

  test("a linked worktree", async () => {
    await fixtureGit(checkout, ["worktree", "add", "-q", "../side", "-b", "feat/side"]);
    expectRefused(await relocate("work/side", "work/back"), /linked worktree/);
  });

  test("a checkout whose core.worktree is set", async () => {
    await fixtureGit(checkout, ["config", "core.worktree", checkout]);
    expectRefused(await relocate("work/Demo", "work/back"), /its core\.worktree is set/);
  });

  test("a checkout whose worktree config sets core.worktree", async () => {
    await fixtureGit(checkout, ["config", "extensions.worktreeConfig", "true"]);
    await fixtureGit(checkout, ["config", "--worktree", "core.worktree", checkout]);
    expectRefused(await relocate("work/Demo", "work/back"), /its core\.worktree is set/);
  });

  test("a checkout whose .git is a symlink", async () => {
    const linked = join(root, "work/Linked");
    mkdirSync(linked);
    symlinkSync(join(checkout, ".git"), join(linked, ".git"));
    expectRefused(await relocate("work/Linked", "work/back"), /its \.git is a symlink/);
  });

  test("<to> that is <from>", async () => {
    expectRefused(await relocate("work/Demo", "work/Demo/"), /work\/Demo is .*work\/Demo$/m);
  });

  test("a Claude folder whose target is taken, in a dry run too", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    const taken = join(claudeFolder(join(root, "work/taken")), "kept");
    mkdirSync(dirname(taken), { recursive: true });
    writeFileSync(taken, "kept\n");

    for (const flags of [["--dry-run"], []]) {
      const result = await relocate("work/Demo", "work/taken", ...flags);
      expectRefused(result, new RegExp(`${dirname(taken)} is taken`));
    }

    expect(readFileSync(taken, "utf8")).toBe("kept\n");
  });

  test("a Claude projects directory it cannot write, in a dry run too", async () => {
    transcriptAt(claudeFolder(checkout), checkout);
    chmodSync(claudeProjects(), 0o555);

    try {
      for (const flags of [["--dry-run"], []])
        expectRefused(
          await relocate("work/Demo", "work/moved", ...flags),
          new RegExp(`cannot write ${claudeProjects()}`),
        );
    } finally {
      chmodSync(claudeProjects(), 0o755);
    }
  });

  test("two Claude folders bound for one name", async () => {
    const sub = join(checkout, "sub");
    transcriptAt(claudeFolder(join(checkout, "old")), sub);
    transcriptAt(claudeFolder(sub), sub);

    const bound = claudeFolder(join(root, "work/moved/sub"));
    expectRefused(await relocate("work/Demo", "work/moved"), new RegExp(`goes to ${bound} too`));
  });

  test("<to> that is taken", async () => {
    mkdirSync(join(root, "work/taken"));
    expectRefused(await relocate("work/Demo", "work/taken"), /work\/taken is taken/);
  });

  test("<to> on another volume", async () => {
    expectRefused(
      await relocate("work/Demo", "/dev/skills-relocate-test/Demo"),
      /is on another volume/,
    );
  });

  test("a path holding a tab or a newline", async () => {
    expectRefused(await relocate("work/Demo", "work/a\tb"), /a path holds a tab or a newline/);
    expectRefused(await relocate("work/Demo", "work/a\nb"), /a path holds a tab or a newline/);
    expectRefused(await relocate("work/De\tmo", "work/back"), /a path holds a tab or a newline/);
  });

  test("<to> reached through a link into <from>", async () => {
    mkdirSync(join(root, "archive"));
    symlinkSync(join(root, "archive"), join(checkout, "out"));
    symlinkSync(checkout, join(root, "mirror"));

    expectRefused(await relocate("work/Demo", "mirror/out/renamed"), /lies inside/);
  });

  test("<to> reached through a link to a link inside <from>", async () => {
    mkdirSync(join(root, "archive"));
    symlinkSync(join(root, "archive"), join(checkout, "out"));
    symlinkSync(join(checkout, "out"), join(root, "shortcut"));

    expectRefused(await relocate("work/Demo", "shortcut/new"), /lies inside/);
  });

  test("<to> through a link whose text passes through <from>", async () => {
    mkdirSync(join(root, "work/archive"));
    symlinkSync(`${checkout}/../archive`, join(root, "work/shortcut"));
    expectRefused(await relocate("work/Demo", "work/shortcut/New"), /lies inside/);
  });

  test("<plans> reached through a link into <from>", async () => {
    mkdirSync(join(root, "store/Demo"), { recursive: true });
    symlinkSync(join(root, "store"), join(checkout, "plans"));
    symlinkSync(checkout, join(root, "mirror"));
    env.PLANS_DIR = join(root, "mirror/plans");

    const result = await relocate("work/Demo", "work/back");

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/mirror\/plans lies inside/);
    expect(existsSync(checkout)).toBe(true);
  });

  test("<to> under a dangling link, in a dry run too", async () => {
    symlinkSync(join(root, "nowhere"), join(root, "dead"));

    expectRefused(await relocate("work/Demo", "dead/New"), /dead is not a directory/);
    expectRefused(await relocate("--dry-run", "work/Demo", "dead/New"), /dead is not a directory/);
    expect(await pinLines(checkout)).toBe("");
  });

  test("a linked worktree it cannot inspect", async () => {
    const side = join(root, "work/side");
    await fixtureGit(checkout, ["worktree", "add", "-q", "../side", "-b", "feat/side"]);
    chmodSync(side, 0o000);
    const result = await relocate("work/Demo", "work/back");
    chmodSync(side, 0o755);

    expectRefused(result, /cannot inspect .*side/);
  });

  test("a path that climbs out of a symlink with ..", async () => {
    mkdirSync(join(root, "elsewhere/inner"), { recursive: true });
    symlinkSync(join(root, "elsewhere/inner"), join(root, "work/hop"));
    expectRefused(await relocate("work/hop/../Demo", "work/back"), /climbs out of a symlink/);
  });

  test("a path ending in /. or /.. that crosses no symlink", async () => {
    const result = await relocate("work/Demo/.", "work/x/../renamed");
    expect(result.code).toBe(0);
    expect(existsSync(join(root, "work/renamed/.git"))).toBe(true);
  });

  test("an active skills config inside <from>", async () => {
    env.SKILLS_CONF = join(checkout, "skills.conf");
    expectRefused(await relocate("work/Demo", "work/back"), /skills\.conf lies inside/);
  });

  test("a checkout an earlier move left unfinished", async () => {
    writeFileSync(join(plans, "relocations.tsv"), `${join(root, "old")}\t${checkout}\t\n`);

    const result = await relocate("work/Demo", "work/back");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`run skills relocate ${join(root, "old")} ${checkout} first`);
    expect(existsSync(checkout)).toBe(true);
  });

  test("<to> inside <from>", async () => {
    expectRefused(await relocate("work/Demo", "work/Demo/x/y"), /work\/Demo\/x\/y lies inside/);
    expect(existsSync(join(checkout, "x"))).toBe(false);
  });

  test("a linked worktree inside <from>", async () => {
    await fixtureGit(checkout, ["worktree", "add", "-q", "inner", "-b", "feat/inner"]);
    expectRefused(await relocate("work/Demo", "work/back"), /lies inside/);
  });

  test("an old or new folder name a linked worktree has", async () => {
    await fixtureGit(checkout, ["worktree", "add", "-q", "../wt/back", "-b", "feat/back"]);
    expectRefused(await relocate("work/Demo", "work/BACK"), /has the folder name/);

    await fixtureGit(checkout, ["worktree", "add", "-q", "../wt/demo", "-b", "feat/demo"]);
    expectRefused(await relocate("work/Demo", "work/other"), /has the folder name/);
  });

  test("<plans> inside <from>", async () => {
    env.PLANS_DIR = join(checkout, "plans");
    mkdirSync(env.PLANS_DIR);

    const result = await relocate("work/Demo", "work/back");

    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`relocate: ${env.PLANS_DIR} lies inside ${checkout}\n`);
  });

  test("the Claude projects directory or a Host settings file inside <from>", async () => {
    env.CLAUDE_CONFIG_DIR = join(checkout, "claude");
    expectRefused(await relocate("work/Demo", "work/back"), /claude.* lies inside/);

    delete env.CLAUDE_CONFIG_DIR;
    env.CODEX_HOME = join(checkout, "codex");
    expectRefused(await relocate("work/Demo", "work/back"), /codex\/config\.toml lies inside/);
  });

  test("a skills checkout the running CLI lives in", async () => {
    source = join(checkout, "packages/cli/src");
    expectRefused(await relocate("work/Demo", "work/back"), /the running skills CLI lives in it/);
  });

  test("a skills checkout an installed agents link points into", async () => {
    env.AGENTS_DIR = join(root, "agents");
    mkdirSync(env.AGENTS_DIR);
    mkdirSync(join(checkout, "skills/plans"), { recursive: true });
    symlinkSync(join(checkout, "skills/plans"), join(env.AGENTS_DIR, "plans"));

    expectRefused(await relocate("work/Demo", "work/back"), /agents\/plans points into it/);
  });

  test("a skills checkout a relative link in a symlinked agents directory points into", async () => {
    const real = join(root, "install/agents");
    mkdirSync(real, { recursive: true });
    mkdirSync(join(checkout, "skills/plans"), { recursive: true });

    symlinkSync("../../work/Demo/skills/plans", join(real, "plans"));
    symlinkSync(real, join(root, "agents"));
    env.AGENTS_DIR = join(root, "agents");

    expectRefused(await relocate("work/Demo", "work/back"), /agents\/plans points into it/);
  });

  test("a skills checkout a dangling agents link points into", async () => {
    env.AGENTS_DIR = join(root, "agents");
    mkdirSync(env.AGENTS_DIR);
    symlinkSync(join(checkout, "skills/gone"), join(env.AGENTS_DIR, "gone"));

    expectRefused(await relocate("work/Demo", "work/back"), /agents\/gone points into it/);
  });

  test("while a process works in the checkout", async () => {
    const sleeper = Bun.spawn(["sleep", "30"], { cwd: checkout });
    try {
      await Bun.sleep(300);

      const result = await relocate("work/Demo", "work/back");
      expectRefused(result, /works in/);
      expect(result.stderr).toContain(`process ${sleeper.pid} works in ${checkout}`);
    } finally {
      sleeper.kill();
    }
  });

  test("when it cannot list process working directories", async () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    symlinkSync(Bun.which("git")!, join(bin, "git"));
    env.PATH = bin;

    expectRefused(await relocate("work/Demo", "work/back"), /lsof not found/);
  });

  test("when the pin cannot be written, in a dry run too", async () => {
    writeFileSync(join(checkout, ".git/config.lock"), "");
    expectRefused(await relocate("work/Demo", "work/back"), /cannot pin .* to Demo/);
    expectRefused(await relocate("--dry-run", "work/Demo", "work/back"), /cannot pin .* to Demo/);
  });

  test("a dry run whose pin git could not write", async () => {
    chmodSync(join(checkout, ".git"), 0o555);
    const result = await relocate("--dry-run", "work/Demo", "work/back");
    chmodSync(join(checkout, ".git"), 0o755);

    expectRefused(result, /cannot pin .* to Demo/);
  });

  test("a folder it cannot write, in a dry run too", async () => {
    chmodSync(dirname(checkout), 0o555);
    const result = await relocate("work/Demo", "far/away/Demo");
    const dry = await relocate("--dry-run", "work/Demo", "far/away/Demo");
    chmodSync(dirname(checkout), 0o755);

    expectRefused(result, /cannot write .*work/);
    expectRefused(dry, /cannot write .*work/);
  });

  test("when the rename fails, removing the rows and the parents it made", async () => {
    renameFolder = () => {
      throw new Error("EACCES: permission denied");
    };

    const result = await relocate("work/Demo", "far/away/Demo");

    expectRefused(result, /cannot move .*work\/Demo: EACCES/);
    expect(existsSync(join(root, "far"))).toBe(false);
    expect(existsSync(join(plans, "relocations.tsv"))).toBe(false);
  });

  test("a <from> that is gone with no relocation of its own", async () => {
    expectRefused(await relocate("work/Gone", "work/back"), /work\/Gone does not exist/);
  });

  test("a usage error exits 2", async () => {
    const result = await relocate("work/Demo");
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(`usage: ${usage}\n`);
  });
});
