import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readPlans } from "../plans/projection.ts";
import { openStore } from "../plans/store.ts";
import { checkoutIs, detectProject } from "../project.ts";
import {
  captureIo,
  fixtureGit,
  fixtureGitEnv,
  storedRows,
  writeFixture,
} from "../test/fixtures.ts";
import { removeTemporary, runCommand, suiteEnvironment } from "../test/process.ts";
import { hub, machine, runCleanup, sync } from "../test/hub-machines.ts";
import { init } from "../hub/enroll.ts";

const bin = resolve(import.meta.dir, "../../../../skills/playbook/bin/renga");
const header = "id\tslug\tstatus\tpri\teffort\tblocked_by\tctx\tbranch\tupdated\tnote\n";

let temporary: string;

let home: string;
let plans: string;
let repo: string;
let root: string;
let conf: string;

beforeEach(async () => {
  temporary = await mkdtemp(join(tmpdir(), "renga-session-"));

  home = join(temporary, "home");
  plans = join(temporary, "plans");
  repo = join(temporary, "repo");
  root = join(temporary, "fixture/skills");
  conf = join(temporary, "renga.conf");

  for (const directory of [home, plans, repo]) await mkdir(directory);

  await fixtureGit(repo, ["init", "-q", "-b", "main"]);
  await fixtureGit(repo, [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  ]);

  await writeFixture(
    root,
    "greptile/SKILL.md",
    "---\nname: greptile\ndescription: Greptile review loop.\noptional: true\nrequires: prs\n---\n",
  );
});

afterEach(async () => {
  await removeTemporary(temporary);
});

async function brief(content?: string, cwd = repo, overrides: NodeJS.ProcessEnv = {}) {
  if (content !== undefined) await writeFile(conf, content);

  const env: NodeJS.ProcessEnv = {
    ...suiteEnvironment(),
    AGENTS_DIR: undefined,
    CI: undefined,
    HOME: home,
    PLANS_DIR: plans,
    RENGA_CONF: conf,
    AGENT_HOOKS: "1",
    RENGA_AUTO_UPDATE: "0",
    RENGA_MACHINE_REFRESH: "0",
    ...overrides,
  };

  const result = await runCommand([bin, "--root", root, "hook", "session-start"], { cwd, env });
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");

  return result.stdout;
}

async function context(
  content?: string,
  cwd = repo,
  overrides: NodeJS.ProcessEnv = {},
): Promise<string> {
  const output = await brief(content, cwd, overrides);
  const payload = JSON.parse(output);
  expect(payload.hookSpecificOutput.hookEventName).toBe("SessionStart");
  const text: string = payload.hookSpecificOutput.additionalContext;
  expect(text.split("\n").filter((line) => line.startsWith("Delivery:"))).toHaveLength(1);

  return text;
}

async function index(rows: string, project = "repo") {
  await writeFixture(plans, `${project}/index.tsv`, header + rows, "deleted");
}

async function pinOf(cwd: string): Promise<string> {
  const read = await runCommand(["git", "config", "--local", "--get-all", "renga.project"], {
    cwd,
    env: fixtureGitEnv(),
  });

  return read.stdout;
}

