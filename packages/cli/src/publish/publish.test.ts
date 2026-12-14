import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { breakStore, fixtureGit, writeFixture } from "../test/fixtures.ts";
import { editView, settleViews } from "../test/plans-views.ts";
import { disclosure } from "../review/outgoing.ts";
import { removeTemporary, runCommand, suiteEnvironment } from "../test/process.ts";
import { publishRepo } from "../test/repo-fixtures.ts";
import { linkScript } from "../test/shared-script.ts";
import { processIo } from "../io.ts";
import { run } from "../run.ts";
import { MESSAGE, messageProblem } from "./commit.ts";
import {
  agentBodyAction,
  asciiTrim,
  clearGeneratedBody,
  registered,
  stackLayers,
  stripFrontmatter,
  templateBody,
} from "./stack.ts";

setDefaultTimeout(60_000);

const bin = resolve(import.meta.dir, "../../../../skills/playbook/bin/renga");
const sourceSkills = resolve(import.meta.dir, "../../../../skills");
const stub = resolve(import.meta.dir, "../../../../scripts/stubs/gh");

const branch = "feat/a.b+c";
const message = "feat: publish layer";
const url = "https://github.com/test/repo/pull/123";

function prArgs(name: string): string[] {
  return [
    "pr",
    "list",
    "--head",
    name,
    "--state",
    "open",
    "--json",
    "url",
    "--jq",
    ".[0].url // empty",
  ];
}

