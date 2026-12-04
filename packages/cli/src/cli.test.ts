import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { greenUsage } from "./areas/pr.ts";
import { testUsage } from "./areas/install.ts";
import { audit } from "./audit/audit.ts";
import { areas, suites } from "./cli.ts";
import { commitFixture, createRepo, fixtureGit, writeFixture } from "./test/fixtures.ts";
import { removeTemporary, runCommand } from "./test/process.ts";
import { parseTestOptions } from "./test/command.ts";

const repositories: string[] = [];
const checkout = resolve(import.meta.dir, "../../..");
const bin = join(checkout, "skills/playbook/bin/renga");

async function fixture(): Promise<string> {
  const repo = await createRepo();
  repositories.push(repo);
  return repo;
}

async function cli(repo: string, args: readonly string[]) {
  return runCommand([bin, "--root", join(repo, "skills"), ...args], { cwd: repo });
}

afterEach(async () => {
  await Promise.all(repositories.splice(0).map(removeTemporary));
});

const fallbackBun = ["/opt/homebrew/bin/bun", "/usr/local/bin/bun"].some((path) =>
  existsSync(path),
);

describe("cli", () => {
  test.skipIf(fallbackBun)("missing Bun denies pre-tool-use on stdout and exits zero", async () => {
    const home = await mkdtemp(join(tmpdir(), "renga-wrapper-"));
    repositories.push(home);

    for (const args of [
      ["hook", "pre-tool-use"],
      ["hook", "pre-tool-use", "extra"],
      ["--root", home, "hook", "pre-tool-use"],
    ]) {
      const result = await runCommand([bin, ...args], {
        cwd: home,
        env: { ...process.env, HOME: home, PATH: "/usr/bin:/bin", AGENT_HOOKS: "0" },
      });

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "Blocked: bun was not found, so the commit guard cannot run and every shell command stays blocked. Install Bun 1.4.0 or newer outside this session and put bun on PATH or in ~/.bun/bin."}}\n',
      );
    }
  });

  test("a crashing guard denies while other verbs keep their exit code", async () => {
    const checkout = await mkdtemp(join(tmpdir(), "renga-crash-"));
    repositories.push(checkout);

    await mkdir(join(checkout, "skills/playbook/bin"), { recursive: true });
    await mkdir(join(checkout, "packages/cli/src"), { recursive: true });
    await cp(bin, join(checkout, "skills/playbook/bin/renga"));
    await Bun.write(join(checkout, "bunfig.toml"), "");
    await Bun.write(join(checkout, "packages/cli/src/cli.ts"), "process.exit(3);\n");

    const wrapper = join(checkout, "skills/playbook/bin/renga");
    for (const args of [
      ["hook", "pre-tool-use"],
      ["--root", checkout, "hook", "pre-tool-use"],
    ]) {
      const result = await runCommand([wrapper, ...args], { cwd: checkout, env: process.env });

      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason).toStartWith(
        "Blocked: the commit guard exited with an error",
      );
    }

    const other = await runCommand([wrapper, "hook", "post-tool-use"], {
      cwd: checkout,
      env: process.env,
    });

    expect(other.code).toBe(3);
    expect(other.stdout).toBe("");
  });

  test.skipIf(fallbackBun)("missing Bun and an unset HOME still deny pre-tool-use", async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: "/usr/bin:/bin" };
    delete env.HOME;
    const result = await runCommand([bin, "hook", "pre-tool-use"], { cwd: tmpdir(), env });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test.skipIf(fallbackBun)("missing Bun keeps other verbs on stderr with exit 127", async () => {
    const home = await mkdtemp(join(tmpdir(), "renga-wrapper-"));
    repositories.push(home);

    for (const args of [[], ["hook"], ["hook", "post-tool-use"], ["test", "--all"]]) {
      const result = await runCommand([bin, ...args], {
        cwd: home,
        env: { ...process.env, HOME: home, PATH: "/usr/bin:/bin" },
      });

      expect(result.code).toBe(127);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        "renga: install Bun 1.4.0 or newer and put bun on PATH or in ~/.bun/bin.\n",
      );
    }
  });

  test("help exits zero and lists the test usage without reading repo state", async () => {
    const repo = await fixture();
    const result = await cli(repo, ["--help"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("renga test [--all | --list | <name>...] [--jobs <n>]");
    expect(result.stderr).toBe("");
  });

  test("verb help prints the registry usage without running the verb or its sync", async () => {
    const home = await mkdtemp(join(tmpdir(), "renga-help-"));
    repositories.push(home);

    const absent = join(home, "Absent");
    const sentinel = join(home, "Plans");
    await mkdir(sentinel);

    const run = async (args: readonly string[], plans: string) => {
      await writeFile(join(sentinel, "plans.db"), "");
      return runCommand([bin, ...args], {
        cwd: home,
        env: { ...process.env, HOME: home, PLANS_DIR: plans, HUB_URL: "http://127.0.0.1:9" },
      });
    };

    const verbs = areas.flatMap((area) => area.verbs);
    for (const name of [["plans", "frontier"], ["plans", "add"], ["delivery"], ["hook", "stop"]]) {
      const usage = verbs.find((entry) => entry.name.join(" ") === name.join(" "))?.usage;
      for (const plans of [absent, sentinel]) {
        const result = await run([...name, "--help"], plans);

        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe(`${usage}\n`);

        expect(existsSync(absent)).toBe(false);
        expect(await readdir(sentinel)).toEqual(["plans.db"]);
        expect((await stat(join(sentinel, "plans.db"))).size).toBe(0);
      }
    }

    expect(verbs.find((entry) => entry.name.join(" ") === "delivery")?.usage).toBe(
      "renga delivery",
    );

    const control = await run(["eval"], sentinel);

    expect(control.code).toBe(2);
    expect((await stat(join(sentinel, "plans.db"))).size).toBeGreaterThan(0);
  });

  test("verb help leaves fuller help, mixed help and namespaces to their old answers", async () => {
    const home = await mkdtemp(join(tmpdir(), "renga-help-"));
    repositories.push(home);

    const run = (args: readonly string[]) =>
      runCommand([bin, ...args], { cwd: home, env: { ...process.env, HOME: home } });

    const audited = await audit(["--help"], { env: process.env, now: new Date(), cwd: home });
    for (const [args, code, stdout] of [
      [["audit", "--help"], 0, audited.stdout],
      [["check", "--help"], 0, "renga check [<root>]\n"],
      [["test", "--help"], 0, `${testUsage}\n`],
      [["pr", "green", "--help"], 0, `${greenUsage}\n`],
      [["pr", "green", "--help", "-h"], 0, `Usage: ${greenUsage}\n`],
      [["plans", "frontier", "--help", "--next"], 2, ""],
      [["plans", "--help"], 2, ""],
    ] as const) {
      const result = await run(args);
      expect([args.join(" "), result.code, result.stdout]).toEqual([args.join(" "), code, stdout]);
    }

    const watched = await run(["pr", "watch", "--help"]);

    expect(watched.code).toBe(0);
    expect(watched.stdout).toContain("NDJSON while polling");

    const namespace = await run(["plans", "--help"]);

    expect(namespace.stderr).toStartWith("usage: renga [--root <skills dir>] <verb>");
  });

  test("unknown verbs and invalid flags exit two with usage on stderr", async () => {
    const repo = await fixture();
    for (const args of [
      ["unknown"],
      ["test", "--jobs", "0"],
      ["test", "--all", "--list"],
      ["test", "--parity", "x.sh"],
    ]) {
      const result = await cli(repo, args);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain("renga");
      expect(result.stdout).toBe("");
    }
  });

  test("list follows a temporary repo's markdown diff", async () => {
    const repo = await fixture();
    await fixtureGit(repo, ["config", "branch.main.renga-base", "main"]);
    await writeFixture(repo, "skills/plans/SKILL.md");
    await writeFixture(repo, "apps/docs/content/docs/index.mdx");
    const result = await cli(repo, ["test", "--list"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("check\nformat\ndocs\n");
  });

  test("contributing documents explicit markdown watch selection", async () => {
    const contributing = await readFile(join(checkout, "CONTRIBUTING.md"), "utf8");

    expect(contributing).toContain(
      "Markdown changes select `check` and suites with explicit markdown watch patterns, including `bun` for README, this guide, installer inputs, the playbooks, the arms references and the rule groups reference, and `docs` for its pages and inputs.",
    );

    expect(contributing).not.toContain("Markdown changes select only");
  });

  test("all refuses an unlisted file before running any suite", async () => {
    const repo = await fixture();
    await writeFixture(repo, "test-unlisted.sh");
    const result = await cli(repo, ["test", "--all"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("unlisted test file: test-unlisted.sh");
    expect(result.stderr).toContain("missing test file: packages/cli/src/**/*.test.ts");
  });

  test("an empty diff prints ok zero suites after checking the manifest", async () => {
    const repo = await fixture();
    for (const suite of suites)
      for (const pattern of suite.files)
        await writeFixture(repo, pattern.replaceAll("**/", "").replaceAll("*", "sample"));

    await commitFixture(repo);
    await fixtureGit(repo, ["config", "branch.main.renga-base", "main"]);
    const result = await cli(repo, ["test"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("ok 0 suites\n");
    expect(result.stderr).toBe("");
  });

  test("a clean copy runs help through both directory and file symlinks", async () => {
    const repo = await fixture();
    for (const path of [
      "packages/cli/src",
      "skills/playbook/bin",
      "package.json",
      "bunfig.toml",
      "tsconfig.json",
    ])
      await cp(join(checkout, path), join(repo, path), { recursive: true });

    await mkdir(join(repo, "links"));
    await symlink(join(repo, "skills/playbook"), join(repo, "links/playbook"));
    await symlink("playbook/bin/renga", join(repo, "links/skills"));

    for (const entry of ["links/playbook/bin/renga", "links/skills"]) {
      const result = await runCommand([join(repo, entry), "--help"], { cwd: repo });

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("renga test");
      expect(result.stderr).toBe("");
    }
  });

  test("argument parsing keeps suite names and worker counts typed", () => {
    expect(parseTestOptions(["test-frontier", "test-close", "--jobs", "3"])).toEqual({
      mode: {
        kind: "named",
        names: ["test-frontier", "test-close"],
      },
      jobs: 3,
    });

    for (const arg of ["--parity", "--stub"])
      expect(() => parseTestOptions([arg, "x.sh"])).toThrow(`unknown test option: ${arg}`);

    for (const args of [["--jobs"], ["--jobs", "1.5"], ["--all", "name"]])
      expect(() => parseTestOptions(args)).toThrow();
  });
});

test("the former launcher forwards hooks and refuses every other verb", async () => {
  const former = join(checkout, "skills/playbook/bin/skills");
  const refused = await runCommand([former, "plans", "frontier"], { cwd: checkout });

  expect(refused.code).toBe(127);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toBe(`skills is now renga: run ${bin} with the same arguments.\n`);

  const hook = await runCommand([former, "hook", "nosuch"], { cwd: checkout });

  expect(hook.code).toBe(2);
  expect(hook.stderr).toContain("usage: renga");
});

test("the launcher reads a former SKILLS_ variable while its RENGA_ twin is unset", async () => {
  const home = await mkdtemp(join(tmpdir(), "renga-former-env-"));
  repositories.push(home);

  await writeFile(join(home, "prs.conf"), "DELIVERY=prs\n");
  await writeFile(join(home, "empty.conf"), "");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    SKILLS_CONF: join(home, "prs.conf"),
  };

  delete env.RENGA_CONF;

  const former = await runCommand([bin, "delivery"], { cwd: checkout, env });
  const both = await runCommand([bin, "delivery"], {
    cwd: checkout,
    env: { ...env, RENGA_CONF: join(home, "empty.conf") },
  });

  expect(former.stdout.split("\n")[0]).toBe("prs");
  expect(both.stdout.split("\n")[0]).toBe("hands-off");
});