describe("SessionBrief case ledger", () => {
  test("test_no_config_is_hands_off", async () => {
    expect(await context()).toBe("Delivery: hands-off\nBranch: main  (0 changed, 0 untracked)");
  });

  test("test_prs_lists_active_extension", async () => {
    expect((await context("DELIVERY=prs\nWITH=greptile\n")).split("\n")[0]).toBe(
      "Delivery: prs, with greptile",
    );
  });

  test("test_hands_off_names_dropped_extension", async () => {
    expect((await context("DELIVERY=hands-off\nWITH=greptile\n")).split("\n")[0]).toBe(
      "Delivery: hands-off (greptile dropped: requires DELIVERY=prs)",
    );
  });

  test("test_notes_join_in_order", async () => {
    expect((await context("DELIVERY=hands-off\nWITH=greptile missing\n")).split("\n")[0]).toBe(
      "Delivery: hands-off (greptile dropped: requires DELIVERY=prs; missing dropped: not installed)",
    );
  });

  test("test_outside_git_is_only_the_delivery_line", async () => {
    const outside = join(temporary, "outside");
    await mkdir(outside);
    expect(await context(undefined, outside)).toBe("Delivery: hands-off");
  });

  test("test_review_plan_counts_as_open", async () => {
    await index(
      "001\ttodo\tTODO\tP1\tS\t-\t-\t-\t2026-09-26\t-\n002\treview\tREVIEW\tP1\tS\t-\t-\tfeat/review\t2026-09-26\t-\n003\tdone\tDONE\tP1\tS\t-\t-\t-\t2026-09-26\t-\n004\tdropped\tDROPPED\tP1\tS\t-\t-\t-\t2026-09-26\t-\n",
    );

    expect(await context()).toContain(`${plans}/repo: 2 open. Run /plans for the frontier.`);
  });

  test("test_linked_worktree_uses_main_checkout_project", async () => {
    const worktree = join(temporary, "wt/t3code-0000");
    await mkdir(join(temporary, "wt"));
    await fixtureGit(repo, ["worktree", "add", "-q", "-b", "linked", worktree]);
    await index("001\tready\tTODO\tP1\tS\t-\t-\t-\t2026-09-26\t-\n", "Repo");

    expect(await context(undefined, worktree)).toContain(
      `${plans}/Repo: 1 open. Run /plans for the frontier.`,
    );
  });

  test("AGENT_HOOKS=0 prints nothing", async () => {
    expect(await brief(undefined, repo, { AGENT_HOOKS: "0" })).toBe("");
  });

  test("stdout is one JSON line with no payload on stdin", async () => {
    const output = await brief();

    expect(output.split("\n")).toHaveLength(2);
    expect(output.endsWith("\n")).toBe(true);
    expect(Object.keys(JSON.parse(output))).toEqual(["hookSpecificOutput"]);
  });

  test("session cwd env and Bun preload cannot silence or pollute the JSON line", async () => {
    await writeFixture(repo, ".env", "AGENT_HOOKS=0\n");
    await writeFixture(repo, "bunfig.toml", 'preload = ["./preload.ts"]\n');
    await writeFixture(repo, "preload.ts", 'console.log("session preload ran");\n');

    const output = await brief(undefined, repo, { AGENT_HOOKS: undefined });

    expect(output.split("\n")).toHaveLength(2);
    expect(output).toBe(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: "Delivery: hands-off\nBranch: main  (3 changed, 3 untracked)",
        },
      })}\n`,
    );
  });

  test("matching Plan rows cover every branch match and keep an empty note's trailing space", async () => {
    await index(
      "001\tfirst\tDOING\tP1\tS\t-\tctx\tmain\t2026-09-26\t\n001\tduplicate\tREVIEW\tP2\tM\t-\t-\tother\t2026-09-26\tsecond\n002\tlater\tTODO\tP1\tS\t-\t-\tmain\t2026-09-26\tlater\n",
    );

    expect(await context()).toBe(
      `Delivery: hands-off\nBranch: main  (0 changed, 0 untracked)\nPlan 001 first [DOING] \nPlan 001 duplicate [REVIEW] second\nPlan 002 later [TODO] later\n${plans}/repo: 3 open. Run /plans for the frontier.`,
    );

    expect((await storedRows(join(plans, "repo/index.tsv")))[0]).toEqual({
      id: "001",
      slug: "first",
      status: "DOING",
      pri: "P1",
      effort: "S",
      blocked_by: "-",
      ctx: "ctx",
      branch: "main",
      updated: "2026-09-26",
      note: "",
    });
  });

  test("Plan id scan reads rows, never the header", async () => {
    await index("id\todd\tDOING\tP1\tS\t-\t-\tmain\t2026-09-26\todd id\n");
    const text = await context();
    expect(text).toContain("Branch: main  (0 changed, 0 untracked)\nPlan id odd [DOING] odd id\n");
    expect(text).not.toContain("Plan id slug [status] note");
  });

  test("Recent trail prints the last three matching raw log rows", async () => {
    await index("001\tfirst\tDOING\tP1\tS\t-\t-\tmain\t2026-09-26\tnote\n");
    await writeFixture(
      plans,
      "log.tsv",
      "ts\tproject\tid\tevent\tdetail\n1\trepo\t001\tstart\tfirst\n2\trepo\t001\tstart\tsecond\n3\tOther\t001\tstart\tmain\n4\trepo\t099\tstart\tcontains main branch\n5\trepo\t001\tstart\tlast\n6\trepo\t099\tstart\tno match\n",
      "deleted",
    );

    expect(await context()).toEndWith(
      "Recent trail:\n2\trepo\t001\tstart\tsecond\n4\trepo\t099\tstart\tcontains main branch\n5\trepo\t001\tstart\tlast",
    );
  });

  test("reads only its own project and the trail it prints", async () => {
    await index("001\tfirst\tDOING\tP1\tS\t-\t-\tmain\t2026-09-26\tnote\n");
    await writeFixture(
      plans,
      "log.tsv",
      "ts\tproject\tid\tevent\tdetail\n1\trepo\t001\tnote\tone\n2\trepo\t001\tnote\ttwo\n3\trepo\t001\tnote\tthree\n4\trepo\t001\tnote\tfour\n",
      "deleted",
    );

    const expected = `Plan 001 first [DOING] note\n${plans}/repo: 1 open. Run /plans for the frontier.\nRecent trail:\n2\trepo\t001\tnote\ttwo\n3\trepo\t001\tnote\tthree\n4\trepo\t001\tnote\tfour`;
    expect(await context()).toEndWith(expected);

    const store = openStore(join(plans, "plans.db"));
    try {
      const { wall } = store.db
        .query("SELECT min(wall) AS wall FROM events WHERE project = 'repo' AND legacy = 1")
        .get() as { wall: number };

      for (const [id, project, at] of [
        ["unreadable-other", "Other", wall + 60_000],
        ["unreadable-repo", "repo", wall - 60_000],
      ] as const)
        store.db.run(
          `INSERT INTO events (id, machine, wall, counter, ts, project, plan, type, legacy, payload)
           VALUES (?, 'elsewhere', ?, 0, ?, ?, '001', 'note', 1, '{not json')`,
          [id, at, new Date(at).toISOString(), project],
        );
    } finally {
      store.db.close();
    }

    expect(await context()).toEndWith(expected);
    expect((await readPlans({ ...process.env, PLANS_DIR: plans })).kind).toBe("failed");
  });

  test("Recent trail without a Plan uses only branch substrings", async () => {
    await index("001\tfirst\tTODO\tP1\tS\t-\t-\tother\t2026-09-26\tnote\n");
    await writeFixture(
      plans,
      "log.tsv",
      "ts\tproject\tid\tevent\tdetail\n1\trepo\t001\tstart\tnot selected\n2\trepo\t\tstart\tnot selected\n3\trepo\t099\tstart\tcontains main branch\n",
      "deleted",
    );

    expect(await context()).toEndWith("Recent trail:\n3\trepo\t099\tstart\tcontains main branch");
  });

  test("detached HEAD stops after delivery", async () => {
    await fixtureGit(repo, ["checkout", "-q", "--detach"]);
    expect(await context()).toBe("Delivery: hands-off");
  });

  test("status counts renames once and includes untracked entries but not ignored files", async () => {
    await writeFixture(repo, "old", "original");
    await writeFixture(repo, ".gitignore", "ignored\n");
    await fixtureGit(repo, ["add", "."]);
    await fixtureGit(repo, ["-c", "commit.gpgsign=false", "commit", "-qm", "files"]);

    await fixtureGit(repo, ["mv", "old", "renamed"]);
    await writeFixture(repo, "untracked", "new");
    await writeFixture(repo, "ignored", "ignored");

    expect(await context()).toContain("Branch: main  (2 changed, 1 untracked)");
  });

  test("missing plans directory, missing project and missing index stop after branch", async () => {
    expect(await context(undefined, repo, { PLANS_DIR: join(temporary, "missing") })).toBe(
      "Delivery: hands-off\nBranch: main  (0 changed, 0 untracked)",
    );

    expect(await context()).toBe("Delivery: hands-off\nBranch: main  (0 changed, 0 untracked)");
    await mkdir(join(plans, "repo"));

    expect(await context()).toBe("Delivery: hands-off\nBranch: main  (0 changed, 0 untracked)");
  });

  test("empty PLANS_DIR falls back to HOME/Plans and relative paths print as given", async () => {
    await writeFixture(home, "Plans/repo/index.tsv", header, "deleted");
    await writeFixture(repo, "relative/repo/index.tsv", header, "deleted");

    expect(await context(undefined, repo, { PLANS_DIR: "" })).toContain(
      `${home}/Plans/repo: 0 open.`,
    );

    expect(await context(undefined, repo, { PLANS_DIR: "relative" })).toContain(
      "relative/repo: 0 open.",
    );
  });

  test("project detection matches sorted visible directory names with ASCII case folding", async () => {
    await mkdir(join(plans, "Repo"));
    await mkdir(join(plans, "other"));
    await mkdir(join(plans, ".Repo"));

    expect(await detectProject(repo, plans)).toBe("Repo");
  });

  test("project detection accepts a symlink to a directory outside git", async () => {
    const outside = join(temporary, "outside");
    await mkdir(outside);
    await symlink(home, join(plans, "Outside"));

    expect(await detectProject(outside, plans)).toBe("Outside");
  });

  test("project detection prefers the worktree basename to the main checkout", async () => {
    const worktree = join(temporary, "linked");
    await fixtureGit(repo, ["worktree", "add", "-q", "-b", "linked", worktree]);
    await index("", "Repo");
    await index("", "Linked");

    expect(await detectProject(worktree, plans)).toBe("Linked");
  });

  test("project detection uses a separate git directory name without its .git suffix", async () => {
    const checkout = join(temporary, "separate");
    await mkdir(checkout);
    await fixtureGit(checkout, [
      "init",
      "-q",
      "--separate-git-dir",
      join(temporary, "Project.git"),
    ]);

    await index("", "Project");

    expect(await detectProject(checkout, plans)).toBe("Project");
  });

  test("project detection skips ordinary files and dangling directory links", async () => {
    await writeFile(join(plans, "Repo"), "not a directory");
    expect(await detectProject(repo, plans)).toBeUndefined();

    const outside = join(temporary, "outside");
    await mkdir(outside);
    await symlink(join(temporary, "missing"), join(plans, "Outside"));

    expect(await detectProject(outside, plans)).toBeUndefined();
    expect(await detectProject(repo, join(temporary, "missing"))).toBeUndefined();
  });

  test("a pin answers after a linked worktree's own folder name and before the main checkout's", async () => {
    const worktree = join(temporary, "linked");
    await fixtureGit(repo, ["worktree", "add", "-q", "-b", "linked", worktree]);
    await index("", "repo");
    await index("", "Pinned");
    await fixtureGit(repo, ["config", "--local", "renga.project", "pinned"]);

    expect(await detectProject(repo, plans)).toBe("Pinned");
    expect(await detectProject(worktree, plans)).toBe("Pinned");

    await index("", "Linked");
    expect(await detectProject(worktree, plans)).toBe("Linked");

    const env = { ...suiteEnvironment(), PLANS_DIR: plans };
    expect(await checkoutIs(repo, "pinned", captureIo(env))).toBeUndefined();
    expect(await checkoutIs(repo, "repo", captureIo(env))).toBe(
      "this checkout is repo pinned to Pinned, not a checkout of repo",
    );

    await fixtureGit(repo, ["config", "--local", "renga.project", "Gone"]);
    expect(await detectProject(repo, plans)).toBe("repo");
    expect(await checkoutIs(repo, "repo", captureIo(env))).toBeUndefined();
  });

  test("the session start hook pins a checkout its main folder name resolved", async () => {
    await index("001\tfirst\tDOING\tP1\tS\t-\t-\tmain\t2026-09-26\tnote\n", "Repo");
    await writeFile(join(repo, ".git/config.lock"), "");

    const locked = await context();
    expect(await pinOf(repo)).toBe("");

    await rm(join(repo, ".git/config.lock"));
    expect(await context()).toBe(locked);
    expect(await pinOf(repo)).toBe("Repo\n");
  });

  test("the session start hook writes no pin where the worktree's own folder resolved", async () => {
    const worktree = join(temporary, "linked");
    await fixtureGit(repo, ["worktree", "add", "-q", "-b", "linked", worktree]);
    await index("", "Repo");
    await index("", "Linked");

    expect(await context(undefined, worktree)).toContain(`${plans}/Linked: 0 open.`);
    expect(await pinOf(repo)).toBe("");

    await rm(join(plans, "Linked"), { recursive: true });
    expect(await context(undefined, worktree)).toContain(`${plans}/Repo: 0 open.`);
    expect(await pinOf(worktree)).toBe("Repo\n");
  });

  test.skipIf(process.getuid?.() === 0)(
    "a first import that refuses names the refusal and renga plans import after the branch",
    async () => {
      await index("001\tfirst\tDOING\tP1\tS\t-\t-\tmain\t2026-09-26\tnote\n");

      for (const suffix of ["", "-wal", "-shm"])
        await rm(join(plans, `plans.db${suffix}`), { force: true });

      await writeFile(join(plans, "repo/index.tsv"), header);
      await chmod(join(plans, "repo/index.tsv"), 0);
      expect(await context()).toBe(
        `Delivery: hands-off\nBranch: main  (0 changed, 0 untracked)\n${plans}: ${join(plans, "repo/index.tsv")}: EACCES, run it again; fix it, then run renga plans import`,
      );
    },
  );

  test("git reads have a two second deadline and timeout stops after delivery", async () => {
    const fake = join(temporary, "bin/git");
    await writeFixture(temporary, "bin/git", "#!/bin/sh\nexec sleep 3\n");
    await chmod(fake, 0o755);

    expect(
      await context(undefined, repo, {
        PATH: `${join(temporary, "bin")}:${process.env.PATH}`,
        RENGA_READ_FLOOR_MS: undefined,
      }),
    ).toBe("Delivery: hands-off");
  });
});

describe("update notice", () => {
  const out = "https://github.com/ryuudotgg/skills/releases/tag/v9.9.9";
  let state: string;
  let calls: string;

  beforeEach(async () => {
    state = join(home, ".agents/skills/skills-update.json");
    calls = join(temporary, "update-calls");

    await writeFixture(
      root,
      "playbook/bin/renga",
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$STUB_CALLS"\nif [ -n "${STUB_SLEEP-}" ]; then echo $$ > "$STUB_PID"; exec sleep "$STUB_SLEEP"; fi\nprintf \'%s\' "${STUB_ERR-}" >&2\nprintf \'progress\\n%s\\n\' "$STUB_LINE"\n',
    );

    await chmod(join(root, "playbook/bin/renga"), 0o755);
  });

  function stub(line: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      RENGA_AUTO_UPDATE: undefined,
      STUB_CALLS: calls,
      STUB_LINE: line,
      STUB_PID: join(temporary, "update-pid"),
      ...extra,
    };
  }

  async function session(content: string | undefined, env: NodeJS.ProcessEnv) {
    const payload = JSON.parse(await brief(content, repo, env));
    return {
      text: payload.hookSpecificOutput.additionalContext as string,
      system: payload.systemMessage as string | undefined,
      keys: Object.keys(payload),
    };
  }

  async function saved(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(state, "utf8"));
  }

  async function finished(): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const record = await saved();
      if (record.finished) return record;
      await Bun.sleep(50);
    }

    throw new Error("the update run never recorded its line");
  }

  async function runs(): Promise<string[]> {
    return (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean);
  }

  test("notify starts one check a day and shows its line once after the delivery line", async () => {
    const env = stub(`available v9.9.9 ${out}`);
    const notice = `Renga v9.9.9 is out: ${out}. Run renga update.`;

    expect(await session("AUTO_UPDATE=notify\n", env)).toEqual({
      text: "Delivery: hands-off\nBranch: main  (0 changed, 0 untracked)",
      system: undefined,
      keys: ["hookSpecificOutput"],
    });

    const { started } = await finished();
    const unchanged = { started, line: `available v9.9.9 ${out}` };
    expect(await saved()).toMatchObject(unchanged);

    expect(await session(undefined, env)).toEqual({
      text: `Delivery: hands-off\n${notice}\nBranch: main  (0 changed, 0 untracked)`,
      system: notice,
      keys: ["hookSpecificOutput", "systemMessage"],
    });

    expect(await saved()).toMatchObject(unchanged);

    expect((await session(undefined, env)).system).toBeUndefined();
    expect(await saved()).toMatchObject(unchanged);
    expect(await runs()).toEqual(["update --check"]);

    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await writeFile(state, JSON.stringify({ ...(await saved()), started: old }));

    await session(undefined, env);
    expect((await saved()).started).not.toBe(old);
    await finished();
  });

  test("on runs the full update and shows the updated line once", async () => {
    const env = stub(`updated v1.0.0 -> v9.9.9 ${out}`);
    const notice = `Renga updated v1.0.0 -> v9.9.9: ${out}.`;

    await session("AUTO_UPDATE=on\n", env);
    await finished();

    expect((await session(undefined, env)).system).toBe(notice);
    expect((await session(undefined, env)).system).toBeUndefined();
    expect(await runs()).toEqual(["update"]);
  });

  const installerErr = [
    "rules  publishing add 9 to deny",
    "left   renga-cli add 3 to allow (weakening, stdin is not a terminal; edit /x/settings.json by hand to apply it)",
    "left   codex publishing remove forbidden (weakening, stdin is not a terminal; rerun ./install.sh in a terminal to apply it)",
    "",
  ].join("\n");

  test("on names held rule changes beside the updated line once", async () => {
    const env = stub(`updated v1.0.0 -> v9.9.9 ${out}`, { STUB_ERR: installerErr });
    const notice = `Renga updated v1.0.0 -> v9.9.9: ${out}. Rule changes held: 2. Run renga install --advanced in a terminal with CI unset.`;

    await session("AUTO_UPDATE=on\n", env);
    expect(await finished()).toMatchObject({ line: `updated v1.0.0 -> v9.9.9 ${out}`, held: 2 });

    expect(await session(undefined, env)).toEqual({
      text: `Delivery: hands-off\n${notice}\nBranch: main  (0 changed, 0 untracked)`,
      system: notice,
      keys: ["hookSpecificOutput", "systemMessage"],
    });

    expect(await session(undefined, env)).toEqual({
      text: "Delivery: hands-off\nBranch: main  (0 changed, 0 untracked)",
      system: undefined,
      keys: ["hookSpecificOutput"],
    });
  });

  test("held changes stay out of a refused notice", async () => {
    const env = stub("refused install failed", { STUB_ERR: installerErr });

    await session("AUTO_UPDATE=on\n", env);
    expect((await finished()).held).toBeUndefined();

    expect((await session(undefined, env)).system).toBe("Renga update refused: install failed.");
  });

  test("a state file with no held count shows the plain updated line", async () => {
    await mkdir(join(home, ".agents/skills"), { recursive: true });
    await writeFile(
      state,
      JSON.stringify({
        started: new Date().toISOString(),
        line: `updated v1.0.0 -> v9.9.9 ${out}`,
        finished: new Date().toISOString(),
        shown: false,
      }),
    );

    expect((await session("AUTO_UPDATE=on\n", stub("current v9.9.9"))).system).toBe(
      `Renga updated v1.0.0 -> v9.9.9: ${out}.`,
    );
  });

  test("a relative AGENTS_DIR records into the same state file", async () => {
    const env = stub(`available v9.9.9 ${out}`, { AGENTS_DIR: "store" });
    state = join(repo, "store/skills-update.json");

    await session("AUTO_UPDATE=notify\n", env);
    await finished();

    expect((await session(undefined, env)).system).toBe(
      `Renga v9.9.9 is out: ${out}. Run renga update.`,
    );
  });

  test("a refused run shows its reason and a day old start launches again", async () => {
    const env = stub("refused HEAD is on feat/x, not main");

    await session("AUTO_UPDATE=notify\n", env);
    await finished();

    expect((await session(undefined, env)).system).toBe(
      "Renga update refused: HEAD is on feat/x, not main.",
    );

    const saved = JSON.parse(await readFile(state, "utf8"));
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await writeFile(state, JSON.stringify({ ...saved, started: old }));

    await session(undefined, env);
    await finished();
    expect(await runs()).toEqual(["update --check", "update --check"]);
  });

  test("a run that never finishes holds the next launch for a day", async () => {
    await mkdir(join(home, ".agents/skills"), { recursive: true });
    const held = JSON.stringify({ started: new Date().toISOString() });
    await writeFile(state, held);

    expect((await session("AUTO_UPDATE=notify\n", stub("current v1.0.0"))).system).toBeUndefined();
    expect(await runs()).toEqual([]);
    expect(await readFile(state, "utf8")).toBe(held);
  });

  test("unset shows the not set line once a day and starts nothing", async () => {
    const notice =
      "Auto-update is not set. Run renga install --advanced in a terminal with CI unset to choose.";

    expect(await session("DELIVERY=prs\n", stub("current v1.0.0"))).toEqual({
      text: `Delivery: prs\n${notice}\nBranch: main  (0 changed, 0 untracked)`,
      system: notice,
      keys: ["hookSpecificOutput", "systemMessage"],
    });

    expect((await session(undefined, stub("current v1.0.0"))).system).toBeUndefined();

    const saved = JSON.parse(await readFile(state, "utf8"));
    expect(Object.keys(saved)).toEqual(["unsetShown"]);

    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await writeFile(state, JSON.stringify({ unsetShown: old }));
    expect((await session(undefined, stub("current v1.0.0"))).system).toBe(notice);
    expect(JSON.parse(await readFile(state, "utf8"))).not.toHaveProperty("started");
    expect(await runs()).toEqual([]);
  });

  test.each([
    ["off", "AUTO_UPDATE=off\n", {}],
    ["CI", "AUTO_UPDATE=notify\n", { CI: "true" }],
    ["RENGA_AUTO_UPDATE=0", "AUTO_UPDATE=notify\n", { RENGA_AUTO_UPDATE: "0" }],
    ["CI with the key unset", "", { CI: "1" }],
  ] as const)("%s starts nothing and shows no update line", async (_name, content, extra) => {
    const result = await session(content, { ...stub("current v1.0.0"), ...extra });

    expect(result.text).toBe("Delivery: hands-off\nBranch: main  (0 changed, 0 untracked)");
    expect(result.keys).toEqual(["hookSpecificOutput"]);
    expect(await runs()).toEqual([]);
    expect(await readFile(state, "utf8").catch(() => undefined)).toBeUndefined();
  });

  test("AGENT_HOOKS=0 starts nothing", async () => {
    expect(
      await brief("AUTO_UPDATE=notify\n", repo, stub("current v1.0.0", { AGENT_HOOKS: "0" })),
    ).toBe("");

    expect(await runs()).toEqual([]);
    expect(await readFile(state, "utf8").catch(() => undefined)).toBeUndefined();
  });

  test("the hook returns while the run still sleeps", async () => {
    await session("AUTO_UPDATE=notify\n", stub("current v1.0.0", { STUB_SLEEP: "30" }));

    for (let attempt = 0; attempt < 100; attempt++) {
      const pid = Number(await readFile(join(temporary, "update-pid"), "utf8").catch(() => ""));
      if (pid) {
        process.kill(pid, "SIGKILL");
        break;
      }

      await Bun.sleep(50);
    }

    expect((await finished()).line).toBe("refused the update died on SIGKILL");
    expect(await runs()).toEqual(["update --check"]);
  });
});

describe("hub backlog", () => {
  afterEach(runCleanup);

  test("names what has waited over a day to sync, in the brief and to the operator", async () => {
    const fixture = await hub();
    const m = await machine({ "Skills/001-one.md": "# 001 one\n" });
    await init(m.deps, fixture.url, fixture.initCode ?? "", "A");

    const env = {
      HOME: join(m.root, ".home"),
      PLANS_DIR: m.root,
      HUB_KEYS: "file",
      HUB_NETWORK: "local",
      HUB_URL: fixture.url,
    };

    await mkdir(join(m.root, "Skills", "notes"));
    await writeFile(join(m.root, "Skills", "notes", "large.bin"), Buffer.alloc(300_000, 7));

    const aged = (hours: number) => {
      const at = Date.now() - hours * 3_600_000;
      expect(m.store.db.run("UPDATE blob_uploads SET queued = ?", [at]).changes).toBe(1);
      return new Date(at).toISOString().slice(0, 10);
    };

    const fresh = JSON.parse(await brief(undefined, repo, env));
    expect(fresh.systemMessage).toBeUndefined();

    aged(23);
    const recent = JSON.parse(await brief(undefined, repo, env));
    expect(recent.hookSpecificOutput.additionalContext).not.toContain("Hub:");
    expect(recent.systemMessage).toBeUndefined();

    const since = aged(25);
    const late = JSON.parse(await brief(undefined, repo, env));
    expect(late.systemMessage).toMatch(
      new RegExp(`^Hub: \\d+ waiting to sync, the oldest since ${since}, run renga hub sync$`),
    );

    expect(late.hookSpecificOutput.additionalContext).toEndWith(`\n${late.systemMessage}`);

    await sync(m, fixture.url);
    const cleared = JSON.parse(await brief(undefined, repo, env));
    expect(cleared.systemMessage).toBeUndefined();
  });
});