describe("publish CLI", () => {
  let temporary: string;
  let repo: string;
  let origin: string;

  let fixtures: string;
  let log: string;
  let testBin: string;
  let env: NodeJS.ProcessEnv;

  async function fixture(args: readonly string[], output = "", code = 0): Promise<void> {
    const key = args.join(" ").replace(/[^A-Za-z0-9._-]/gu, "_");
    await writeFile(join(fixtures, key), output);
    await writeFile(join(fixtures, `${key}.exit`), `${code}\n`);
  }

  async function calls(): Promise<string[]> {
    return (await readFile(log, "utf8")).split("\n").filter(Boolean);
  }

  async function publish(args: readonly string[] = ["-m", message, "a"], cwd = repo) {
    return runCommand([bin, "--root", sourceSkills, "publish", ...args], {
      cwd,
      env,
      timeout: 60_000,
    });
  }

  async function refuse(reason: string, args?: readonly string[], cwd = repo): Promise<void> {
    const result = await publish(args, cwd);
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toEndWith(`publish: ${reason}\n`);
  }

  async function stackFixture(): Promise<void> {
    await fixture(prArgs("feat/parent"), "https://github.com/test/repo/pull/parent");
    await fixture(["stack", "--version"], "gh stack version 0.3.0\n");
    await fixture(["stack", "init", "--base", "main", "feat/parent", branch], "initialized\n");
    await fixture(["stack", "add", branch], "added\n");
    await fixture(
      ["stack", "view", "--json"],
      JSON.stringify({
        trunk: "main",
        currentBranch: branch,
        branches: [
          { name: "feat/parent", head: "parent-head", pr: { number: 1 } },
          { name: branch, head: "head", pr: null },
        ],
      }),
    );

    await fixture(["stack", "submit", "--auto", "--open"], "submitted\n");
    await fixture(["pr", "edit", url, "--title", message, "--body", ""], "edited\n");
  }

  async function state(
    names: readonly string[],
    trunk = "main",
    dir = join(repo, ".git"),
  ): Promise<void> {
    await writeFile(
      join(dir, "gh-stack"),
      JSON.stringify({
        stacks: [{ trunk: { branch: trunk }, branches: names.map((name) => ({ branch: name })) }],
      }),
    );
  }

  beforeEach(async () => {
    temporary = await realpath(await mkdtemp(join(tmpdir(), "renga-publish-")));
    repo = join(temporary, "repo");
    origin = join(temporary, "origin.git");

    fixtures = join(temporary, "gh");
    log = join(temporary, "gh.log");
    testBin = join(temporary, "bin");

    env = {
      ...suiteEnvironment(),
      PATH: `${testBin}:${process.env.PATH ?? ""}`,
      GH_STUB_DIR: fixtures,
      GH_STUB_LOG: log,
      PLANS_DIR: join(temporary, "plans"),
      RENGA_CONF: join(temporary, "renga.conf"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "renga test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "renga test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };

    await mkdir(fixtures);
    await mkdir(testBin);
    await writeFile(log, "");
    await writeFile(env.RENGA_CONF ?? "", "DELIVERY=prs\n");
    linkScript(
      join(testBin, "gh"),
      `#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const result = Bun.spawnSync([${JSON.stringify(stub)}, ...args], { stdout: "inherit", stderr: "inherit" });
if (result.exitCode !== 0) process.exit(result.exitCode);
if (args[0] === "stack" && args[1] === "add") {
  const read = (argv) => Bun.spawnSync(argv, { stdout: "pipe", stderr: "inherit" }).stdout.toString();
  await Bun.write(process.env.GH_STUB_DIR + "/add.from", read(["git", "branch", "--show-current"]));
  await Bun.write(process.env.GH_STUB_DIR + "/add.cwd", process.cwd());
  const common = read(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
  const legacy = existsSync(common + "/worktrees") ? readdirSync(common + "/worktrees").map((name) => common + "/worktrees/" + name + "/gh-stack").filter((path) => existsSync(path)) : [];
  const catalogs = [common + "/gh-stack", ...legacy].filter((path) => existsSync(path));
  if (catalogs.length) {
    const stacks = catalogs.flatMap((path) => JSON.parse(readFileSync(path, "utf8")).stacks);
    for (const path of legacy) rmSync(path);
    stacks[0].branches.push({ branch: args[2] });
    writeFileSync(common + "/gh-stack", JSON.stringify({ stacks }));
  }
  if (read(["git", "worktree", "list", "--porcelain"]).split("\\n").includes("branch refs/heads/" + args[2])) process.exit(0);
  const checkout = Bun.spawnSync(["git", "checkout", "--quiet", args[2]], { stdout: "inherit", stderr: "inherit" });
  process.exit(checkout.exitCode);
}
if (args.join(" ") === "stack submit --auto --open") {
  const key = ${JSON.stringify(
    prArgs(branch)
      .join(" ")
      .replace(/[^A-Za-z0-9._-]/gu, "_"),
  )};
  await Bun.write(process.env.GH_STUB_DIR + "/" + key, ${JSON.stringify(url)});
  const pushed = Bun.spawnSync(["git", "push", "--quiet", "origin", "refs/heads/${branch}:refs/heads/${branch}"], { stdout: "inherit", stderr: "inherit" });
  process.exit(pushed.exitCode);
}
`,
    );

    await publishRepo({ repo, origin }, branch);
    await writeFixture(repo, "a", "changed\n");
    await fixture(prArgs(branch));
    await stackFixture();
  });

  afterEach(async () => {
    await removeTemporary(temporary);
  });

  async function plainBranch(): Promise<string[]> {
    await fixtureGit(repo, ["checkout", "--quiet", "-b", "feat/plain", "main"]);
    await fixtureGit(repo, ["config", "branch.feat/plain.renga-base", "origin/main"]);
    await writeFixture(repo, "a", "plain\n");
    await fixture(prArgs("feat/plain"));

    return [
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      "feat/plain",
      "--title",
      message,
      "--body",
      "",
    ];
  }

  async function pushedHead(name: string): Promise<string> {
    return fixtureGit(origin, ["rev-parse", `refs/heads/${name}`]);
  }

  async function onOrigin(name: string): Promise<boolean> {
    const result = await runCommand(
      ["git", "rev-parse", "--verify", "--quiet", `refs/heads/${name}`],
      {
        cwd: origin,
        env,
      },
    );

    return result.code === 0;
  }

  test("gh stack extension: a branch on the trunk pushes and opens one PR without asking", async () => {
    const create = await plainBranch();
    await fixture(create, `progress\n${url}\n`);

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await pushedHead("feat/plain")).toBe(await fixtureGit(repo, ["rev-parse", "HEAD"]));

    const recorded = await calls();
    expect(recorded).toEqual([prArgs("feat/plain").join(" "), create.join(" ")]);
    expect(recorded.some((call) => /^(stack|extension) /.test(call))).toBe(false);
  });

  test("a signed commit under log.showSignature opens its PR with the bare title", async () => {
    const create = await plainBranch();
    await fixture(create, `${url}\n`);

    const key = join(temporary, "signing-key");
    const keygen = await runCommand(
      ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", key],
      { cwd: temporary, env },
    );

    expect(keygen.code, keygen.stderr).toBe(0);

    const signers = join(temporary, "allowed-signers");
    const publicKey = (await readFile(`${key}.pub`, "utf8")).trimEnd();
    await writeFile(signers, `test@example.com ${publicKey}\n`);

    await fixtureGit(repo, ["config", "gpg.format", "ssh"]);
    await fixtureGit(repo, ["config", "user.signingkey", key]);
    await fixtureGit(repo, ["config", "gpg.ssh.allowedSignersFile", signers]);
    await fixtureGit(repo, ["config", "commit.gpgsign", "true"]);

    await fixtureGit(repo, ["config", "log.showSignature", "true"]);
    const result = await publish();
    expect([result.code, result.stdout, result.stderr]).toEqual([0, `${url}\n`, ""]);

    expect(await calls()).toContain(create.join(" "));
  });

  test("gh stack extension: a layer without it pushes and opens its PR on the parent", async () => {
    const create = ["pr", "create", "--base", "feat/parent", "--head", branch, "--title", message];
    await fixture(["stack", "--version"], "", 1);
    await fixture(["extension", "list"], "gh other\towner/gh-other\tv1.0.0\n");
    await fixture([...create, "--body", ""], `${url}\n`);

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await pushedHead(branch)).toBe(await fixtureGit(repo, ["rev-parse", "HEAD"]));
    expect(await mark(branch)).toBe("true");

    const recorded = await calls();
    expect(recorded).toContain([...create, "--body", ""].join(" "));
    expect(recorded.some((call) => /^stack (init|add|view|submit)/.test(call))).toBe(false);
  });

  async function plainLayer(): Promise<string[]> {
    const create = [
      "pr",
      "create",
      "--base",
      "feat/parent",
      "--head",
      branch,
      "--title",
      message,
      "--body",
      "",
    ];

    await fixture(["stack", "--version"], "", 1);
    await fixture(["extension", "list"], "gh other\towner/gh-other\tv1.0.0\n");
    await fixture(create, `${url}\n`);
    return create;
  }

  async function nothingWritten(): Promise<void> {
    expect(await onOrigin(branch)).toBe(false);
    expect(await mark(branch)).toStartWith("unset");
    expect((await calls()).some((call) => call.startsWith("pr create "))).toBe(false);
  }

  test("gh stack extension: a layer whose parent has no open PR refuses before its first push", async () => {
    await plainLayer();
    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"));

    await refuse("ancestor feat/parent has no open PR");
    await nothingWritten();
  });

  test("gh stack extension: a layer whose parent merged names the restack-layer move before its first push", async () => {
    const head = (await fixtureGit(repo, ["rev-parse", "feat/parent"])).trim();
    await plainLayer();
    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"), `${head}\n`);

    await refuse(
      `ancestor feat/parent merged, run renga restack-layer --onto origin/main ${head} on ${branch} first`,
    );

    await nothingWritten();
  });

  test("gh stack extension: a merged parent off the trunk keeps the no open PR refusal", async () => {
    await plainLayer();
    await baseLayer();
    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"), "3333333333333333333333333333333333333333\n");

    await refuse("ancestor feat/parent has no open PR");
    expect(await calls()).not.toContain(mergedArgs("feat/parent").join(" "));
    await nothingWritten();
  });

  test("gh stack extension: a failed read of the parent's PR refuses before its first push", async () => {
    await plainLayer();
    await fixture(prArgs("feat/parent"), "", 1);

    await refuse("gh pr list failed for feat/parent");
    await nothingWritten();
  });

  test("gh stack extension: a parent with an open PR and no recorded base still publishes", async () => {
    const create = await plainLayer();
    await fixtureGit(repo, ["config", "--unset", "branch.feat/parent.renga-base"]);

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await calls()).toContain(create.join(" "));
  });

  test.each([
    [
      "a listed stack whose version fails",
      "gh stack\tgithub/gh-stack\tv0.3.0\n",
      0,
      "gh stack --version failed",
    ],
    ["an extension list that fails", "", 1, "gh extension list failed"],
  ])("gh stack extension: %s refuses before any write", async (_, listed, code, reason) => {
    await fixture(["stack", "--version"], "", 1);
    await fixture(["extension", "list"], listed, code);

    await refuse(reason);
    expect(await onOrigin(branch)).toBe(false);
    expect((await calls()).some((call) => /^pr |^stack (init|add|submit) /.test(call))).toBe(false);
  });

  test("an unreadable origin tip refuses before any push", async () => {
    const create = await plainBranch();
    await fixture(create, `${url}\n`);

    const real = (
      await runCommand(["sh", "-c", "command -v git"], { cwd: repo, env })
    ).stdout.trim();

    await writeFile(
      join(testBin, "git"),
      `#!/bin/sh\nif [ "$1" = ls-remote ]; then for arg; do [ "$arg" = refs/heads/feat/plain ] && exit 128; done; fi\nexec ${JSON.stringify(real)} "$@"\n`,
    );

    await chmod(join(testBin, "git"), 0o755);

    await refuse("cannot read origin/feat/plain");
    expect(await onOrigin("feat/plain")).toBe(false);
    expect((await calls()).some((call) => call.startsWith("pr create "))).toBe(false);
  });

  test("an invalid commit title refuses before any push or PR call", async () => {
    await plainBranch();
    await fixtureGit(repo, ["add", "a"]);
    await fixtureGit(repo, ["commit", "--quiet", "-m", "Add behavior"]);

    const result = await publish(["-m", "feat: valid", "a"]);
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toEndWith(
      'publish: commit title "Add behavior": no Conventional prefix, amend the commit\n',
    );

    expect(await onOrigin("feat/plain")).toBe(false);
    expect((await calls()).some((call) => call.startsWith("pr "))).toBe(false);
  });

  async function mark(name: string): Promise<string> {
    const result = await runCommand(["git", "config", "--get", `branch.${name}.renga-owned`], {
      cwd: repo,
      env,
    });

    return result.code === 0 ? result.stdout.trimEnd() : `unset (${result.code})`;
  }

  test("a publish that creates the branch on origin marks it, and a rerun keeps the mark", async () => {
    const create = await plainBranch();
    await fixture(create, `${url}\n`);

    expect((await publish()).code).toBe(0);
    expect(await mark("feat/plain")).toBe("true");

    await writeFixture(repo, "a", "plain again\n");
    const rerun = await publish(["-m", "feat: publish again", "-t", message, "a"]);
    expect([rerun.code, rerun.stdout]).toEqual([0, `${url}\n`]);
    expect(await pushedHead("feat/plain")).toBe(await fixtureGit(repo, ["rev-parse", "HEAD"]));
    expect(await mark("feat/plain")).toBe("true");
  });

  test("a stacked publish that creates the branch on origin marks it", async () => {
    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await pushedHead(branch)).toBe(await fixtureGit(repo, ["rev-parse", "HEAD"]));
    expect(await mark(branch)).toBe("true");
  });

  test("a publish onto a branch origin already held leaves it unmarked", async () => {
    const create = await plainBranch();
    await fixture(create, `${url}\n`);
    await fixtureGit(repo, ["push", "--quiet", "origin", "main:refs/heads/feat/plain"]);

    expect((await publish()).code).toBe(0);
    expect(await pushedHead("feat/plain")).toBe(await fixtureGit(repo, ["rev-parse", "HEAD"]));
    expect(await mark("feat/plain")).toBe("unset (1)");
  });

  test("a branch another publisher creates after the absence check stays unmarked", async () => {
    const create = await plainBranch();
    await fixture(create, `${url}\n`);

    const real = (
      await runCommand(["sh", "-c", "command -v git"], { cwd: repo, env })
    ).stdout.trim();

    await writeFile(
      join(testBin, "git"),
      `#!/bin/sh\nif [ "$1" = push ]; then ${JSON.stringify(real)} push --quiet origin main:refs/heads/feat/plain; fi\nexec ${JSON.stringify(real)} "$@"\n`,
    );

    await chmod(join(testBin, "git"), 0o755);

    await refuse("git push failed");
    expect(await mark("feat/plain")).toBe("unset (1)");
    expect(await pushedHead("feat/plain")).toBe(await fixtureGit(repo, ["rev-parse", "main"]));
  });

  test("a rejected push leaves the branch unmarked", async () => {
    const create = await plainBranch();
    await fixture(create, `${url}\n`);
    await writeFile(join(origin, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n");
    await chmod(join(origin, "hooks/pre-receive"), 0o755);

    await refuse("git push failed");
    expect(await mark("feat/plain")).toBe("unset (1)");
    expect((await calls()).some((call) => call.startsWith("pr create "))).toBe(false);
  });

  test("a batch branch publishes one commit per plan as one PR", async () => {
    const title = "feat: ship the b batch";
    await fixtureGit(repo, ["checkout", "--quiet", "-b", "feat/batch-b", "main"]);
    await fixtureGit(repo, ["config", "branch.feat/batch-b.renga-base", "origin/main"]);
    await fixture(prArgs("feat/batch-b"));

    for (const [file, subject] of [
      ["one", "feat: add one"],
      ["two", "feat: add two"],
    ] as const) {
      await writeFixture(repo, file, `${file}\n`);
      await fixtureGit(repo, ["add", file]);
      await fixtureGit(repo, ["commit", "--quiet", "-m", subject]);
    }

    await writeFixture(repo, "three", "three\n");
    const create = [
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      "feat/batch-b",
      "--title",
      title,
      "--body",
      "",
    ];

    await fixture(create, `${url}\n`);

    const result = await publish(["-m", "feat: add three", "-t", title, "three"]);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);

    const commits = await fixtureGit(repo, [
      "log",
      "--reverse",
      "--format=%s",
      "--name-only",
      "origin/main..HEAD",
    ]);

    expect(commits.split("\n").filter(Boolean)).toEqual([
      "feat: add one",
      "one",
      "feat: add two",
      "two",
      "feat: add three",
      "three",
    ]);

    expect(await pushedHead("feat/batch-b")).toBe(await fixtureGit(repo, ["rev-parse", "HEAD"]));
    expect((await calls()).filter((call) => call.startsWith("pr create "))).toEqual([
      create.join(" "),
    ]);
  });

  test("a failed PR creation reruns on the pushed commit and opens exactly one PR", async () => {
    const create = await plainBranch();
    await fixture(create, "", 1);
    await refuse("gh pr create failed");

    const head = await fixtureGit(repo, ["rev-parse", "HEAD"]);
    expect(await pushedHead("feat/plain")).toBe(head);

    await fixture(create, `${url}\n`);
    await writeFile(log, "");

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await fixtureGit(repo, ["rev-parse", "HEAD"])).toBe(head);
    expect((await calls()).filter((call) => call.startsWith("pr create "))).toHaveLength(1);
  });

  test("hands-off mode refuses before staging, committing or calling gh", async () => {
    await plainBranch();
    await writeFile(env.RENGA_CONF ?? "", "DELIVERY=hands-off\n");

    const head = await fixtureGit(repo, ["rev-parse", "HEAD"]);
    await refuse("delivery mode is not prs");

    expect(await fixtureGit(repo, ["rev-parse", "HEAD"])).toBe(head);
    expect(await fixtureGit(repo, ["diff", "--cached", "--name-only"])).toBe("");
    expect(await calls()).toEqual([]);
    await expect(
      fixtureGit(origin, ["rev-parse", "--verify", "--quiet", "refs/heads/feat/plain"]),
    ).rejects.toThrow();
  });

  const usageLine =
    'usage: renga publish -m "<message>" [-t "<title>"] [--body <file>] [--draft] <file>...\n';

  const agentText = "Readers lost the base. This records it in git config.";
  async function agentBodyFile(text = agentText): Promise<string> {
    const path = join(temporary, "body.txt");
    await writeFile(path, `${text}\n`);
    return path;
  }

  async function bodyKey(layer: "renga.conf" | "git config"): Promise<void> {
    if (layer === "renga.conf")
      await writeFile(env.RENGA_CONF ?? "", "DELIVERY=prs\nPR_BODY=agent\n");
    else await fixtureGit(repo, ["config", "--local", "renga.pr-body", "agent"]);
  }

  describe("--draft", () => {
    const name = "feat/plain";
    const args = ["--draft", "-m", message, "a"];
    const scope = ["--repo", "github.com/test/repo"];
    const repository = ["repo", "view", "github.com/test/repo", "--json", "url", "--jq", ".url"];
    const list = [
      "pr",
      "list",
      ...scope,
      "--head",
      name,
      "--state",
      "open",
      "--json",
      "url,isDraft,baseRefName,headRefName,isCrossRepository",
    ];

    const draft = {
      url,
      isDraft: true,
      baseRefName: "main",
      headRefName: name,
      isCrossRepository: false,
    };

    beforeEach(async () => {
      await fixture(repository, "https://github.com/Test/Repo\n");
      env.GH_REPO = "other/repo";
      env.PUSH_URL = "https://github.com/test/repo.git";
      linkScript(
        join(testBin, "git"),
        `#!/bin/sh
case "$*" in
  "remote get-url origin") echo git@github.com:Test/Repo.git ;;
  "remote get-url --push --all origin") echo "$PUSH_URL" ;;
  *) exec ${JSON.stringify(Bun.which("git"))} "$@" ;;
esac
`,
      );
    });

    async function writes(): Promise<string[]> {
      return (await calls()).filter((call) => !/^(pr list|pr view|repo view) /.test(call));
    }

    async function unchanged(reason: string): Promise<void> {
      const snapshot = async () => [
        await fixtureGit(repo, ["rev-parse", "HEAD"]),
        await fixtureGit(repo, ["ls-files", "--stage"]),
        await fixtureGit(origin, ["show-ref"]),
      ];

      const before = await snapshot();
      await refuse(reason, args);
      expect(await snapshot()).toEqual(before);
      expect(await writes()).toEqual([]);
    }

    test("opens a draft on the only create call and updates it without changing readiness", async () => {
      const create = [...(await plainBranch()), "--draft", ...scope];
      await fixture(list, "[]");
      await fixture(create, `progress\n${url}\n`);

      const first = await publish(args);
      expect([first.code, first.stdout]).toEqual([0, `${url}\n`]);
      expect(await writes()).toEqual([create.join(" ")]);
      expect(await mark(name)).toBe("true");
      expect(await pushedHead(name)).toBe(await fixtureGit(repo, ["rev-parse", "HEAD"]));

      await writeFile(log, "");
      await writeFixture(repo, "--draft", "next change\n");
      await bodyKey("renga.conf");

      const plans = join(temporary, "plans");
      await mkdir(plans);
      await breakStore(plans);

      const title = "feat: both changes";
      const view = ["pr", "view", url, "--json", "body", "--jq", ".body"];
      const edit = ["pr", "edit", url, "--title", title, "--body", agentText];

      await fixture(list, JSON.stringify([draft]));
      await fixture(view, "\n");
      await fixture(edit);

      const retry = await publish([
        "-m",
        "fix: next change",
        "--body",
        await agentBodyFile(),
        "-t",
        title,
        "--draft",
        "--",
        "--draft",
      ]);

      expect([retry.code, retry.stdout], retry.stderr).toEqual([0, `${url}\n`]);
      expect(await writes()).toEqual([edit.join(" ")]);
      expect(await pushedHead(name)).toBe(await fixtureGit(repo, ["rev-parse", "HEAD"]));
      expect(await fixtureGit(origin, ["show", `${name}:--draft`])).toBe("next change\n");
    });

    test("a failed create never falls back to ready and can retry the same commit", async () => {
      const create = [...(await plainBranch()), "--draft", ...scope];
      await fixture(list, "[]");
      await fixture(create, "", 1);
      await refuse("gh pr create failed", args);
      expect(await writes()).toEqual([create.join(" ")]);

      const head = await pushedHead(name);
      await fixture(create, `${url}\n`);
      const result = await publish(args);
      expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
      expect(await pushedHead(name)).toBe(head);
    });

    test("refuses a stack before any write", async () => {
      await fixtureGit(repo, ["add", "a"]);
      await writeFixture(repo, "a", "unstaged change\n");
      await unchanged("draft requires a standalone branch");
    });

    test("respects hands-off delivery", async () => {
      await plainBranch();
      await writeFile(env.RENGA_CONF ?? "", "DELIVERY=hands-off\n");
      await unchanged("delivery mode is not prs");
    });

    test("refuses an unowned remote even when a current mark overrides a legacy grant", async () => {
      await plainBranch();
      await fixtureGit(repo, ["push", "--quiet", "origin", name]);
      await fixture(list, "[]");
      await unchanged("draft requires an owned branch");

      await fixtureGit(repo, ["config", `branch.${name}.skills-owned`, "true"]);
      await fixtureGit(repo, ["config", `branch.${name}.renga-owned`, "false"]);
      await unchanged("draft requires an owned branch");
    });

    test.each(["legacy mark", "project row"])("accepts ownership through a %s", async (source) => {
      const create = [...(await plainBranch()), "--draft", ...scope];
      await fixtureGit(repo, ["push", "--quiet", "origin", name]);

      if (source === "legacy mark")
        await fixtureGit(repo, ["config", `branch.${name}.skills-owned`, "true"]);
      else {
        await editView(
          env,
          join(temporary, "plans", "repo", "index.tsv"),
          () =>
            `id\tslug\tstatus\tpri\teffort\tblocked_by\tctx\tbranch\tupdated\tnote\n001\tplain\tDOING\tP1\tM\t-\t-\t${name}\t2026-12-15\t-\n`,
        );

        await settleViews(env);
      }

      await fixture(list, "[]");
      await fixture(create, `${url}\n`);
      const result = await publish(args);
      expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    });

    const unverifiable = "cannot verify pull request state";
    test("refuses a redirected repository before creating a draft", async () => {
      await plainBranch();
      await fixture(list, "[]");
      await fixture(repository, "https://github.com/test/renamed\n");
      await unchanged(unverifiable);
    });

    test("refuses a push destination outside the repository checked for drafts", async () => {
      await plainBranch();
      env.PUSH_URL = "git@github.com:other/repo.git";
      await fixture(list, "[]");
      await unchanged(unverifiable);
    });

    test("stops before pushing if a draft becomes ready during the commit", async () => {
      await plainBranch();
      await fixtureGit(repo, ["push", "--quiet", "origin", name]);
      await fixtureGit(repo, ["config", `branch.${name}.renga-owned`, "true"]);
      const before = await pushedHead(name);

      await fixture(list, JSON.stringify([draft]));
      const key = list.join(" ").replace(/[^A-Za-z0-9._-]/gu, "_");
      const ready = JSON.stringify([{ ...draft, isDraft: false }]);
      linkScript(
        join(repo, ".git/hooks/post-commit"),
        `#!/bin/sh\necho '${ready}' > "$GH_STUB_DIR/${key}"\n`,
      );

      await refuse("pull request is already ready", args);
      expect(await pushedHead(name)).toBe(before);
      expect(await writes()).toEqual([]);
    });

    test("refuses an open draft whose branch is missing from origin", async () => {
      await plainBranch();
      await fixture(list, JSON.stringify([draft]));
      await unchanged(unverifiable);
    });

    test("a clean retry stops if the draft becomes ready before the push", async () => {
      await plainBranch();
      await fixtureGit(repo, ["push", "--quiet", "origin", name]);
      await fixtureGit(repo, ["config", `branch.${name}.renga-owned`, "true"]);
      await fixtureGit(repo, ["commit", "--quiet", "-am", message]);

      const key = list.join(" ").replace(/[^A-Za-z0-9._-]/gu, "_");
      linkScript(
        join(fixtures, key),
        `#!/bin/sh
if [ -f "$GH_STUB_DIR/seen" ]; then
  echo '${JSON.stringify([{ ...draft, isDraft: false }])}'
else
  touch "$GH_STUB_DIR/seen"
  echo '${JSON.stringify([draft])}'
fi
`,
      );

      await unchanged("pull request is already ready");
    });

    test.each([
      ["ready", JSON.stringify([{ ...draft, isDraft: false }]), 0, "pull request is already ready"],
      ["failed list", "[]", 1, unverifiable],
      ["empty output", "", 0, unverifiable],
      ["invalid JSON", "[", 0, unverifiable],
      ["non-list", "{}", 0, unverifiable],
      ["missing readiness", JSON.stringify([{ ...draft, isDraft: undefined }]), 0, unverifiable],
      ["missing URL", JSON.stringify([{ ...draft, url: "" }]), 0, unverifiable],
      [
        "another repository",
        JSON.stringify([{ ...draft, url: url.replace("/test/", "/other/") }]),
        0,
        unverifiable,
      ],
      ["fork", JSON.stringify([{ ...draft, isCrossRepository: true }]), 0, unverifiable],
      ["multiple matches", JSON.stringify([draft, draft]), 0, unverifiable],
      ["another base", JSON.stringify([{ ...draft, baseRefName: "dev" }]), 0, unverifiable],
    ] as const)("refuses before any write for %s", async (_, output, code, reason) => {
      await plainBranch();
      await fixtureGit(repo, ["push", "--quiet", "origin", name]);
      await fixtureGit(repo, ["config", `branch.${name}.renga-owned`, "true"]);

      const plans = join(temporary, "plans");
      await mkdir(plans);
      await fixture(list, output, code);
      await unchanged(reason);
      expect(await readdir(plans)).toEqual([]);
    });
  });

  test("--body with the body key unset is a usage error before any gh call", async () => {
    const result = await publish(["-m", "feat: x", "--body", await agentBodyFile(), "a"]);
    expect([result.code, result.stdout, result.stderr]).toEqual([2, "", usageLine]);
    expect(await calls()).toEqual([]);
  });

  test("--body with the body key off is a usage error", async () => {
    await writeFile(env.RENGA_CONF ?? "", "DELIVERY=prs\nPR_BODY=off\n");
    const result = await publish(["-m", "feat: x", "--body", await agentBodyFile(), "a"]);
    expect([result.code, result.stderr]).toEqual([2, usageLine]);
    expect(await calls()).toEqual([]);
  });

  test("PR_BODY=agent opens a new PR with the body file as its description", async () => {
    await bodyKey("renga.conf");
    const create = (await plainBranch()).with(-1, agentText);
    await fixture(create, `${url}\n`);

    const result = await publish(["-m", message, "--body", await agentBodyFile(), "a"]);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await calls()).toContain(create.join(" "));
  });

  test("AGENT_DISCLOSURE=on starts the agent body with the disclosure sentence and a blank line", async () => {
    await writeFile(env.RENGA_CONF ?? "", "DELIVERY=prs\nPR_BODY=agent\nAGENT_DISCLOSURE=on\n");
    const create = (await plainBranch()).with(-1, `${disclosure}\n\n${agentText}`);
    await fixture(create, `${url}\n`);

    const result = await publish(["-m", message, "--body", await agentBodyFile(), "a"]);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await readFile(log, "utf8")).toContain(
      `pr create --base main --head feat/plain --title ${message} --body ${disclosure}\n\n${agentText}\n`,
    );
  });

  test("AGENT_DISCLOSURE=on with no body key logs the calls of no key at all", async () => {
    await fixture(await plainBranch(), `${url}\n`);
    expect((await publish()).code).toBe(0);
    const bare = await calls();

    await writeFile(log, "");
    await writeFile(env.RENGA_CONF ?? "", "DELIVERY=prs\nAGENT_DISCLOSURE=on\n");

    await fixtureGit(repo, ["checkout", "--quiet", "-b", "feat/other", "main"]);
    await fixtureGit(repo, ["config", "branch.feat/other.renga-base", "origin/main"]);
    await writeFixture(repo, "a", "other\n");
    await fixture(prArgs("feat/other"));
    await fixture(
      ["pr", "create", "--base", "main", "--head", "feat/other", "--title", message, "--body", ""],
      `${url}\n`,
    );

    expect((await publish()).code).toBe(0);
    expect((await calls()).map((call) => call.replaceAll("feat/other", "feat/plain"))).toEqual(
      bare,
    );
  });

  test("invalid outgoing value: PR_BODY=yes notes the skip on stderr and publishes as off", async () => {
    await writeFile(env.RENGA_CONF ?? "", "DELIVERY=prs\nPR_BODY=off\n");
    await fixture(await plainBranch(), `${url}\n`);

    const valid = await publish();
    const bare = await calls();
    expect(valid.code).toBe(0);
    expect(valid.stderr).not.toContain("settings: ");

    await writeFile(log, "");
    await writeFile(env.RENGA_CONF ?? "", "DELIVERY=prs\nPR_BODY=yes\n");

    await fixtureGit(repo, ["checkout", "--quiet", "-b", "feat/other", "main"]);
    await fixtureGit(repo, ["config", "branch.feat/other.renga-base", "origin/main"]);
    await writeFixture(repo, "a", "other\n");
    await fixture(prArgs("feat/other"));
    await fixture(
      ["pr", "create", "--base", "main", "--head", "feat/other", "--title", message, "--body", ""],
      `${url}\n`,
    );

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, valid.stdout]);
    expect(result.stderr).toContain(
      `settings: ${env.RENGA_CONF}: PR_BODY=yes is not valid, skipped\n`,
    );

    expect((await calls()).map((call) => call.replaceAll("feat/other", "feat/plain"))).toEqual(
      bare,
    );

    const refused = await publish(["-m", "feat: x", "--body", await agentBodyFile(), "a"]);
    expect([refused.code, refused.stdout, refused.stderr]).toEqual([
      2,
      "",
      `settings: ${env.RENGA_CONF}: PR_BODY=yes is not valid, skipped\n${usageLine}`,
    ]);
  });

  test("PR_BODY=agent replaces the body gh stack submit generated on a stacked layer", async () => {
    await bodyKey("renga.conf");
    await fixture(["pr", "edit", url, "--title", message, "--body", agentText], "edited\n");

    const result = await publish(["-m", message, "--body", await agentBodyFile(), "a"]);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect((await calls()).filter((call) => /^stack submit |^pr edit /.test(call))).toEqual([
      "stack submit --auto --open",
      `pr edit ${url} --title ${message} --body ${agentText}`,
    ]);
  });

  test("PR_BODY=agent without --body refuses naming --body before any gh call", async () => {
    await bodyKey("renga.conf");
    const head = await fixtureGit(repo, ["rev-parse", "HEAD"]);

    await refuse("the PR body setting is agent, pass --body <file>");
    expect(await fixtureGit(repo, ["rev-parse", "HEAD"])).toBe(head);
    expect(await calls()).toEqual([]);
  });

  for (const layer of ["renga.conf", "git config"] as const) {
    test(`agent body through ${layer} keeps an existing body and says kept`, async () => {
      await bodyKey(layer);
      await plainBranch();
      await fixture(prArgs("feat/plain"), url);
      await fixture(
        ["pr", "view", url, "--json", "body", "--jq", ".body"],
        "Written by a teammate\n",
      );

      await fixture(["pr", "edit", url, "--title", message], "edited\n");

      const result = await publish(["-m", message, "--body", await agentBodyFile(), "a"]);
      expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
      expect(result.stderr).toContain(`publish: kept the existing body of ${url}\n`);
      expect((await calls()).filter((call) => call.startsWith("pr edit "))).toEqual([
        `pr edit ${url} --title ${message}`,
      ]);
    });

    test(`agent body through ${layer} refuses a home path before any git or gh write`, async () => {
      await bodyKey(layer);
      await plainBranch();
      const head = await fixtureGit(repo, ["rev-parse", "HEAD"]);

      await refuse("the PR body holds a home path: /Users/anyone/x", [
        "-m",
        message,
        "--body",
        await agentBodyFile("/Users/anyone/x"),
        "a",
      ]);

      expect(await fixtureGit(repo, ["rev-parse", "HEAD"])).toBe(head);
      expect(await fixtureGit(repo, ["diff", "--cached", "--name-only"])).toBe("");
      expect(await calls()).toEqual([]);
      await expect(
        fixtureGit(origin, ["rev-parse", "--verify", "--quiet", "refs/heads/feat/plain"]),
      ).rejects.toThrow();
    });
  }

  test("a rerun keeps the body the first attempt set and stays quiet about it", async () => {
    await bodyKey("renga.conf");
    await plainBranch();
    await fixture(prArgs("feat/plain"), url);
    await fixture(["pr", "view", url, "--json", "body", "--jq", ".body"], `${agentText}\r\n`);
    await fixture(["pr", "edit", url, "--title", message], "edited\n");

    const result = await publish(["-m", message, "--body", await agentBodyFile(), "a"]);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(result.stderr).not.toContain("kept");
    expect((await calls()).filter((call) => call.startsWith("pr edit "))).toEqual([
      `pr edit ${url} --title ${message}`,
    ]);
  });

  test("an open PR with a blank or template body takes the agent body", async () => {
    await bodyKey("renga.conf");
    await plainBranch();
    await fixture(prArgs("feat/plain"), url);
    await fixture(["pr", "view", url, "--json", "body", "--jq", ".body"], "\n");
    await fixture(["pr", "edit", url, "--title", message, "--body", agentText], "edited\n");

    const result = await publish(["-m", message, "--body", await agentBodyFile(), "a"]);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await calls()).toContain(`pr edit ${url} --title ${message} --body ${agentText}`);
  });

  test("initializes the chain and emits only the URL", async () => {
    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(result.stderr).toContain("initialized\n");
    expect(
      (await calls()).filter((call) => /^stack (init|view|submit) |^pr edit /.test(call)),
    ).toEqual([
      `stack init --base main feat/parent ${branch}`,
      "stack view --json",
      "stack submit --auto --open",
      `pr edit ${url} --title ${message} --body `,
    ]);

    expect(await fixtureGit(repo, ["log", "-1", "--format=%B"])).toBe(`${message}\n\n`);
    expect(await fixtureGit(repo, ["show", "--name-only", "--format=", "HEAD"])).toBe("a\n");
  });

  test.each([
    [["feat/aXb+c", "feat/parent"], true],
    [[branch, "feat/parent"], false],
  ] as const)("registration compares exact names: %j", async (names, adds) => {
    await state(names);

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);

    const recorded = await calls();
    expect(recorded.some((call) => call.startsWith("stack init "))).toBe(false);
    expect(recorded.includes(`stack add ${branch}`)).toBe(adds);
    if (adds) expect(await readFile(join(fixtures, "add.from"), "utf8")).toBe("feat/parent\n");

    expect(await fixtureGit(repo, ["branch", "--show-current"])).toBe(`${branch}\n`);
  });

  async function linkedChild(main: readonly string[]): Promise<string> {
    const child = join(temporary, "child");
    await fixtureGit(repo, ["checkout", "--quiet", "--", "a"]);
    await fixtureGit(repo, ["checkout", "--quiet", ...main]);

    await fixtureGit(repo, ["worktree", "add", "--quiet", child, branch]);
    await writeFixture(child, "a", "changed\n");

    return child;
  }

  async function stackWrites(): Promise<string[]> {
    return (await calls()).filter((call) => /^stack (init|add|submit) /.test(call));
  }

  test("a linked worktree adds its layer from the worktree holding the parent", async () => {
    const child = await linkedChild(["feat/parent"]);
    await state(["feat/parent"]);

    const result = await publish(undefined, child);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await stackWrites()).toEqual([`stack add ${branch}`, "stack submit --auto --open"]);

    expect(await readFile(join(fixtures, "add.cwd"), "utf8")).toBe(repo);
    expect(await readFile(join(fixtures, "add.from"), "utf8")).toBe("feat/parent\n");
    expect(await fixtureGit(repo, ["branch", "--show-current"])).toBe("feat/parent\n");
    expect(await fixtureGit(child, ["branch", "--show-current"])).toBe(`${branch}\n`);
  });

  test("a linked worktree checks out a parent no worktree holds", async () => {
    const child = await linkedChild(["main"]);
    await state(["feat/parent"]);

    const result = await publish(undefined, child);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await stackWrites()).toEqual([`stack add ${branch}`, "stack submit --auto --open"]);

    expect(await readFile(join(fixtures, "add.cwd"), "utf8")).toBe(child);
    expect(await readFile(join(fixtures, "add.from"), "utf8")).toBe("feat/parent\n");
    expect(await fixtureGit(child, ["branch", "--show-current"])).toBe(`${branch}\n`);
  });

  test("a parent held mid operation refuses before any stack write", async () => {
    const child = await linkedChild(["--detach", "feat/parent"]);
    await state(["feat/parent"]);
    await writeFixture(repo, ".git/rebase-merge/head-name", "refs/heads/feat/parent\n");

    await refuse(`${repo} holds feat/parent mid operation, finish it first`, undefined, child);
    expect(await stackWrites()).toEqual([]);
  });

  test("a parent only in a linked worktree's older catalog still takes add", async () => {
    const child = await linkedChild(["feat/parent"]);
    await state(["feat/parent"], "main", join(repo, ".git/worktrees/child"));

    const result = await publish(undefined, child);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await stackWrites()).toEqual([`stack add ${branch}`, "stack submit --auto --open"]);
    expect(await readFile(join(fixtures, "add.cwd"), "utf8")).toBe(repo);
  });

  test("a parent held mid bisect without checkout refuses before any stack write", async () => {
    const child = await linkedChild(["feat/parent"]);
    await state(["feat/parent"]);
    await fixtureGit(repo, ["bisect", "start", "--no-checkout"]);

    await refuse(`${repo} holds feat/parent mid operation, finish it first`, undefined, child);
    expect(await stackWrites()).toEqual([]);
  });

  test("a holder git cannot place refuses before any stack write", async () => {
    const meta = join(temporary, "meta", "repo.git");
    await mkdir(join(temporary, "meta"));
    await rename(join(repo, ".git"), meta);
    await writeFile(join(repo, ".git"), `gitdir: ${meta}\n`);

    const child = await linkedChild(["feat/parent"]);
    await state(["feat/parent"], "main", meta);

    await refuse("cannot find the checkout holding feat/parent", undefined, child);
    expect(await stackWrites()).toEqual([]);
  });

  test("gh stack older than 0.2.0 refuses before any stack write", async () => {
    await fixture(["stack", "--version"], "gh stack version 0.1.1\n");
    await refuse("gh stack 0.1.1 is older than 0.2.0, run gh extension upgrade stack");
    expect(await stackWrites()).toEqual([]);
  });

  test("a lower layer in a stack without the parent refuses before init", async () => {
    await fixtureGit(repo, ["branch", "feat/base", "main"]);
    await fixtureGit(repo, ["config", "branch.feat/base.renga-base", "origin/main"]);
    await fixtureGit(repo, ["config", "branch.feat/parent.renga-base", "feat/base"]);
    await fixture(prArgs("feat/base"), "https://github.com/test/repo/pull/base");
    await state(["feat/base"]);

    await refuse("feat/base is in a stack without feat/parent");
    expect(await stackWrites()).toEqual([]);
  });

  function mergedArgs(name: string): string[] {
    return [
      "pr",
      "list",
      "--head",
      name,
      "--state",
      "merged",
      "--json",
      "headRefOid,mergedAt",
      "--jq",
      "max_by(.mergedAt) | .headRefOid // empty",
    ];
  }

  test("a merged ancestor refuses naming the restack-layer move before any push", async () => {
    const head = (await fixtureGit(repo, ["rev-parse", "feat/parent"])).trim();
    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"), `${head}\n`);

    await refuse(
      `ancestor feat/parent merged, run renga restack-layer --onto origin/main ${head} on ${branch} first`,
    );

    expect(await onOrigin(branch)).toBe(false);
    expect(await stackWrites()).toEqual([]);
  });

  test("a merged ancestor that moved past the layer names the commit the layer inherited", async () => {
    const inherited = (await fixtureGit(repo, ["rev-parse", "feat/parent"])).trim();
    const later = (
      await fixtureGit(repo, ["commit-tree", "-p", inherited, "-m", "later", `${inherited}^{tree}`])
    ).trim();

    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"), `${later}\n`);

    await refuse(
      `ancestor feat/parent merged, run renga restack-layer --onto origin/main ${inherited} on ${branch} first`,
    );
  });

  test("a merged head git cannot read is named as gh gave it", async () => {
    const head = "1111111111111111111111111111111111111111";
    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"), `${head}\n`);

    await refuse(
      `ancestor feat/parent merged, run renga restack-layer --onto origin/main ${head} on ${branch} first`,
    );
  });

  test("an ancestor with no PR of any state keeps the no open PR refusal", async () => {
    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"));

    await refuse("ancestor feat/parent has no open PR");
    expect(await onOrigin(branch)).toBe(false);
    expect(await stackWrites()).toEqual([]);
  });

  async function baseLayer(): Promise<void> {
    await fixtureGit(repo, ["branch", "feat/base", "main"]);
    await fixtureGit(repo, ["config", "branch.feat/base.renga-base", "origin/main"]);
    await fixtureGit(repo, ["config", "branch.feat/parent.renga-base", "feat/base"]);
  }

  test("a merged bottom layer under an open parent names the parent", async () => {
    const head = "2222222222222222222222222222222222222222";
    await baseLayer();

    await fixture(prArgs("feat/base"));
    await fixture(mergedArgs("feat/base"), `${head}\n`);

    await refuse(
      `ancestor feat/base merged, run renga restack-layer --onto origin/main ${head} on feat/parent first`,
    );

    expect(await calls()).not.toContain(mergedArgs("feat/parent").join(" "));
  });

  test("a merged run names its highest layer and the layer above it", async () => {
    const head = "4444444444444444444444444444444444444444";
    await baseLayer();

    await fixture(prArgs("feat/base"));
    await fixture(mergedArgs("feat/base"), "2222222222222222222222222222222222222222\n");
    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"), `${head}\n`);

    await refuse(
      `ancestor feat/parent merged, run renga restack-layer --onto origin/main ${head} on ${branch} first`,
    );

    expect(await onOrigin(branch)).toBe(false);
    expect(await stackWrites()).toEqual([]);
  });

  test("a merged ancestor above an unmerged one keeps the no open PR refusal", async () => {
    await baseLayer();

    await fixture(prArgs("feat/base"), "https://github.com/test/repo/pull/base");
    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"), "3333333333333333333333333333333333333333\n");

    await refuse("ancestor feat/parent has no open PR");
    expect(await calls()).not.toContain(mergedArgs("feat/parent").join(" "));
  });

  test("ancestors with open PRs make no merged PR read", async () => {
    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect((await calls()).some((call) => call.includes("--state merged"))).toBe(false);
  });

  test("a failed merged PR read refuses as the open PR read does", async () => {
    await fixture(prArgs("feat/parent"));
    await fixture(mergedArgs("feat/parent"), "", 1);

    await refuse("gh pr list failed for feat/parent");
    expect(await stackWrites()).toEqual([]);
  });

  async function upperLayer(extra: Record<string, unknown> = {}): Promise<void> {
    await state(["feat/parent", branch, "feat/upper"]);
    await fixture(prArgs("feat/upper"));
    await fixture(
      ["stack", "view", "--json"],
      JSON.stringify({
        trunk: "main",
        currentBranch: branch,
        branches: [
          { name: "feat/parent", head: "parent-head", pr: { number: 1 } },
          { name: branch, head: "head" },
          { name: "feat/upper", head: "upper-head", ...extra },
        ],
      }),
    );
  }

  test("a registered layer with no open PR refuses before any push or submit", async () => {
    await upperLayer();

    await refuse("feat/upper has no open PR, publish it first");
    expect((await calls()).some((call) => /^stack submit |^pr edit /.test(call))).toBe(false);
    expect(await onOrigin(branch)).toBe(false);
  });

  test("a registered layer with its own open PR lets submit run", async () => {
    await upperLayer();
    await fixture(prArgs("feat/upper"), "https://github.com/test/repo/pull/upper");

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await calls()).toContain("stack submit --auto --open");
  });

  test("a merged layer needs no open PR, since submit skips it", async () => {
    await upperLayer({ isMerged: true });

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await calls()).not.toContain(prArgs("feat/upper").join(" "));
  });

  async function upperOnOrigin(local: boolean): Promise<void> {
    const tip = (await fixtureGit(repo, ["rev-parse", "feat/parent"])).trim();
    const ahead = (
      await fixtureGit(repo, ["commit-tree", "-p", tip, "-m", "upper", `${tip}^{tree}`])
    ).trim();

    await fixtureGit(repo, ["push", "--quiet", "origin", `${ahead}:refs/heads/feat/upper`]);
    if (local) await fixtureGit(repo, ["branch", "feat/upper", tip]);
  }

  test.each([
    ["one commit ahead of its local branch", true],
    ["with its local branch gone", false],
  ])("a merged layer on origin %s leaves the tip comparison", async (_, local) => {
    await upperLayer({ isMerged: true });
    await upperOnOrigin(local);

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
  });

  test("an unmerged layer on origin ahead of its local branch still refuses", async () => {
    await upperLayer();
    await fixture(prArgs("feat/upper"), "https://github.com/test/repo/pull/upper");
    await upperOnOrigin(true);

    await refuse("origin/feat/upper has commits feat/upper lacks, rebase before publishing");
    expect((await calls()).some((call) => /^stack submit |^pr edit /.test(call))).toBe(false);
  });

  test("a queued layer whose PR is no longer open still refuses", async () => {
    await upperLayer({ isQueued: true });
    await refuse("feat/upper has no open PR, publish it first");
  });

  test("an existing PR mentioning the gh-stack URL in prose keeps its body", async () => {
    await fixture(prArgs(branch), url);
    await fixture(
      ["pr", "view", url, "--json", "body", "--jq", ".body"],
      "See https://github.com/github/gh-stack for usage\n",
    );

    await fixture(["pr", "edit", url, "--title", message], "edited\n");

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect((await calls()).filter((call) => call.startsWith("pr edit "))).toEqual([
      `pr edit ${url} --title ${message}`,
    ]);
  });

  test("real stack JSON refuses a remote layer ahead of local", async () => {
    await fixtureGit(repo, ["checkout", "--quiet", "feat/parent"]);
    const local = (await fixtureGit(repo, ["rev-parse", "HEAD"])).trimEnd();
    await fixtureGit(repo, ["commit", "--quiet", "--allow-empty", "-m", "feat: remote change"]);

    const remote = await fixtureGit(repo, ["rev-parse", "HEAD"]);
    await fixtureGit(repo, ["push", "--quiet", "origin", "feat/parent"]);
    await fixtureGit(repo, ["checkout", "--quiet", branch]);
    await fixtureGit(repo, ["branch", "--force", "feat/parent", local]);

    await refuse("origin/feat/parent has commits feat/parent lacks, rebase before publishing");
    expect(await fixtureGit(repo, ["rev-parse", "origin/feat/parent"])).toBe(remote);
    expect((await calls()).some((call) => /^stack submit |^pr edit /.test(call))).toBe(false);
  });

  test.each([
    ["feat: first\nsecond", "multi line message"],
    ["feat: carriage\rreturn", "multi line message"],
    [`feat: ${"a".repeat(45)}`, "longer than 50 characters"],
    ["missing prefix", "no Conventional prefix"],
    ["Co-authored-by: a <a@b>", "no Conventional prefix"],
  ])("invalid message and title refuse before git: %j", async (value, reason) => {
    const gitLog = join(temporary, "git.log");
    await writeFile(gitLog, "");
    await writeFile(
      join(testBin, "git"),
      `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(gitLog)}, "called");\nprocess.exit(1);\n`,
    );

    await chmod(join(testBin, "git"), 0o755);

    await refuse(reason, ["-m", value, "a"]);
    await refuse(reason, ["-m", message, "-t", value, "a"]);
    expect(await readFile(gitLog, "utf8")).toBe("");
    expect(await calls()).toEqual([]);
  });

  test.each(
    [
      [],
      ["-m"],
      ["-m", message],
      ["-m", message, "-m", message, "a"],
      ["-x", "a"],
      ["-m", message, "-t", message, "-t", message, "a"],
      ["--draft", "-m", message, "--draft", "a"],
      ["-m", message, "--draft=false", "a"],
    ].map((args) => [args] as const),
  )("usage: %j", async (args) => {
    const result = await publish(args);
    expect([result.code, result.stdout, result.stderr]).toEqual([2, "", usageLine]);
    expect(await calls()).toEqual([]);
  });

  test("accepts attached options and stops parsing at --", async () => {
    const result = await publish([`-m${message}`, `-t${message}`, "--", "a"]);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
  });

  test("staged outside paths refuse before reading an invalid recorded base", async () => {
    await fixtureGit(repo, ["config", `branch.${branch}.renga-base`, "missing"]);
    await writeFixture(repo, "unrelated", "changed\n");
    await fixtureGit(repo, ["add", "unrelated"]);

    await refuse("already staged outside the file list: unrelated");
    expect(await calls()).toEqual([]);
  });

  test("directory and glob pathspecs include only selected paths", async () => {
    await writeFixture(repo, "nested/first", "one\n");
    await writeFixture(repo, "nested/second", "two\n");
    await fixtureGit(repo, ["add", "nested"]);

    const result = await publish(["-m", message, "nested/*"]);
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await fixtureGit(repo, ["show", "--name-only", "--format=", "HEAD"])).toBe(
      "nested/first\nnested/second\n",
    );

    expect(await fixtureGit(repo, ["diff", "--name-only"])).toBe("a\n");
  });

  test("altered messages reset only the new commit and retain the index", async () => {
    const before = await fixtureGit(repo, ["rev-parse", "HEAD"]);
    await writeFixture(
      repo,
      ".git/hooks/commit-msg",
      '#!/bin/sh\nprintf "\\nCo-authored-by: hook <hook@example.com>\\n" >> "$1"\n',
    );

    await chmod(join(repo, ".git/hooks/commit-msg"), 0o755);

    await refuse("commit message was altered by a hook or template");
    expect(await fixtureGit(repo, ["rev-parse", "HEAD"])).toBe(before);
    expect(await fixtureGit(repo, ["diff", "--cached", "--name-only", "-z"])).toBe("a\0");
    expect(await calls()).toEqual([]);
  });

  test("failed commits preserve HEAD and the index without resetting", async () => {
    const before = await fixtureGit(repo, ["rev-parse", "HEAD"]);
    await writeFixture(repo, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
    await chmod(join(repo, ".git/hooks/pre-commit"), 0o755);

    await refuse("git commit failed");
    expect(await fixtureGit(repo, ["rev-parse", "HEAD"])).toBe(before);
    expect(await fixtureGit(repo, ["diff", "--cached", "--name-only", "-z"])).toBe("a\0");
    expect(await calls()).toEqual([]);
  });

  test.each(["not json", '{"stacks":{}}'])("malformed stack state refuses: %s", async (content) => {
    await writeFile(join(repo, ".git/gh-stack"), content);
    await refuse(`cannot read ${join(repo, ".git/gh-stack")}`);
    expect((await calls()).some((call) => /^stack (init|add|view|submit) /.test(call))).toBe(false);
  });

  test("trunk.branch never registers the current branch", async () => {
    await state([], branch);

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(await calls()).toContain(`stack init --base main feat/parent ${branch}`);
  });

  test("template precedence and frontmatter clear a generated body", async () => {
    await fixture(prArgs(branch), url);
    await writeFixture(
      repo,
      ".github/pull-request-template.md",
      "---\r\nname: default\r\n---\r\n\n  Describe it.\n",
    );

    await writeFixture(repo, "PULL_REQUEST_TEMPLATE.md", "other");
    await writeFixture(repo, "docs/pull_request_template.md", "another");
    await fixture(["pr", "view", url, "--json", "body", "--jq", ".body"], "\tDescribe it.\r\n");

    const result = await publish();
    expect([result.code, result.stdout]).toEqual([0, `${url}\n`]);
    expect(templateBody(repo)).toBe("Describe it.");
    expect(await calls()).toContain(`pr edit ${url} --title ${message} --body `);
  });
});

describe("publish message rule", () => {
  test.each(["feat: valid", "fix(scope)!: change", "chore: x", `feat: ${"😀".repeat(44)}`])(
    "accepts %s",
    (value) => {
      expect(messageProblem(value)).toBeUndefined();
      expect(MESSAGE.test(value)).toBe(true);
    },
  );

  test.each([
    "",
    "feat: ",
    "feat: trailing ",
    "feat(): empty",
    "feat(two words): spaced",
    "feat: \t",
  ])("rejects %j", (value) => {
    expect(messageProblem(value)).toBe("no Conventional prefix");
  });

  test("length counts code points and multiline takes priority", () => {
    expect(messageProblem(`feat: ${"😀".repeat(45)}`)).toBe("longer than 50 characters");
    expect(messageProblem(`feat: ${"x".repeat(100)}\n`)).toBe("multi line message");
    expect(MESSAGE.test("feat: x\ry")).toBe(false);
    expect(messageProblem("feat: x\ry")).toBe("multi line message");
  });

  test("messages use <type>(<scope>): <summary> without scope or edge whitespace", () => {
    for (const scope of ["x y", "x\ty"]) expect(MESSAGE.test(`feat(${scope}): y`)).toBe(false);

    for (const whitespace of [" ", "\t", "\u00a0"]) {
      expect(MESSAGE.test(`feat(x): ${whitespace}y`)).toBe(false);
      expect(MESSAGE.test(`feat(x): y${whitespace}`)).toBe(false);
    }

    expect(MESSAGE.test("feat(x): y")).toBe(true);
  });

  test("Unicode line and paragraph separators count as a second line", () => {
    for (const separator of ["\u2028", "\u2029"])
      expect(messageProblem(`feat: x${separator}y`)).toBe("multi line message");
  });

  test("control characters fail anywhere in the message", () => {
    for (const control of ["\x1c", "\x1f", "\x85", "\x07"]) {
      expect(MESSAGE.test(`feat(a${control}b): add x`)).toBe(false);
      expect(MESSAGE.test(`feat: ${control}add x`)).toBe(false);
      expect(MESSAGE.test(`feat: add${control}x`)).toBe(false);
      expect(MESSAGE.test(`feat: add x${control}`)).toBe(false);
    }
  });
});

describe("process runner", () => {
  test("a read deadline returns while a grandchild still holds the pipe", async () => {
    const io = { ...processIo(), env: { ...process.env, RENGA_READ_FLOOR_MS: undefined } };
    const held = await mkdtemp(join(tmpdir(), "renga-publish-held-"));
    const holder = "n=0; while [ -e hold ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done";
    try {
      const result = await run(
        held,
        ["sh", "-c", `: > hold; ${holder} & exec sleep 30`],
        { capture: true, timeout: 300 },
        io,
      );

      expect(result.code).toBeUndefined();
    } finally {
      await removeTemporary(held);
    }
  }, 20_000);

  test("a write has no deadline", async () => {
    const result = await run(tmpdir(), ["sh", "-c", "sleep 0.5; printf done"], {
      capture: true,
      write: true,
      timeout: 100,
    });

    expect(result).toEqual({ code: 0, output: "done" });
  });
});

describe("publish stack and template rules", () => {
  test("view uses branches[].name and rejects malformed JSON", () => {
    expect(
      stackLayers(
        '{"trunk":"main","currentBranch":"feat/a","branches":[{"name":"feat/a","head":"oid","pr":{"number":1}}]}',
      ),
    ).toEqual([{ name: "feat/a", merged: false }]);

    expect(
      stackLayers(
        '{"branches":[{"name":"a","isMerged":true,"isQueued":false},{"name":"b","isMerged":false,"isQueued":true}]}',
      ),
    ).toEqual([
      { name: "a", merged: true },
      { name: "b", merged: false },
    ]);

    for (const value of [
      "not json",
      "{}",
      '{"branches":{}}',
      '{"branches":[{}]}',
      '{"branches":[{"name":"a","isMerged":"true"}]}',
    ])
      expect(stackLayers(value)).toBeUndefined();
  });

  test("missing stack state is unregistered", () => {
    expect(registered(join(tmpdir(), "renga-publish-no-such-directory"), branch)).toBe(false);
  });

  test("a stray file among the worktrees is skipped", async () => {
    const common = await mkdtemp(join(tmpdir(), "renga-publish-common-"));
    await writeFixture(common, "worktrees/.DS_Store", "");
    await writeFixture(common, "worktrees/child/gh-stack", JSON.stringify({ stacks: [] }));

    try {
      expect(registered(common, branch)).toBe(false);
    } finally {
      await removeTemporary(common);
    }
  });

  test("ASCII trim preserves non-ASCII whitespace", () => {
    expect(asciiTrim(" \t\n\r\f\vx \t\n\r\f\v")).toBe("x");
    expect(asciiTrim("\u00a0x\u00a0")).toBe("\u00a0x\u00a0");
  });

  test("frontmatter is stripped only at the start", () => {
    expect(stripFrontmatter("---\nname: x\n---\n\nbody\n")).toBe("body");
    expect(stripFrontmatter("---\nnever closed\n")).toBe("");
    expect(stripFrontmatter("\n---\nbody\n")).toBe("---\nbody");
  });

  test("an agent body replaces only a blank, generated or template body", () => {
    const footer =
      '<sub>Stack created with <a href="https://github.com/github/gh-stack">GitHub Stacks CLI</a></sub>';

    expect(agentBodyAction(" \n", "Agent.", undefined)).toBe("set");
    expect(agentBodyAction(`\n${footer}\n`, "Agent.", undefined)).toBe("set");
    expect(agentBodyAction(`Commit body\n\n---\n\n${footer}`, "Agent.", undefined)).toBe("keep");
    expect(agentBodyAction(" Describe it.\r\n", "Agent.", "Describe it.")).toBe("set");
    expect(agentBodyAction("Describe it.\r\nWhy.\r\n", "Agent.", "Describe it.\nWhy.")).toBe("set");

    expect(agentBodyAction("Agent.\r\n", "Agent.", undefined)).toBe("same");
    expect(agentBodyAction("Written by a teammate", "Agent.", undefined)).toBe("keep");
    expect(
      agentBodyAction("See https://github.com/github/gh-stack for stacks.", "Agent.", undefined),
    ).toBe("keep");
  });

  test("a CRLF template read through templateBody still takes the agent body", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "renga-template-")));
    await mkdir(join(root, ".github"));
    await writeFile(join(root, ".github/pull_request_template.md"), "Describe it.\r\nWhy.\r\n");

    const template = templateBody(root);
    await removeTemporary(root);

    expect(agentBodyAction("Describe it.\nWhy.\n", "Agent.", template)).toBe("set");
    expect(agentBodyAction("Describe it.\r\nWhy.", "Agent.", template)).toBe("set");
  });

  test("only a footer ended body and a matching template body are cleared", () => {
    expect(clearGeneratedBody("Generated by https://github.com/github/gh-stack", undefined)).toBe(
      false,
    );

    expect(clearGeneratedBody(" \tDescribe it.\r\n", "Describe it.")).toBe(true);

    expect(clearGeneratedBody("Review bot summary", "Describe it.")).toBe(false);
    expect(clearGeneratedBody("", undefined)).toBe(false);
    expect(clearGeneratedBody("\u00a0Describe it.", "Describe it.")).toBe(false);
  });

  test("a gh-stack URL in prose is not a generated body", () => {
    const footer =
      '<sub>Stack created with <a href="https://github.com/github/gh-stack">GitHub Stacks CLI</a></sub>';

    expect(clearGeneratedBody("See https://github.com/github/gh-stack for usage", undefined)).toBe(
      false,
    );

    expect(clearGeneratedBody(`${footer}\n\nThanks`, undefined)).toBe(false);
    expect(clearGeneratedBody(`Commit body\r\n\r\n---\r\n\r\n${footer}\r\n`, undefined)).toBe(true);

    expect(clearGeneratedBody(footer, undefined)).toBe(true);
    expect(clearGeneratedBody("Describe it.\r\nWhy.\r\n", "Describe it.\nWhy.")).toBe(true);
  });
});
