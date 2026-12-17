import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  canonical,
  expandEntry,
  readRuleGroups,
  type Cell,
  type Placeholder,
} from "../deny-set.ts";
import { checkoutVersion, dashboardRelease } from "../test/dashboard-release.ts";
import { withDirectoryLockSync } from "../lock.ts";
import {
  commitFixture,
  createRepo,
  fixtureGit,
  fixtureGitEnv,
  writeFixture,
} from "../test/fixtures.ts";
import { installerEnvironment, removeTemporary, runCommand } from "../test/process.ts";
import { copyRepo } from "../test/repo-fixtures.ts";
import { repoTemplate, type RepoLayout } from "../test/repo-template.ts";
import { rulesHeader } from "./codex-rules.ts";
import { claudeBlock, commandFor, formerCommandFor, hookTable } from "./hook-table.ts";
import { writeConf } from "./install.ts";

const repo = resolve(import.meta.dir, "../../../..");
const cli = join(repo, "packages/cli/src/cli.ts");
const { version } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as {
  version: string;
};

const directories: string[] = [];
function installHome() {
  const home = mkdtempSync(join(tmpdir(), "renga-install-"));
  directories.push(home);

  const agents = join(home, ".agents/skills");
  const claude = join(home, ".claude");
  const codex = join(home, ".codex");
  const conf = join(home, ".agents/renga.conf");

  const tools = join(home, "tools");
  mkdirSync(claude);
  mkdirSync(codex);
  mkdirSync(tools);
  symlinkSync(process.execPath, join(tools, "bun"));

  const env = installerEnvironment({
    PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    AGENTS_DIR: agents,
    CLAUDE_HOME: claude,
    CODEX_HOME: codex,
    RENGA_CONF: conf,
    SEED_DIRS: `${claude}/skills ${codex}/skills`,
  });

  return { home, agents, claude, codex, conf, env };
}

async function install(
  value: ReturnType<typeof installHome>,
  args: string[] = [],
  root = join(repo, "skills"),
) {
  return runCommand([process.execPath, "--no-env-file", cli, "--root", root, "install", ...args], {
    cwd: dirname(root),
    env: value.env,
  });
}

function tableEntries(
  value: ReturnType<typeof installHome> & { root: string },
  mode?: "hands-off" | "prs",
  cells: readonly Cell[] = ["deny", "deny-until-guard"],
): string[] {
  const values: Record<Placeholder, string> = {
    claude: value.claude,
    agents: value.agents,
    conf: value.conf,
    codex: value.codex,
    checkout: dirname(value.root),
  };

  return readRuleGroups(value.root)
    .filter(
      (group) =>
        mode === undefined || (group.kind !== "retired" && cells.includes(group.cells[mode])),
    )
    .flatMap((group) => group.entries.flatMap((entry) => expandEntry(entry, values, value.home)));
}

function withoutOwned(text: string, entries: readonly string[]): string {
  const owned = new Set(entries.map(canonical));
  return text
    .replace(/,\n  "hooks": \{[\s\S]*\n  \}\n\}/, "\n}")
    .split("\n")
    .filter((line) => {
      const entry = line.trim().replace(/,$/, "");
      if (!entry.startsWith('"')) return true;

      try {
        return !owned.has(canonical(JSON.parse(entry)));
      } catch {
        return true;
      }
    })
    .join("\n")
    .replace(/,\n(\s*\])/g, "\n$1");
}

async function buildCheckout(root: string): Promise<RepoLayout> {
  await fixtureGit(root, ["init", "-q", "-b", "main"]);
  await writeFixture(root, ".gitignore", "node_modules/\nignored/\n");
  await commitFixture(root);

  await writeFixture(root, "install.sh", "#!/bin/sh\n");
  await writeFixture(root, "skills/playbook/bin/renga", "#!/bin/sh\n");
  await writeFixture(root, "skills/playbook/SKILL.md", "---\nname: playbook\n---\n");
  await writeFixture(
    root,
    "skills/playbook/references/rule-groups.md",
    readFileSync(join(repo, "skills/playbook/references/rule-groups.md"), "utf8"),
  );

  for (const [name, requires] of [
    ["fixture-ext", "requires: prs\n"],
    ["fixture-plain", ""],
    ["fixture-array", "requires: [prs, other]\n"],
  ])
    await writeFixture(
      root,
      `skills/${name}/SKILL.md`,
      `---\nname: ${name}\noptional: true\n${requires}---\n`,
    );

  await writeFixture(root, "agents/opus-review.md", "older opus review\n");
  await writeFixture(root, "agents/codex-sol.md", "retired codex sol\n");

  for (const name of [
    "session-brief.sh",
    "commit-guard.sh",
    "reply-guard.sh",
    "no-comments.sh",
    "no-em-dash.sh",
    "comment_scan.py",
    "reply_guard.py",
  ])
    await writeFixture(root, `hooks/${name}`, `owned ${name}\n`);

  await commitFixture(root);
  await writeFixture(root, "agents/opus-review.md", "current opus review\n");
  rmSync(join(root, "agents/codex-sol.md"));
  rmSync(join(root, "hooks"), { recursive: true });
  await commitFixture(root);

  return { repo: root, origin: join(root, "origin.git") };
}

async function fixture() {
  const built = await repoTemplate(fixtureGitEnv(), ["install"], buildCheckout);
  const root = mkdtempSync(join(tmpdir(), "renga-test-"));
  directories.push(root);

  await copyRepo(built, { repo: root, origin: join(root, "origin.git") });

  return { ...installHome(), root: join(root, "skills") };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(removeTemporary));
});

test.each(["codex", "claude", "opencode", "claude,codex"])(
  "--agents %s limits hooks, links, migrations and subsequent installs",
  async (selection) => {
    const value = installHome();
    const opencode = join(value.home, "My OpenCode");
    value.env.OPENCODE_CONFIG_DIR = opencode;
    const dirs = { claude: value.claude, codex: value.codex, opencode };
    const files = { claude: "settings.json", codex: "hooks.json", opencode: "plugins/renga.ts" };

    const cursor = join(value.home, ".cursor/skills");
    mkdirSync(cursor, { recursive: true });
    mkdirSync(opencode);
    writeFileSync(join(opencode, ".skills-install.json"), '{"files":{}}');

    const selected = selection.split(",");
    const first = await install(value, ["--agents", selection]);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout.includes("next   Start a new Claude Code session")).toBe(
      selected.includes("claude"),
    );

    expect(first.stdout.includes("next   Restart OpenCode")).toBe(selected.includes("opencode"));

    const conf = readFileSync(value.conf, "utf8");
    expect(conf).toContain(
      `INSTALL_AGENTS=${selection === "claude,codex" ? "codex,claude" : selection}\n`,
    );

    const again = await install(value);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).not.toContain("config ");
    expect(again.stdout).not.toContain("next   ");

    expect(readFileSync(value.conf, "utf8")).toBe(conf);
    expect(readdirSync(cursor)).toEqual([]);

    for (const agent of ["codex", "claude", "opencode"] as const) {
      expect(existsSync(join(dirs[agent], "skills/playbook"))).toBe(
        agent !== "opencode" && selected.includes(agent),
      );

      expect(existsSync(join(dirs[agent], files[agent]))).toBe(selected.includes(agent));
    }

    expect(existsSync(join(opencode, ".skills-install.json"))).toBe(!selected.includes("opencode"));
    expect(existsSync(join(value.claude, "agents"))).toBe(selected.includes("claude"));
  },
);

test("explicit choices override quick setup defaults", async () => {
  const value = installHome();
  const result = await install(value, [
    "--agents",
    "codex",
    "--auto-update",
    "notify",
    "--arms",
    "claude",
  ]);

  expect(result.code, result.stderr).toBe(0);

  const saved = readFileSync(value.conf, "utf8");
  expect(saved).toContain("AUTO_UPDATE=notify\n");
  expect(saved).toContain("ARMS_ROSTER=claude\n");
  expect(saved).toContain("INSTALL_AGENTS=codex\n");
});

test("selection keeps custom and previously linked tools without adding excluded hosts", async () => {
  const value = installHome();
  const cursor = join(value.home, ".cursor/skills");
  const custom = join(value.home, "tools/skills");
  const extra = join(value.home, "extra");
  mkdirSync(cursor, { recursive: true });

  expect((await install(value)).code).toBe(0);
  const cursorLink = join(cursor, "playbook");
  expect(existsSync(cursorLink)).toBe(true);

  rmSync(join(cursor, "plans"));
  const skipped = join(value.claude, "skills/plans");
  rmSync(skipped);

  value.env.SEED_DIRS = `${custom} ${join(value.claude, "skills")}`;
  mkdirSync(extra);
  value.env.EXTRA_DIRS = extra;
  const selected = await install(value, ["--agents", "codex"]);
  expect(selected.code, selected.stderr).toBe(0);

  for (const dir of [custom, extra, value.codex + "/skills"])
    expect(existsSync(join(dir, "playbook"))).toBe(true);

  delete value.env.EXTRA_DIRS;
  expect((await install(value)).code).toBe(0);
  expect(existsSync(join(cursor, "plans"))).toBe(true);
  expect(existsSync(skipped)).toBe(false);
  expect(existsSync(join(value.claude, "skills/playbook"))).toBe(true);
});

test("selecting agents migrates a linked former config without rewriting its legacy keys", async () => {
  const value = installHome();
  delete value.env.RENGA_CONF;
  const original = join(value.home, "settings");
  const settings = "DELIVERY=prs\nAGENT_RULES=deny\nAGENT_RULES_SKILLS_CLI=off\n";
  writeFileSync(original, settings);

  mkdirSync(dirname(value.conf));
  symlinkSync(original, join(dirname(value.conf), "skills.conf"));
  const result = await install(value, ["--agents", "claude"]);
  expect(result.code, result.stderr).toBe(0);

  expect(readlinkSync(value.conf)).toBe(original);
  const saved = readFileSync(original, "utf8");
  expect(saved).toContain("AGENT_RULES_SKILLS_CLI=off");
  expect(saved).toContain("INSTALL_AGENTS=claude");
});

test("a saved selection fences config changes and leaves personal hooks alone", async () => {
  const value = installHome();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "INSTALL_AGENTS=codex\nAGENT_RULES=deny\nAUTO_UPDATE=notify\n");
  const settings = join(value.claude, "settings.json");
  writeFileSync(settings, '{"hooks":{"Stop":[]}}');

  const result = await install(value, ["--with", "prs"]);
  expect(result.code, result.stderr).toBe(0);

  expect(readFileSync(settings, "utf8")).toBe('{"hooks":{"Stop":[]}}');
  expect(readFileSync(value.conf, "utf8")).toContain("AUTO_UPDATE=notify\n");
  expect(existsSync(join(value.codex, "rules/renga.rules"))).toBe(true);
  expect(readdirSync(value.claude)).toEqual(["settings.json"]);
});

test.each(["", "codex,", "claude,claude", "all"])(
  "invalid agent choice %j never falls back to all tools",
  async (invalid) => {
    const value = installHome();
    expect((await install(value, ["--agents", invalid])).code).not.toBe(0);
    expect(existsSync(value.agents)).toBe(false);

    mkdirSync(dirname(value.conf));
    writeFileSync(value.conf, `INSTALL_AGENTS=${invalid}\n`);
    expect((await install(value)).code).not.toBe(0);
    expect(existsSync(value.agents)).toBe(false);
  },
);

function launcherTools(home: string) {
  const path = join(home, "launcher-tools");
  mkdirSync(path);

  for (const tool of ["dirname", "readlink", "git"])
    symlinkSync(Bun.which(tool)!, join(path, tool));

  return path;
}

test("the installed CLI finds the private runtime with a minimal hook PATH", async () => {
  const value = installHome();
  const runtime = join(value.home, ".local/share/renga/bin");
  mkdirSync(runtime, { recursive: true });
  const marker = join(value.home, "private-bun");
  writeFileSync(
    join(runtime, "bun"),
    `#!/bin/sh\n: > "${marker}"\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 },
  );

  value.env.PATH = launcherTools(value.home);

  const result = await runCommand(
    [join(repo, "skills/playbook/bin/renga"), "install", "--agents", "codex"],
    { cwd: value.home, env: value.env },
  );

  expect(result.code, result.stderr).toBe(0);
  expect(existsSync(join(value.codex, "hooks.json"))).toBe(true);

  rmSync(marker);
  const installed = await runCommand([join(value.home, ".local/bin/renga"), "delivery"], {
    cwd: value.home,
    env: value.env,
  });

  expect(installed).toMatchObject({ code: 0, stdout: "hands-off\n" });
  expect(existsSync(marker)).toBe(true);

  rmSync(marker);
  const system = await runCommand([join(value.home, ".local/bin/renga"), "delivery"], {
    cwd: value.home,
    env: { ...value.env, PATH: `${dirname(process.execPath)}:${value.env.PATH}` },
  });

  expect(system.code).toBe(0);
  expect(existsSync(marker)).toBe(false);
});

test.each(["install.sh", "skills/playbook/bin/renga"])(
  "%s skips a stale private Bun link and uses the compatible home runtime",
  async (entry) => {
    const value = installHome();
    value.env.PATH = launcherTools(value.home);
    const privateBin = join(value.home, ".local/share/renga/bin");
    const homeBin = join(value.home, ".bun/bin");

    mkdirSync(privateBin, { recursive: true });
    mkdirSync(homeBin, { recursive: true });
    const stale = join(value.home, "old-bun");
    writeFileSync(stale, "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    symlinkSync(stale, join(privateBin, "bun"));

    symlinkSync(process.execPath, join(homeBin, "bun"));
    const args = entry === "install.sh" ? [] : ["delivery"];
    const result = await runCommand([join(repo, entry), ...args], {
      cwd: value.home,
      env: value.env,
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("hands-off\n");
    expect(readlinkSync(join(privateBin, "bun"))).toBe(stale);
  },
);

test("CLAUDE_CONFIG_DIR supplies agents and the default skills seed", async () => {
  const value = await fixture();
  const claude = join(value.home, "alt");
  mkdirSync(claude);
  rmSync(value.claude, { recursive: true });

  value.env.CLAUDE_CONFIG_DIR = claude;
  delete value.env.CLAUDE_HOME;
  delete value.env.SEED_DIRS;

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readFileSync(join(claude, "agents/opus-review.md"), "utf8")).toBe("current opus review\n");
  expect(readlinkSync(join(claude, "skills/playbook"))).toBe(join(value.agents, "playbook"));
  expect(existsSync(value.claude)).toBe(false);
  expect(result.stdout).not.toContain("warn   ");
});

test("a separate CLAUDE_HOME warns once on every install", async () => {
  const value = await fixture();
  const claude = join(value.home, "other");
  mkdirSync(claude);
  value.env.CLAUDE_HOME = claude;

  for (let run = 0; run < 2; run++) {
    const result = await install(value, [], value.root);

    expect(result.code).toBe(0);
    expect(readFileSync(join(claude, "agents/opus-review.md"), "utf8")).toBe(
      "current opus review\n",
    );

    expect(result.stdout.split("\n").filter((line) => line.startsWith("warn   "))).toEqual([
      `warn   ${claude} (CLAUDE_HOME is not where Claude Code reads its config, which is ${value.claude})`,
    ]);

    expect(result.stdout).toContain(`mode   hands-off\nwarn   ${claude}`);
    expect(result.stdout).toContain(`Add it to permissions in ${value.claude}/settings.json`);
  }
});

test("managed rules go where Claude Code reads settings, not a separate CLAUDE_HOME", async () => {
  const value = await fixture();
  const claude = join(value.home, "other");
  mkdirSync(claude);
  value.env.CLAUDE_HOME = claude;

  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "AGENT_RULES=deny\n");

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readFileSync(join(value.claude, "settings.json"), "utf8")).toContain(
    '"Bash(gh pr merge:*)"',
  );

  expect(existsSync(join(claude, "settings.json"))).toBe(false);
});

test.each(["equal", "symlink", "trailing slash", "default"])(
  "a %s CLAUDE_HOME matching Claude Code stays quiet",
  async (variant) => {
    const value = await fixture();
    if (variant !== "default") value.env.CLAUDE_CONFIG_DIR = value.claude;
    if (variant === "symlink") {
      const link = join(value.home, "claude-link");
      symlinkSync(value.claude, link);
      value.env.CLAUDE_HOME = link;
    }

    if (variant === "trailing slash") value.env.CLAUDE_HOME = `${value.claude}/`;

    const result = await install(value, [], value.root);

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("warn   ");
  },
);

test("project hook registrations follow CLAUDE_CONFIG_DIR state", async () => {
  const value = await fixture();
  const claude = join(value.home, "alt");
  const copies = join(claude, "hooks");
  const project = join(value.home, "project");

  mkdirSync(copies, { recursive: true });
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(copies, "comment_scan.py"), "owned comment_scan.py\n");
  writeFileSync(
    join(project, ".claude/settings.json"),
    JSON.stringify({ hooks: { Stop: [{ command: join(copies, "comment_scan.py") }] } }),
  );

  writeFileSync(join(claude, ".claude.json"), JSON.stringify({ projects: { [project]: {} } }));
  writeFileSync(join(value.home, ".claude.json"), JSON.stringify({ projects: {} }));

  value.env.CLAUDE_CONFIG_DIR = claude;
  delete value.env.CLAUDE_HOME;

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readFileSync(join(copies, "comment_scan.py"), "utf8")).toBe("owned comment_scan.py\n");
});

test.each([
  ["a separate CLAUDE_HOME", "other", "", ".claude.json"],
  ["CLAUDE_CONFIG_DIR at ~/.claude", ".claude", ".claude", ".claude/.claude.json"],
])("project state Claude Code reads keeps copies under %s", async (_label, home, config, state) => {
  const value = await fixture();
  const claude = join(value.home, home);
  const copies = join(claude, "hooks");
  const project = join(value.home, "project");

  mkdirSync(copies, { recursive: true });
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(copies, "comment_scan.py"), "owned comment_scan.py\n");
  writeFileSync(
    join(project, ".claude/settings.json"),
    JSON.stringify({ hooks: { Stop: [{ command: join(copies, "comment_scan.py") }] } }),
  );

  writeFileSync(join(value.home, state), JSON.stringify({ projects: { [project]: {} } }));

  value.env.CLAUDE_HOME = claude;
  if (config) value.env.CLAUDE_CONFIG_DIR = join(value.home, config);

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readFileSync(join(copies, "comment_scan.py"), "utf8")).toBe("owned comment_scan.py\n");
});

test("a CLAUDE_CONFIG_DIR with a space gets the default skills seed", async () => {
  const value = await fixture();
  const claude = join(value.home, "Claude Config");
  mkdirSync(claude);

  value.env.CLAUDE_CONFIG_DIR = claude;
  delete value.env.CLAUDE_HOME;
  delete value.env.SEED_DIRS;

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readlinkSync(join(claude, "skills/playbook"))).toBe(join(value.agents, "playbook"));
  expect(existsSync(join(value.home, "Claude"))).toBe(false);
});

test("an unreadable CLAUDE_CONFIG_DIR state keeps every copy", async () => {
  const value = await fixture();
  const claude = join(value.home, "alt");
  const copies = join(claude, "hooks");

  mkdirSync(copies, { recursive: true });
  writeFileSync(join(copies, "comment_scan.py"), "owned comment_scan.py\n");
  writeFileSync(join(claude, ".claude.json"), "{invalid");

  value.env.CLAUDE_CONFIG_DIR = claude;
  delete value.env.CLAUDE_HOME;

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readFileSync(join(copies, "comment_scan.py"), "utf8")).toBe("owned comment_scan.py\n");
});

test("CLAUDE_CONFIG_DIR state ignores unreadable home state", async () => {
  const value = await fixture();
  const claude = join(value.home, "alt");
  const copies = join(claude, "hooks");

  mkdirSync(copies, { recursive: true });
  writeFileSync(join(copies, "comment_scan.py"), "owned comment_scan.py\n");
  writeFileSync(join(claude, ".claude.json"), JSON.stringify({ projects: {} }));
  writeFileSync(join(value.home, ".claude.json"), "{invalid");

  value.env.CLAUDE_CONFIG_DIR = claude;
  delete value.env.CLAUDE_HOME;

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(existsSync(join(copies, "comment_scan.py"))).toBe(false);
  expect(result.stdout).toContain("prune  comment_scan.py");
});

test("printed deny lists stay byte stable in both modes", async () => {
  const value = installHome();
  const installer = [
    '  "Bash(curl -fsSL https://renga.ryuu.gg/install *)",',
    '  "Bash(./install.sh *)",',
    '  "Bash(sh install.sh *)",',
    '  "Bash(sh ./install.sh *)",',
    '  "Bash(bash install.sh *)",',
    '  "Bash(bash ./install.sh *)",',
    `  "Bash(${repo}/install.sh *)",`,
    '  "Bash(./skills/playbook/bin/renga install *)",',
    '  "Bash(skills/playbook/bin/renga install *)",',
    `  "Bash(${repo}/skills/playbook/bin/renga install *)",`,
    `  "Bash(${value.agents}/playbook/bin/renga install *)",`,
    '  "Bash(~/.agents/skills/playbook/bin/renga install *)",',
    `  "Bash(${value.claude}/skills/playbook/bin/renga install *)",`,
    '  "Bash(~/.claude/skills/playbook/bin/renga install *)",',
    '  "Bash(renga install *)",',
    '  "Bash(./skills/playbook/bin/renga --root * install)",',
    '  "Bash(./skills/playbook/bin/renga --root * install *)",',
    '  "Bash(skills/playbook/bin/renga --root * install)",',
    '  "Bash(skills/playbook/bin/renga --root * install *)",',
    `  "Bash(${repo}/skills/playbook/bin/renga --root * install)",`,
    `  "Bash(${repo}/skills/playbook/bin/renga --root * install *)",`,
    `  "Bash(${value.agents}/playbook/bin/renga --root * install)",`,
    '  "Bash(~/.agents/skills/playbook/bin/renga --root * install)",',
    `  "Bash(${value.claude}/skills/playbook/bin/renga --root * install)",`,
    '  "Bash(~/.claude/skills/playbook/bin/renga --root * install)",',
    `  "Bash(${value.agents}/playbook/bin/renga --root * install *)",`,
    '  "Bash(~/.agents/skills/playbook/bin/renga --root * install *)",',
    `  "Bash(${value.claude}/skills/playbook/bin/renga --root * install *)",`,
    '  "Bash(~/.claude/skills/playbook/bin/renga --root * install *)",',
    '  "Bash(renga --root * install)",',
    '  "Bash(renga --root * install *)",',
  ];

  installer.push(
    ...installer
      .filter((line) => / install( \*)?\)/.test(line))
      .map((line) => line.replace(/ install( \*)?\)/, " update$1)")),
  );

  const handsOff = [
    '"deny": [',
    '  "Bash(gh pr merge:*)",',
    '  "Bash(gh stack merge:*)",',
    '  "Bash(git push --force *)",',
    '  "Bash(git push * --force)",',
    '  "Bash(git push * --force *)",',
    '  "Bash(git push --force-with-lease *)",',
    '  "Bash(git push * --force-with-lease)",',
    '  "Bash(git push * --force-with-lease *)",',
    '  "Bash(git push --force-with-lease=*)",',
    '  "Bash(git push * --force-with-lease=*)",',
    '  "Bash(git push -f *)",',
    '  "Bash(git push * -f)",',
    '  "Bash(git push * -f *)",',
    '  "Bash(git push -fu *)",',
    '  "Bash(git push * -fu)",',
    '  "Bash(git push * -fu *)",',
    '  "Bash(git push -uf *)",',
    '  "Bash(git push * -uf)",',
    '  "Bash(git push * -uf *)",',
    '  "Bash(git push --mirror *)",',
    '  "Bash(git push * --mirror)",',
    '  "Bash(git push * --mirror *)",',
    '  "Bash(git push * +*)",',
    '  "Bash(gh pr review:*)",',
    '  "Bash(gh issue comment:*)",',
    '  "Bash(gh pr comment:*)",',
    '  "Edit(~/.agents/renga.conf)",',
    ...installer,
    '  "Bash(git config renga.*)",',
    '  "Bash(git config * renga.*)",',
    '  "Bash(git config skills.*)",',
    '  "Bash(git config * skills.*)",',
    '  "Bash(git commit:*)",',
    '  "Bash(git push:*)",',
    '  "Bash(gh pr create:*)",',
    '  "Bash(gh pr edit:*)",',
    '  "Bash(gh pr ready:*)",',
    '  "Bash(gh pr close:*)",',
    '  "Bash(gh stack submit:*)",',
    '  "Bash(gh stack sync:*)",',
    '  "Bash(gh stack push:*)"',
    "]",
  ].join("\n");

  const prs = [
    '"deny": [',
    '  "Bash(gh pr merge:*)",',
    '  "Bash(gh stack merge:*)",',
    '  "Bash(git push --force *)",',
    '  "Bash(git push * --force)",',
    '  "Bash(git push * --force *)",',
    '  "Bash(git push --force-with-lease *)",',
    '  "Bash(git push * --force-with-lease)",',
    '  "Bash(git push * --force-with-lease *)",',
    '  "Bash(git push --force-with-lease=*)",',
    '  "Bash(git push * --force-with-lease=*)",',
    '  "Bash(git push -f *)",',
    '  "Bash(git push * -f)",',
    '  "Bash(git push * -f *)",',
    '  "Bash(git push -fu *)",',
    '  "Bash(git push * -fu)",',
    '  "Bash(git push * -fu *)",',
    '  "Bash(git push -uf *)",',
    '  "Bash(git push * -uf)",',
    '  "Bash(git push * -uf *)",',
    '  "Bash(git push --mirror *)",',
    '  "Bash(git push * --mirror)",',
    '  "Bash(git push * --mirror *)",',
    '  "Bash(git push * +*)",',
    '  "Bash(gh pr review:*)",',
    '  "Bash(gh issue comment:*)",',
    '  "Bash(gh pr comment:*)",',
    '  "Edit(~/.agents/renga.conf)",',
    ...installer,
    '  "Bash(git config renga.*)",',
    '  "Bash(git config * renga.*)",',
    '  "Bash(git config skills.*)",',
    '  "Bash(git config * skills.*)"',
    "]",
  ].join("\n");

  const defaultResult = await install(value);

  expect(defaultResult.code).toBe(0);
  expect(defaultResult.stderr).toBe("");
  expect(defaultResult.stdout.match(/"deny": \[\n[\s\S]*?\n\]/)?.[0]).toBe(handsOff);

  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\n");
  const prsResult = await install(value);

  expect(prsResult.code).toBe(0);
  expect(prsResult.stderr).toBe("");
  expect(prsResult.stdout.match(/"deny": \[\n[\s\S]*?\n\]/)?.[0]).toBe(
    prs.replace('  "Bash(gh pr comment:*)",\n', ""),
  );

  expect(defaultResult.stdout).toContain('"ask": [\n  "Edit(~/.claude/settings.json)"\n]');
  expect(prsResult.stdout).toContain('"ask": [\n  "Edit(~/.claude/settings.json)"\n]');
});

function editTable(value: { root: string }, from: string, to: string): void {
  const path = join(value.root, "playbook/references/rule-groups.md");
  const content = readFileSync(path, "utf8");
  if (!content.includes(from)) throw new Error(`fixture table lacks ${from}`);

  writeFileSync(path, content.replace(from, to));
}

test("a live allow cell prints an allow block and exits successfully", async () => {
  const value = await fixture();
  editTable(
    value,
    "| deny | absent |\n",
    "| deny | absent |\n| `extra` | Extra | `Bash(true:*)` | absent | allow |\n",
  );

  const handsOff = await install(value, [], value.root);

  expect(handsOff.stderr).toBe("");
  expect(handsOff.code).toBe(0);

  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\n");
  const prs = await install(value, [], value.root);

  expect(prs.code).toBe(0);
  expect(prs.stderr).toBe("");
  const allow = prs.stdout.match(/"allow": \[\n[\s\S]*?\n\]/)?.[0];

  expect(allow).toBeDefined();
  expect(JSON.parse(`{${allow}}`).allow).toContain("Bash(true:*)");
  expect(JSON.parse(`{${allow}}`).allow).toEqual(tableEntries(value, "prs", ["allow"]));
});

test("managed prs adopts pasted rules, keeps personal bytes and leaves publishing on every run", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");

  const path = join(value.claude, "settings.json");
  const merge = new Set(readRuleGroups(value.root).find((group) => group.id === "merge")!.entries);
  const pasted = tableEntries(value, "hands-off").filter((entry) => !merge.has(entry));
  const personal = {
    model: "personal-model",
    enabled: true,
    numeric: "NUMBER",
    permissions: {
      deny: ["Bash(personal *)"],
      ask: ["Read(~/private/**)"],
      allow: ["Bash(personal-allowed *)"],
      personalKey: "kept",
    },
    trailing: { personal: true },
  };

  const format = (data: unknown) =>
    `${JSON.stringify(data, null, 2).replace('"NUMBER"', "1.2300")}\n`;

  const text = format({
    ...personal,
    permissions: {
      ...personal.permissions,
      deny: [...personal.permissions.deny, ...pasted, "Write(~/.agents/skills.conf)"],
    },
  });

  writeFileSync(path, text);

  const first = await install(value, [], value.root);
  const written = readFileSync(path, "utf8");
  const beforeRerun = statSync(path);

  const left = `left   publishing remove 9 from deny (weakening, stdin is not a terminal and stdout is not a terminal; edit ${path} by hand to apply it)`;
  const allowLeft = `left   renga-cli add ${tableEntries(value, "prs", ["allow"]).length} to allow (weakening, stdin is not a terminal and stdout is not a terminal; edit ${path} by hand to apply it)`;
  const commentLeft = `left   pr-comment remove 1 from deny (weakening, stdin is not a terminal and stdout is not a terminal; edit ${path} by hand to apply it)`;

  expect(first.code).toBe(0);
  expect(first.stderr).toBe("");
  expect(first.stdout).toContain("rules  merge add 2 to deny\n");
  expect(first.stdout).toContain("rules  skills-conf-write remove 1 from deny\n");
  expect(first.stdout.split("\n").filter((line) => line.startsWith("left   "))).toEqual([
    commentLeft,
    left,
    allowLeft,
  ]);

  expect(first.stdout.indexOf("agent  opus-review")).toBeLessThan(
    first.stdout.indexOf("rules  merge"),
  );

  expect(first.stdout.indexOf("rules  merge")).toBeLessThan(first.stdout.indexOf("codex  add"));
  expect(written).not.toContain("Write(~/.agents/skills.conf)");
  expect(JSON.parse(written).permissions.deny).toEqual([
    ...personal.permissions.deny,
    ...pasted,
    ...merge,
  ]);

  expect(withoutOwned(written, tableEntries(value))).toBe(format(personal));

  for (const key of [
    '  "model": "personal-model",',
    '  "enabled": true,',
    '  "numeric": 1.2300,',
    '    "personalKey": "kept"',
    '  "trailing": {\n    "personal": true\n  }',
  ])
    expect(written).toContain(key);

  const second = await install(value, [], value.root);

  expect(second.code).toBe(0);
  expect(second.stderr).toBe("");
  expect(second.stdout).not.toContain("rules  ");
  expect(second.stdout.split("\n").filter((line) => line.startsWith("left   "))).toEqual([
    commentLeft,
    left,
    allowLeft,
  ]);

  expect(readFileSync(path, "utf8")).toBe(written);
  expect(statSync(path).ino).toBe(beforeRerun.ino);
  expect(statSync(path).mtimeMs).toBe(beforeRerun.mtimeMs);
});

test("publishing allow is skipped, noted on stdout and writes no allow entry", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\nAGENT_RULES_PUBLISHING=allow\n");

  const result = await install(value, [], value.root);
  const settings = JSON.parse(readFileSync(join(value.claude, "settings.json"), "utf8"));

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain(
    `note   ${value.conf}: AGENT_RULES_PUBLISHING=allow is not deny, ask or off, skipped\n`,
  );

  expect(settings.permissions.allow).toBeUndefined();
  expect(settings.permissions.deny).not.toContain("Bash(git push:*)");
});

test("switching managed prs to hands-off adds publishing back after the config rewrite", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\r\nAGENT_RULES=deny\r\n");
  expect((await install(value, [], value.root)).code).toBe(0);

  const result = await install(value, ["--without", "prs"], value.root);

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("rules  publishing add 9 to deny\n");
  expect(result.stdout.split("\n").filter((line) => line.startsWith("left   "))).toEqual([
    `left   renga-cli add ${tableEntries(value, "prs", ["allow"]).length} to allow (weakening, stdin is not a terminal and stdout is not a terminal; edit ${join(value.claude, "settings.json")} by hand to apply it)`,
  ]);

  expect(
    JSON.parse(
      readFileSync(join(value.claude, "settings.json"), "utf8"),
    ).permissions.deny.toSorted(),
  ).toEqual(tableEntries(value, "hands-off").toSorted());

  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=hands-off\nAGENT_RULES=deny\nWITH=\n");
});

test.each([
  ["{invalid", "invalid JSON"],
  ['{"personal":true,"permissions":null}\n', "permissions is not an object"],
])(
  "managed refused rules %s fall back while valid settings still get hooks",
  async (text, reason) => {
    const value = await fixture();
    mkdirSync(dirname(value.conf), { recursive: true });
    writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");

    const path = join(value.claude, "settings.json");
    writeFileSync(path, text);
    const before = statSync(path);

    const result = await install(value, [], value.root);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");

    expect(result.stdout).toContain("Rule set for prs mode, not written (");
    expect(result.stdout).toContain(reason);
    expect(result.stdout).toContain(`Add it to permissions in ${path} yourself:`);
    expect(result.stdout).toContain('"deny": [\n  "Bash(gh pr merge:*)"');
    expect(result.stdout).not.toContain("rules  ");

    if (reason === "invalid JSON") {
      expect(result.stdout).toContain(
        "Paste the Claude Code hooks block: https://renga.ryuu.gg/agents/claude-code",
      );

      expect(result.stdout).toContain(claudeBlock("~/.agents/skills"));
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(statSync(path).ino).toBe(before.ino);
      expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
    } else {
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        ...JSON.parse(text),
        ...JSON.parse(claudeBlock("~/.agents/skills")),
      });

      expect(result.stdout).not.toContain("Paste the Claude Code hooks block");
    }
  },
);

test("managed rules create missing settings", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(result.stdout).toContain("rules  merge add 2 to deny\n");
  expect(JSON.parse(readFileSync(join(value.claude, "settings.json"), "utf8"))).toEqual({
    ...JSON.parse(claudeBlock("~/.agents/skills")),
    permissions: {
      deny: tableEntries(value, "prs", ["deny"]),
      ask: ["Edit(~/.claude/settings.json)"],
    },
  });
});

test.each([false, true])(
  "wired prs guard leaves an existing pr-comment deny but adds none, existing: %s",
  async (existing) => {
    const value = await fixture();
    mkdirSync(dirname(value.conf), { recursive: true });
    writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");
    const path = join(value.claude, "settings.json");
    const hooks = {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: commandFor("hook pre-tool-use", value.agents) }],
        },
      ],
    };

    writeFileSync(
      path,
      JSON.stringify(
        { hooks, ...(existing ? { permissions: { deny: ["Bash(gh pr comment:*)"] } } : {}) },
        null,
        2,
      ) + "\n",
    );

    const result = await install(value, [], value.root);
    const settings = JSON.parse(readFileSync(path, "utf8"));

    expect(result.code).toBe(0);
    expect(settings.hooks).toEqual({
      ...JSON.parse(claudeBlock("~/.agents/skills")).hooks,
      ...hooks,
    });

    expect(settings.permissions.deny.includes("Bash(gh pr comment:*)")).toBe(existing);
    expect(result.stdout).not.toContain("rules  pr-comment");
    expect(result.stdout.split("\n").filter((line) => line.startsWith("left   "))).toEqual([
      ...(existing
        ? [
            `left   pr-comment remove 1 from deny (weakening, stdin is not a terminal and stdout is not a terminal; edit ${path} by hand to apply it)`,
          ]
        : []),
      `left   renga-cli add ${tableEntries(value, "prs", ["allow"]).length} to allow (weakening, stdin is not a terminal and stdout is not a terminal; edit ${path} by hand to apply it)`,
    ]);
  },
);

test("CI is named alongside both failed terminal conditions", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");
  const path = join(value.claude, "settings.json");
  writeFileSync(
    path,
    JSON.stringify({ permissions: { deny: tableEntries(value, "hands-off") } }, null, 2) + "\n",
  );

  value.env.CI = "true";

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(result.stdout).toContain(
    `left   publishing remove 9 from deny (weakening, stdin is not a terminal and stdout is not a terminal and CI is set; edit ${path} by hand to apply it)\n`,
  );
});

test("an expanded placeholder prints as an escaped JSON string", async () => {
  const value = await fixture();
  value.env.RENGA_CONF = join(value.home, 'q"x\\y.conf');
  const result = await install(value, [], value.root);

  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`  ${JSON.stringify('Edit(~/q"x\\y.conf)')},\n`);
});

test("array requires is never linked", async () => {
  const value = await fixture();
  const result = await install(value, ["--with", "prs"], value.root);

  expect(result.code).toBe(0);

  for (const directory of [value.agents, join(value.claude, "skills"), join(value.codex, "skills")])
    expect(existsSync(join(directory, "fixture-array"))).toBe(false);

  expect(result.stdout).toContain("off    fixture-array");
});

test("fresh HOME needs only bun, git and gh runtime tools and writes the Claude agent page block", async () => {
  const value = installHome();
  const path = join(value.home, "bin");
  mkdirSync(path);

  symlinkSync(process.execPath, join(path, "bun"));
  symlinkSync(Bun.which("git")!, join(path, "git"));
  writeFileSync(join(path, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const tool of ["dirname", "readlink"]) symlinkSync(Bun.which(tool)!, join(path, tool));

  value.env.PATH = path;
  const result = await runCommand(["/bin/sh", join(repo, "install.sh")], {
    cwd: value.home,
    env: value.env,
  });

  expect(result.code).toBe(0);
  expect(result.stderr).toBe(
    `dash: no dashboard build for ${version}: v${version} has no release\n`,
  );

  expect(existsSync(join(value.claude, "hooks"))).toBe(false);
  expect(existsSync(value.conf)).toBe(false);

  const data = JSON.parse(readFileSync(join(value.codex, "hooks.json"), "utf8"));
  for (const { event, target } of hookTable)
    expect(data.hooks[event][0].hooks).toEqual([
      { type: "command", command: commandFor(target, value.agents) },
    ]);

  const page = readFileSync(join(repo, "apps/docs/content/docs/agents/claude-code.mdx"), "utf8");
  const block = page.match(/```json\n([\s\S]*?)\n```/)![1]!;
  expect(JSON.parse(readFileSync(join(value.claude, "settings.json"), "utf8")).hooks).toEqual(
    JSON.parse(block).hooks,
  );

  expect(result.stdout).not.toContain("Paste the Claude Code hooks block");

  const underUpdate = await runCommand(["/bin/sh", join(repo, "install.sh")], {
    cwd: value.home,
    env: { ...value.env, RENGA_UPDATE_FETCHES_DASHBOARD: "1" },
  });

  expect([underUpdate.code, underUpdate.stderr]).toEqual([0, ""]);
});

test("install.sh installs the release's dashboard once and reads no release on a rerun", async () => {
  const value = installHome();
  const release = await dashboardRelease(join(value.home, "release"), checkoutVersion);
  const path = join(value.home, "bin");
  mkdirSync(path);

  symlinkSync(process.execPath, join(path, "bun"));
  symlinkSync(Bun.which("git")!, join(path, "git"));
  for (const tool of ["dirname", "readlink"]) symlinkSync(Bun.which(tool)!, join(path, tool));

  value.env = { ...value.env, ...release.env, PATH: `${release.stubPath}:${path}` };
  const run = () =>
    runCommand(["/bin/sh", join(repo, "install.sh")], { cwd: value.home, env: value.env });

  expect(await run()).toMatchObject({ code: 0, stderr: "" });
  expect(
    readFileSync(join(value.home, ".agents/dashboard", checkoutVersion, "index.html"), "utf8"),
  ).toBe(release.index);

  expect(release.releaseReads()).toBe(1);

  expect(await run()).toMatchObject({ code: 0, stderr: "" });
  expect(release.releaseReads()).toBe(1);
});

test("first prs install writes documented Claude hooks before denying rules", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");
  const path = join(value.claude, "settings.json");
  writeFileSync(path, "{}\n");

  const result = await install(value, [], value.root);
  const settings = JSON.parse(readFileSync(path, "utf8"));
  const page = readFileSync(join(repo, "apps/docs/content/docs/agents/claude-code.mdx"), "utf8");
  const block = page.match(/```json\n([\s\S]*?)\n```/)![1]!;

  expect(result.code).toBe(0);
  expect(settings.hooks).toEqual(JSON.parse(block).hooks);
  expect(settings.permissions.deny).not.toContain("Bash(gh pr comment:*)");
  expect(result.stdout).not.toContain("Paste the Claude Code hooks block");
});

test("Claude replaces an owned session brief and preserves the personal hook bytes", async () => {
  const value = await fixture();
  const copies = join(value.claude, "hooks");
  mkdirSync(copies);
  writeFileSync(join(copies, "session-brief.sh"), "owned session-brief.sh\n");
  const personal = { type: "command", command: "~/personal/session.sh", timeout: 12.5 };
  const settings = {
    hooks: {
      SessionStart: [
        { hooks: [{ type: "command", command: "~/.claude/hooks/session-brief.sh" }, personal] },
      ],
    },
  };

  const text = JSON.stringify(settings, null, 2) + "\n";
  const personalBytes = JSON.stringify(personal, null, 2)
    .split("\n")
    .map((line, index) => `${index ? "          " : ""}${line}`)
    .join("\n");

  const path = join(value.claude, "settings.json");
  writeFileSync(path, text);

  const result = await install(value, [], value.root);
  const written = readFileSync(path, "utf8");

  expect(text).toContain(personalBytes);
  expect(result.code).toBe(0);
  expect(JSON.parse(written).hooks.SessionStart[0].hooks).toEqual([
    { type: "command", command: "~/.agents/skills/playbook/bin/renga hook session-start" },
    personal,
  ]);

  expect(written).toContain(personalBytes);
  expect(result.stdout).toContain("claude replace SessionStart");
  expect(result.stdout).not.toContain("stale  ");
});

test("Claude hook reruns leave settings bytes and metadata unchanged without hook lines", async () => {
  const value = await fixture();
  expect((await install(value, [], value.root)).code).toBe(0);
  const path = join(value.claude, "settings.json");
  const text = readFileSync(path, "utf8");
  const before = statSync(path);

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(text);
  expect(statSync(path).ino).toBe(before.ino);
  expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
  expect(result.stdout).not.toContain("claude ");
});

test("Claude skips a personal retired copy instead of duplicating its target", async () => {
  const value = await fixture();
  const copies = join(value.claude, "hooks");
  mkdirSync(copies);
  writeFileSync(join(copies, "session-brief.sh"), "personal session brief\n");

  const rows = [{ hooks: [{ type: "command", command: "~/.claude/hooks/session-brief.sh" }] }];
  const path = join(value.claude, "settings.json");
  writeFileSync(path, JSON.stringify({ hooks: { SessionStart: rows } }));

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8")).hooks.SessionStart).toEqual(rows);
  expect(result.stdout).toContain("skip   hook session-start Claude entry");
  expect(result.stdout).not.toContain("claude add SessionStart");
});

test("Claude recognises absolute CLI commands without adding duplicates", async () => {
  const value = await fixture();
  const settings = JSON.parse(claudeBlock(value.agents));
  const path = join(value.claude, "settings.json");
  const text = JSON.stringify(settings, null, 2) + "\n";
  writeFileSync(path, text);

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(text);
  expect(result.stdout).not.toContain("claude ");
});

test.each([null, 9, { SessionStart: false }])(
  "Claude hook shape refusal %j prints a paste block but writes rules",
  async (hooks) => {
    const value = await fixture();
    mkdirSync(dirname(value.conf), { recursive: true });
    writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");
    const path = join(value.claude, "settings.json");
    writeFileSync(path, JSON.stringify({ hooks }));

    const result = await install(value, [], value.root);
    const settings = JSON.parse(readFileSync(path, "utf8"));

    expect(result.code).toBe(0);
    expect(settings.hooks).toEqual(hooks);
    expect(settings.permissions.deny).toContain("Bash(gh pr comment:*)");

    expect(result.stdout).toContain(`skip   ${path} (`);
    expect(result.stdout).toContain("Paste the Claude Code hooks block:");
    expect(result.stdout).toContain(claudeBlock("~/.agents/skills"));
  },
);

test("Claude pre-tool-use decline keeps the prs comment deny until its key is deleted", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\nCLAUDE_HOOK_PRE_TOOL_USE=off\n");
  const path = join(value.claude, "settings.json");

  expect((await install(value, [], value.root)).code).toBe(0);
  const settings = JSON.parse(readFileSync(path, "utf8"));
  expect(settings.hooks.PreToolUse).toBeUndefined();
  expect(settings.permissions.deny).toContain("Bash(gh pr comment:*)");
  expect(
    JSON.parse(readFileSync(join(value.codex, "hooks.json"), "utf8")).hooks.PreToolUse,
  ).toHaveLength(1);

  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");
  expect((await install(value, [], value.root)).code).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8")).hooks.PreToolUse).toHaveLength(1);
});

test("Claude noCli gate leaves hooks unwired and the comment deny in place", async () => {
  const value = await fixture();
  mkdirSync(join(value.agents, "playbook"), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");

  const result = await install(value, [], value.root);
  const settings = JSON.parse(readFileSync(join(value.claude, "settings.json"), "utf8"));

  expect(result.code).toBe(0);
  expect(settings.hooks).toBeUndefined();
  expect(settings.permissions.deny).toContain("Bash(gh pr comment:*)");
  expect(result.stdout).toContain(
    "skip   hook pre-tool-use Claude entry (the repo's hook pre-tool-use is not what runs, so none is added)",
  );
});

test("Claude write refusal prints rules using the guard before hook planning", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");
  const path = join(value.claude, "settings.json");
  writeFileSync(path, "{}\n", { mode: 0o444 });

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe("{}\n");
  expect(result.stdout).toContain(`skip   ${path} (is not writable)`);
  expect(result.stdout).toContain(claudeBlock("~/.agents/skills"));

  expect(result.stdout).toContain('"Bash(gh pr comment:*)"');
  expect(result.stdout).not.toContain("claude add");
});

test.each(["DELIVERY=prs\nAGENT_RULES=deny\n", "malformed\n"])(
  "Claude writes hooks when rules fall back with config %j",
  async (content) => {
    const value = await fixture();
    mkdirSync(dirname(value.conf), { recursive: true });
    writeFileSync(value.conf, content);
    const path = join(value.claude, "settings.json");
    writeFileSync(path, '{"permissions": false}\n');

    const result = await install(value, [], value.root);
    const settings = JSON.parse(readFileSync(path, "utf8"));

    expect(result.code).toBe(0);
    expect(settings.hooks).toEqual(JSON.parse(claudeBlock("~/.agents/skills")).hooks);
    expect(settings.permissions).toBe(false);
    expect(result.stdout).toContain("not written (");
    expect(result.stdout).not.toContain("Paste the Claude Code hooks block");
  },
);

test.each(["default", "custom relative", "custom absolute"])(
  "Claude replaces a missing retired copy with %s spelling",
  async (spelling) => {
    const value = await fixture();
    const claude = spelling === "default" ? value.claude : join(value.home, "custom-claude");
    mkdirSync(claude, { recursive: true });
    value.env.CLAUDE_HOME = claude;
    const command =
      spelling === "custom absolute"
        ? join(claude, "hooks/session-brief.sh")
        : `~/${spelling === "default" ? ".claude" : "custom-claude"}/hooks/session-brief.sh`;

    const path = join(value.claude, "settings.json");
    writeFileSync(path, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command }] }] } }));

    const result = await install(value, [], value.root);
    const settings = JSON.parse(readFileSync(path, "utf8"));

    expect(result.code).toBe(0);
    expect(settings.hooks.SessionStart).toEqual([
      { hooks: [{ command: "~/.agents/skills/playbook/bin/renga hook session-start" }] },
    ]);

    expect(result.stdout).toContain(`claude replace SessionStart ${command} with`);
    expect(result.stdout).not.toContain("stale  ");
    if (spelling !== "default") expect(existsSync(join(claude, "settings.json"))).toBe(false);
  },
);

test("Claude leaves the default retired spelling alone under a custom hooks home", async () => {
  const value = await fixture();
  const claude = join(value.home, "custom-claude");
  mkdirSync(claude);
  value.env.CLAUDE_HOME = claude;

  const old = { hooks: [{ command: "~/.claude/hooks/session-brief.sh" }] };
  const path = join(value.claude, "settings.json");
  writeFileSync(path, JSON.stringify({ hooks: { SessionStart: [old] } }));

  const result = await install(value, [], value.root);
  const rows = JSON.parse(readFileSync(path, "utf8")).hooks.SessionStart;

  expect(result.code).toBe(0);
  expect(rows[0]).toEqual(old);
  expect(rows).toHaveLength(1);
  expect(result.stdout).not.toContain("claude replace SessionStart");
  expect(result.stdout).toContain(
    `skip   hook session-start Claude entry (${path} already runs ~/.claude/hooks/session-brief.sh, which this repo did not install)`,
  );
});

test("Claude stale hook warnings skip declined targets", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nCLAUDE_HOOK_STOP=off\n");

  const copies = join(value.claude, "hooks");
  mkdirSync(copies);
  writeFileSync(join(copies, "reply-guard.sh"), "owned reply-guard.sh\n");

  const path = join(value.claude, "settings.json");
  const old = { hooks: [{ command: "~/.claude/hooks/reply-guard.sh" }] };
  writeFileSync(path, JSON.stringify({ hooks: { Stop: [old] } }));

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("stale  reply-guard.sh");
  expect(JSON.parse(readFileSync(path, "utf8")).hooks.Stop).toEqual([old]);
});

test("Claude repairs unreachable matchers but leaves Stop and personal commands alone", async () => {
  const value = await fixture();
  const settings = JSON.parse(claudeBlock("~/.agents/skills"));

  settings.hooks.SessionStart[0].matcher = "startup";
  settings.hooks.PreToolUse[0].matcher = "NotBash";
  settings.hooks.PostToolUse[0].matcher = "Edit|Write";
  settings.hooks.Stop[0].matcher = "[";

  const personal = { type: "command", command: "~/personal.sh" };
  settings.hooks.PostToolUse[0].hooks.push(personal);
  const path = join(value.claude, "settings.json");
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");

  const result = await install(value, [], value.root);
  const hooks = JSON.parse(readFileSync(path, "utf8")).hooks;
  const documented = JSON.parse(claudeBlock("~/.agents/skills")).hooks;

  expect(result.code).toBe(0);
  expect(hooks.SessionStart).toEqual(documented.SessionStart);
  expect(hooks.PreToolUse).toEqual(documented.PreToolUse);
  expect(hooks.Stop).toEqual(settings.hooks.Stop);

  expect(hooks.PostToolUse).toEqual([
    { matcher: "Edit|Write", hooks: [personal] },
    ...documented.PostToolUse,
  ]);

  expect(result.stdout).toContain("claude drop SessionStart");
  expect(result.stdout).toContain("claude drop PreToolUse");
  expect(result.stdout).toContain("claude drop PostToolUse");
  expect(result.stdout).not.toContain("claude drop Stop");
});

test("Claude writes quoted commands for a custom agents directory", async () => {
  const value = await fixture();
  value.agents = join(value.home, "custom skills");
  value.env.AGENTS_DIR = value.agents;

  const first = await install(value, [], value.root);
  const path = join(value.claude, "settings.json");
  const text = readFileSync(path, "utf8");
  const second = await install(value, [], value.root);

  expect(first.code).toBe(0);
  expect(JSON.parse(text).hooks).toEqual(JSON.parse(claudeBlock(value.agents)).hooks);
  expect(text).toContain(commandFor("hook session-start", value.agents));

  expect(second.code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(text);
  expect(second.stdout).not.toContain("claude ");
});

test("Claude warns when written hooks are disabled and keeps the prs comment deny", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");
  const path = join(value.claude, "settings.json");
  writeFileSync(path, '{"disableAllHooks": true}\n');

  const result = await install(value, [], value.root);
  const settings = JSON.parse(readFileSync(path, "utf8"));

  expect(result.code).toBe(0);
  expect(settings.hooks).toEqual(JSON.parse(claudeBlock("~/.agents/skills")).hooks);
  expect(settings.permissions.deny).toContain("Bash(gh pr comment:*)");
  expect(result.stdout).toContain(
    "note   Claude hooks were written but do not run because settings disable user hooks",
  );
});

test.each([false, true])("Codex installs without Claude Code, custom home: %s", async (custom) => {
  const value = installHome();
  rmSync(value.claude, { recursive: true });
  const codex = custom ? join(value.home, "custom-codex") : value.codex;
  if (custom) {
    rmSync(value.codex, { recursive: true });
    mkdirSync(codex);
    value.env.CODEX_HOME = codex;
    value.env.SEED_DIRS = `${value.claude}/skills ${codex}/skills`;
  } else delete value.env.CODEX_HOME;

  const result = await install(value);
  expect(result.code).toBe(0);
  expect(existsSync(value.claude)).toBe(false);
  expect(result.stdout).toContain("agents and the Claude hooks block were skipped");
  const data = JSON.parse(readFileSync(join(codex, "hooks.json"), "utf8"));
  for (const [event, target, matcher] of [
    ["SessionStart", "hook session-start", "startup|resume|clear|compact"],
    ["PreToolUse", "hook pre-tool-use", "^Bash$"],
    ["PostToolUse", "hook post-tool-use", "^(Bash|apply_patch)$"],
    ["Stop", "hook stop", undefined],
  ] as const)
    expect(data.hooks[event]).toEqual([
      {
        ...(matcher === undefined ? {} : { matcher }),
        hooks: [{ type: "command", command: commandFor(target, value.agents) }],
      },
    ]);
});

const codexBinary = Bun.which("codex");
function execpolicy(rules: string, ...command: string[]): string {
  const result = Bun.spawnSync(
    [codexBinary!, "execpolicy", "check", "--rules", rules, "--", ...command],
    { stdout: "pipe", stderr: "pipe" },
  );

  return JSON.parse(result.stdout.toString()).decision ?? "none";
}

async function managedCodex(mode: "prs" | "hands-off", rules = "AGENT_RULES=deny\n") {
  const value = await fixture();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, `DELIVERY=${mode}\n${rules}`);
  return { ...value, rules: join(value.codex, "rules/renga.rules") };
}

test("managed prs writes owned Codex rules, names skipped entries and reruns byte identical", async () => {
  const value = await managedCodex("prs");

  const first = await install(value, [], value.root);
  const text = readFileSync(value.rules, "utf8");
  const second = await install(value, [], value.root);

  expect(first.code).toBe(0);
  expect(first.stderr).toBe("");
  expect(text.split("\n")[0]).toBe(rulesHeader);
  expect(text).toContain(
    'prefix_rule(pattern = ["gh", ["pr", "stack"], "merge"], decision = "forbidden", justification = "Merge a PR")\n',
  );

  expect(text).not.toContain('"commit"');
  expect(text).not.toContain('["gh", "pr", "comment"]');
  expect(text).toContain('"--force-with-lease"');
  expect(text).toContain('"skills/playbook/bin/renga"');
  expect(text).toContain(
    '["curl", "-fsSL", "https://renga.ryuu.gg/install"], decision = "forbidden"',
  );

  expect(text).toContain('"renga"], ["install", "update"]], decision = "forbidden"');

  expect(first.stdout).toContain("codex  merge add forbidden\n");
  expect(first.stdout).toContain(`codex  ${value.rules} (restart Codex to load the rules)\n`);
  expect(first.stdout).toContain(
    "skip   codex renga-git-config Bash(git config renga.*), Bash(git config * renga.*), Bash(git config skills.*), Bash(git config * skills.*) (no Codex prefix rule can express these)\n",
  );

  expect(first.stdout).toContain("skip   codex claude-settings Edit({claude}/settings.json) (");
  expect(first.stdout.indexOf("codex  add PreToolUse")).toBeLessThan(
    first.stdout.indexOf("codex  merge add forbidden"),
  );

  expect(second.code).toBe(0);
  expect(readFileSync(value.rules, "utf8")).toBe(text);
  expect(second.stdout).toContain(`codex  ${value.rules} already holds every Renga rule\n`);
  if (!codexBinary) return;

  expect(execpolicy(value.rules, "gh", "pr", "merge", "7")).toBe("forbidden");
  expect(execpolicy(value.rules, "git", "push", "--force-with-lease", "origin", "feat/x")).toBe(
    "forbidden",
  );

  expect(execpolicy(value.rules, "curl", "-fsSL", "https://renga.ryuu.gg/install")).toBe(
    "forbidden",
  );

  expect(execpolicy(value.rules, "renga", "install", "--agents", "codex,claude")).toBe("forbidden");
  expect(execpolicy(value.rules, "skills/playbook/bin/renga", "install")).toBe("forbidden");
  expect(execpolicy(value.rules, "skills/playbook/bin/renga", "update")).toBe("forbidden");
  expect(execpolicy(value.rules, "git", "push", "origin", "feat/x")).toBe("none");
  expect(execpolicy(value.rules, "gh", "pr", "comment", "7")).toBe("none");
});

async function expectRuleNotesOnce(value: Awaited<ReturnType<typeof managedCodex>>) {
  const once = (text: string, line: string) => expect(text.split(line).length - 1).toBe(1);

  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=garbage\n");
  const garbage = await install(value, [], value.root);

  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\nAGENT_RULES_NOPE=deny\n");
  const unknown = await install(value, [], value.root);

  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\nAGENT_RULES=deny\nAGENT_RULES=deny\n");
  const repeated = await install(value, [], value.root);

  expect(garbage.code).toBe(0);
  expect(unknown.code).toBe(0);
  expect(repeated.code).toBe(0);
  once(
    garbage.stdout,
    `note   ${value.conf}: AGENT_RULES=garbage is not deny, ask or off, skipped\n`,
  );

  once(unknown.stdout, `note   ${value.conf}: AGENT_RULES_NOPE names an unknown group, skipped\n`);
  once(
    repeated.stdout,
    `note   ${value.conf}: AGENT_RULES is set more than once, later values skipped\n`,
  );
}

test.each(["Codex", "OpenCode"])("rule notes print without Claude Code, %s only", async (tool) => {
  const value = await managedCodex("prs");
  rmSync(value.claude, { recursive: true });

  if (tool === "OpenCode") {
    rmSync(value.codex, { recursive: true });
    mkdirSync(join(value.home, ".config/opencode"), { recursive: true });
  }

  await expectRuleNotesOnce(value);
});

test("rule notes print once with Claude Code, Codex and OpenCode", async () => {
  const value = await managedCodex("prs");
  mkdirSync(join(value.home, ".config/opencode"), { recursive: true });
  await expectRuleNotesOnce(value);
});

test("rule notes print once with Claude Code alone", async () => {
  const value = await managedCodex("prs");
  rmSync(value.codex, { recursive: true });
  await expectRuleNotesOnce(value);
});

test("agent runs add Codex publishing rules and hold their removal", async () => {
  const value = await managedCodex("prs");
  await install(value, [], value.root);

  const handsOff = await install(value, ["--without", "prs"], value.root);
  const strengthened = readFileSync(value.rules, "utf8");
  const prs = await install(value, ["--with", "prs"], value.root);

  expect(handsOff.stdout).toContain("codex  publishing add forbidden\n");
  expect(handsOff.stdout).not.toContain("left   codex");
  expect(strengthened).toContain('["git", ["commit", "push"]], decision = "forbidden"');
  expect(prs.stdout).toContain(
    "left   codex publishing remove forbidden (weakening, stdin is not a terminal and stdout is not a terminal; rerun ./install.sh in a terminal to apply it)\n",
  );

  expect(prs.stdout).not.toContain("already holds every Renga rule");

  expect(readFileSync(value.rules, "utf8")).toBe(strengthened);

  if (codexBinary)
    expect(execpolicy(value.rules, "git", "push", "origin", "feat/x")).toBe("forbidden");
});

test("a CODEX_HOME without search permission skips the rules with a reason", async () => {
  const value = await managedCodex("prs");
  await install(value, [], value.root);
  chmodSync(value.codex, 0o600);
  value.env.SEED_DIRS = join(value.claude, "skills");

  const result = await install(value, [], value.root);
  chmodSync(value.codex, 0o700);

  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`skip   ${value.rules} (cannot read its directory: `);
});

test("a codex whose execpolicy check disagrees keeps the old file", async () => {
  const value = await managedCodex("prs");
  const bin = join(value.home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\necho '{\"matchedRules\":[]}'\n", { mode: 0o755 });
  value.env.PATH = `${bin}:${value.env.PATH}`;

  const result = await install(value, [], value.root);

  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(existsSync(value.rules)).toBe(false);
  expect(result.stdout).toContain(
    `skip   ${value.rules} (codex execpolicy check found no forbidden match for gh pr merge, so the old file is kept)\n`,
  );
});

test.each([false, true])("renga.conf rewrites atomically, symlink: %s", async (linked) => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));

  const target = linked ? join(value.home, "delivery.conf") : value.conf;
  writeFileSync(target, "DELIVERY=prs\nWITH=\n", { mode: 0o640 });
  if (linked) symlinkSync(target, value.conf);

  const before = statSync(target);

  const result = await install(value, ["--without", "prs"], value.root);
  expect(result.code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=hands-off\nWITH=\n");

  expect(statSync(target).ino).not.toBe(before.ino);
  expect(statSync(target).mode & 0o7777).toBe(0o640);
  if (linked) expect(readlinkSync(value.conf)).toBe(target);
});

test("renga.conf with a hard link refuses before any write", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=prs\nWITH=\n");
  linkSync(value.conf, join(value.home, "other.conf"));

  const result = await install(value, ["--without", "prs"], value.root);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`${value.conf} has hard links a rewrite would split`);
  expect(readFileSync(join(value.home, "other.conf"), "utf8")).toBe("DELIVERY=prs\nWITH=\n");
  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=prs\nWITH=\n");
});

test("a competing installer cannot restore an old grant during replacement", () => {
  const { conf } = installHome();
  mkdirSync(dirname(conf), { recursive: true });
  const saved = "ARMS_ROSTER=claude codex\n";
  writeFileSync(conf, saved);

  withDirectoryLockSync(dirname(conf), () => {
    expect(() => writeConf(conf, "ARMS_ROSTER=codex\n", saved)).toThrow("cannot lock");
    return true;
  });

  writeConf(conf, "ARMS_ROSTER=\n", saved);
  expect(readFileSync(conf, "utf8")).toBe("ARMS_ROSTER=\n");
});

test("renga.conf write refuses a file that changed after it was read", () => {
  const { conf } = installHome();
  mkdirSync(dirname(conf), { recursive: true });
  writeFileSync(conf, "DELIVERY=prs\nWITH=\nPLANS_DISPOSABLE=1\n");
  const before = readFileSync(conf);

  expect(() => writeConf(conf, "DELIVERY=hands-off\nWITH=\n", "DELIVERY=prs\nWITH=\n")).toThrow(
    new Error(
      `install.sh: ${conf} changed while install.sh ran, so the delivery change was not written`,
    ),
  );

  expect(readFileSync(conf).equals(before)).toBe(true);
  expect(readdirSync(dirname(conf))).toEqual(["renga.conf"]);
});

test("renga.conf write refuses a change made while it writes", () => {
  const { home, conf } = installHome();
  mkdirSync(dirname(conf), { recursive: true });
  writeFileSync(conf, "DELIVERY=prs\nWITH=\n");

  const bin = join(home, "late");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "cp"),
    `#!/bin/sh\n/bin/cp "$@" && printf 'PLANS_DISPOSABLE=1\\n' >> '${conf}'\n`,
    { mode: 0o755 },
  );

  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  try {
    expect(() => writeConf(conf, "DELIVERY=hands-off\nWITH=\n", "DELIVERY=prs\nWITH=\n")).toThrow(
      `install.sh: ${conf} changed while install.sh ran, so the delivery change was not written`,
    );
  } finally {
    process.env.PATH = path;
  }

  expect(readFileSync(conf, "utf8")).toBe("DELIVERY=prs\nWITH=\nPLANS_DISPOSABLE=1\n");
  expect(readdirSync(dirname(conf))).toEqual(["renga.conf"]);
});

test("renga.conf in a read only directory refuses before any write", async () => {
  const value = await fixture();
  const directory = join(value.home, "locked");
  const conf = join(directory, "renga.conf");

  mkdirSync(directory);
  writeFileSync(conf, "DELIVERY=prs\nWITH=\n");
  chmodSync(directory, 0o555);
  value.env.RENGA_CONF = conf;

  try {
    const result = await install(value, ["--without", "prs"], value.root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`${directory} is not writable`);
    expect(readFileSync(conf, "utf8")).toBe("DELIVERY=prs\nWITH=\n");
  } finally {
    chmodSync(directory, 0o755);
  }
});

test("owned agents update and prune, mode kept, read only owned agent updates", async () => {
  const value = await fixture();
  const dest = join(value.claude, "agents/opus-review.md");
  const retired = join(value.claude, "agents/codex-sol.md");
  mkdirSync(dirname(dest));
  writeFileSync(retired, "retired codex sol\n");

  for (const mode of [0o600, 0o444]) {
    writeFileSync(dest, "older opus review\n");
    chmodSync(dest, mode);
    const result = await install(value, [], value.root);

    expect(result.code).toBe(0);
    expect(readFileSync(dest, "utf8")).toBe("current opus review\n");
    expect(statSync(dest).mode & 0o777).toBe(mode);
    expect(existsSync(retired)).toBe(false);
    chmodSync(dest, 0o600);
  }
});

test("owned agent through symlink, dangling agent symlink, clean agents rerun", async () => {
  const value = await fixture();
  const dest = join(value.claude, "agents/opus-review.md");
  const target = join(value.home, "opus-target.md");

  mkdirSync(dirname(dest));
  writeFileSync(target, "older opus review\n");
  symlinkSync("../../opus-target.md", dest);

  expect((await install(value, [], value.root)).code).toBe(0);
  expect(readlinkSync(dest)).toBe("../../opus-target.md");
  expect(readFileSync(target, "utf8")).toBe("current opus review\n");

  rmSync(dest);
  symlinkSync(join(value.home, "missing/opus-review.md"), dest);

  const dangling = await install(value, [], value.root);
  expect(dangling.stdout).toContain("could not be written");
  expect(readlinkSync(dest)).toBe(join(value.home, "missing/opus-review.md"));

  rmSync(dest);
  await install(value, [], value.root);

  const before = statSync(dest);
  await install(value, [], value.root);
  expect(statSync(dest).ino).toBe(before.ino);
  expect(statSync(dest).mtimeMs).toBe(before.mtimeMs);
});

function editDuringHistory(
  value: ReturnType<typeof installHome>,
  path: string,
  edit: string,
): void {
  writeFileSync(
    join(value.home, "tools/git"),
    `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = ':(literal)${path}' ]; then\n    ${edit}\n  fi\ndone\nexec '${Bun.which("git")}' "$@"\n`,
    { mode: 0o755 },
  );
}

test("an agent edited during the history read is not replaced", async () => {
  const value = await fixture();
  const dest = join(value.claude, "agents/opus-review.md");
  mkdirSync(dirname(dest));
  writeFileSync(dest, "older opus review\n");
  editDuringHistory(value, "agents/opus-review.md", `printf 'my edit\\n' > '${dest}'`);

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readFileSync(dest, "utf8")).toBe("my edit\n");
  expect(result.stdout).toContain(
    `skip   opus-review (${dest} changed while install.sh ran, so the repo's opus-review agent was not installed)`,
  );

  expect(result.stdout).not.toContain("agent  opus-review");
});

test.each([
  ["codex-sol", "agents/codex-sol.md", "retired codex sol\n"],
  ["comment_scan.py", "hooks/comment_scan.py", "owned comment_scan.py\n"],
])(
  "a retired copy edited during the history read is not pruned: %s",
  async (name, copy, shipped) => {
    const value = await fixture();
    const path = join(value.claude, copy);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, shipped);
    editDuringHistory(value, copy, `printf 'my edit\\n' > '${path}'`);

    const result = await install(value, [], value.root);

    expect(result.code).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("my edit\n");
    expect(result.stdout).toContain(
      `skip   ${name} (${path} changed while install.sh ran, left in place)`,
    );

    expect(result.stdout).not.toContain(`prune  ${name}`);
  },
);

test("an agent link retargeted during the history read is not replaced", async () => {
  const value = await fixture();
  const dest = join(value.claude, "agents/opus-review.md");
  const shipped = join(value.home, "shipped.md");
  const personal = join(value.home, "personal.md");

  mkdirSync(dirname(dest));
  writeFileSync(shipped, "older opus review\n");
  writeFileSync(personal, "my opus review\n");
  symlinkSync(shipped, dest);
  editDuringHistory(value, "agents/opus-review.md", `ln -sfn '${personal}' '${dest}'`);

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readlinkSync(dest)).toBe(personal);
  expect(readFileSync(shipped, "utf8")).toBe("older opus review\n");
  expect(readFileSync(personal, "utf8")).toBe("my opus review\n");
  expect(result.stdout).toContain(
    `skip   opus-review (${dest} changed while install.sh ran, so the repo's opus-review agent was not installed)`,
  );

  expect(result.stdout).not.toContain("agent  opus-review");
});

test("old Codex hooks file now prunes unused shipped copies after rewiring", async () => {
  const value = await fixture();
  const copies = join(value.claude, "hooks");
  mkdirSync(copies);

  for (const name of [
    "session-brief.sh",
    "commit-guard.sh",
    "reply-guard.sh",
    "no-comments.sh",
    "no-em-dash.sh",
    "comment_scan.py",
    "reply_guard.py",
  ])
    writeFileSync(join(copies, name), `owned ${name}\n`);

  const data = {
    description: `Installed by ryuudotgg/skills install.sh. Scripts live in ${copies}.`,
    hooks: {
      SessionStart: [
        {
          matcher: "owned custom matcher",
          groupKey: "kept",
          hooks: [
            {
              type: "command",
              command: join(copies, "session-brief.sh"),
              timeout: 17,
              entryKey: "kept",
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: "^Bash$",
          groupKey: "kept",
          hooks: [
            {
              type: "command",
              command: join(copies, "commit-guard.sh"),
              timeout: 17,
              entryKey: "kept",
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: "^(Edit|MultiEdit|Write)$",
          hooks: [
            { type: "command", command: join(copies, "no-em-dash.sh") },
            { type: "command", command: join(copies, "no-comments.sh") },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: join(copies, "reply-guard.sh"),
              timeout: 17,
              entryKey: "kept",
            },
          ],
        },
      ],
    },
  };

  writeFileSync(join(value.codex, "hooks.json"), JSON.stringify(data));
  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(result.stdout).toContain(
    `codex  replace Stop ${copies}/reply-guard.sh with ${value.agents}/playbook/bin/renga hook stop\n`,
  );

  expect(result.stdout).toContain("prune  comment_scan.py\n");
  expect(existsSync(copies)).toBe(true);
  expect(existsSync(join(copies, "session-brief.sh"))).toBe(false);
  const after = JSON.parse(readFileSync(join(value.codex, "hooks.json"), "utf8"));
  expect(after.hooks.SessionStart[0]).toEqual({
    matcher: "startup|resume|clear|compact",
    hooks: [
      {
        type: "command",
        command: commandFor("hook session-start", value.agents),
      },
    ],
  });

  expect(after.hooks.PostToolUse).toEqual([
    {
      matcher: "^(Bash|apply_patch)$",
      hooks: [{ type: "command", command: commandFor("hook post-tool-use", value.agents) }],
    },
  ]);
});

test.each(["settings.json", "codex"])(
  "retired hook still wired in Claude settings: %s keeps every helper",
  async (location) => {
    const value = await fixture();
    const copies = join(value.claude, "hooks");
    mkdirSync(copies);

    writeFileSync(join(copies, "reply-guard.sh"), "owned reply-guard.sh\n");
    writeFileSync(join(copies, "comment_scan.py"), "owned comment_scan.py\n");
    writeFileSync(join(copies, "commit-guard.sh"), "personal commit guard\n");
    const path =
      location === "codex" ? join(value.codex, "hooks.json") : join(value.claude, location);

    const command =
      location === "codex" ? join(copies, "commit-guard.sh") : "~/.claude/hooks/reply-guard.sh";

    writeFileSync(path, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command }] }] } }));
    const result = await install(value, [], value.root);

    expect(result.code).toBe(0);
    expect(readFileSync(join(copies, "comment_scan.py"), "utf8")).toBe("owned comment_scan.py\n");
    expect(readFileSync(join(copies, "reply-guard.sh"), "utf8")).toBe("owned reply-guard.sh\n");
    expect(readFileSync(join(copies, "commit-guard.sh"), "utf8")).toBe("personal commit guard\n");

    if (location === "settings.json") {
      expect(result.stdout).toContain(
        `stale  reply-guard.sh still runs from ${path}. Replace it with its renga hook command:`,
      );

      expect(result.stdout).not.toContain("stale  commit-guard.sh");
    }
  },
);

test("a trailing slash on AGENTS_DIR keeps tool links owned on reruns", async () => {
  const value = await fixture();
  value.env.AGENTS_DIR = `${value.agents}/`;

  expect((await install(value, [], value.root)).code).toBe(0);
  const rerun = await install(value, [], value.root);

  expect(rerun.code).toBe(0);
  expect(rerun.stdout).not.toContain("is not a link to this repository's store");
  expect(rerun.stdout).toContain("skill  playbook");
});

test.each(["the same path", "a directory symlink"])(
  "the store as a tool directory by %s keeps store links on the checkout",
  async (shape) => {
    const value = await fixture();
    const seed = join(value.claude, "skills");
    if (shape === "the same path") {
      value.env.AGENTS_DIR = seed;
      value.env.SEED_DIRS = `${seed}/ ${value.codex}/skills`;
      value.agents = seed;
    } else {
      mkdirSync(value.agents, { recursive: true });
      symlinkSync(value.agents, seed);
    }

    expect((await install(value, [], value.root)).code).toBe(0);
    const rerun = await install(value, [], value.root);

    expect(rerun.code).toBe(0);
    const links = readdirSync(value.agents).filter((name) =>
      lstatSync(join(value.agents, name)).isSymbolicLink(),
    );

    expect(links).toContain("playbook");

    for (const name of links)
      expect(readlinkSync(join(value.agents, name))).toBe(join(value.root, name));

    expect(statSync(join(value.agents, "playbook/bin/renga")).isFile()).toBe(true);
    expect(rerun.stdout.split("\n").filter((line) => line.startsWith("linked into "))).toEqual([
      `linked into ${value.codex}/skills`,
    ]);
  },
);

test("a home with a space keeps the default extra directories", async () => {
  const value = await fixture();
  const home = join(value.home, "Ryuu Work");
  mkdirSync(join(home, ".cursor/skills"), { recursive: true });
  value.env.HOME = home;
  delete value.env.EXTRA_DIRS;

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(readlinkSync(join(home, ".cursor/skills/playbook"))).toBe(join(value.agents, "playbook"));
  expect(result.stdout).toContain(`linked into ${home}/.cursor/skills`);
});

test("a rerun keeps links with the right target in place", async () => {
  const value = await fixture();
  const paths = [join(value.agents, "playbook"), join(value.claude, "skills/playbook")];

  expect((await install(value, [], value.root)).code).toBe(0);
  const before = paths.map((path) => lstatSync(path).ino);
  const rerun = await install(value, [], value.root);

  expect(rerun.code).toBe(0);
  expect(paths.map((path) => lstatSync(path).ino)).toEqual(before);
  expect(rerun.stdout).toContain("skill  playbook");
});

test.each(["settings.json", "codex"])(
  "unreadable or invalid %s forbids hook pruning",
  async (location) => {
    const value = await fixture();
    const copies = join(value.claude, "hooks");
    mkdirSync(copies);
    writeFileSync(join(copies, "comment_scan.py"), "owned comment_scan.py\n");
    const path =
      location === "codex" ? join(value.codex, "hooks.json") : join(value.claude, location);

    writeFileSync(path, "{invalid");
    expect((await install(value, [], value.root)).code).toBe(0);
    expect(readFileSync(join(copies, "comment_scan.py"), "utf8")).toBe("owned comment_scan.py\n");
  },
);

test("managed hands-off rules keep personal settings bytes", async () => {
  const value = await fixture();
  const settings =
    JSON.stringify(
      {
        personal: "kept",
        permissions: { deny: ["Bash(personal *)"], ask: ["Bash(personal-ask *)"] },
      },
      null,
      2,
    ) + "\n";

  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "AGENT_RULES=deny\n");
  writeFileSync(join(value.claude, "settings.json"), settings);
  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(
    withoutOwned(readFileSync(join(value.claude, "settings.json"), "utf8"), tableEntries(value)),
  ).toBe(settings);
});

test("hand edited CRLF config, reviewer setting survives rewrite, stale name removal", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(
    value.conf,
    "# my comment\r\nDELIVERY=prs\r\nWITH=fixture-ext\r\nGREPTILE_REREVIEWS=3\r\n",
  );

  expect((await install(value, ["--without", "fixture-ext"], value.root)).code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toBe(
    "# my comment\nDELIVERY=prs\nWITH=\nGREPTILE_REREVIEWS=3\n",
  );

  writeFileSync(value.conf, "DELIVERY=prs\nWITH=malformed\n");
  expect((await install(value, ["--without", "malformed"], value.root)).code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=prs\nWITH=\n");
});

test.each([
  [
    ["--with"],
    2,
    "usage: install.sh [--advanced | --agents <names>] [--with <name>]... [--without <name>]... [--arms <value>] [--auto-update off|notify|on] [--hub-url <url> [--hub-network public|tailscale|local]] [--verbose]\n",
  ],
  [["--with=nosuch"], 1, "install.sh: no optional skill named nosuch\n"],
  [["--with", "prs", "--without", "prs"], 1, "install.sh: prs is in both --with and --without\n"],
  [
    ["--with", "fixture-ext", "--without", "prs"],
    1,
    "install.sh: fixture-ext requires prs mode, so hands-off needs --without fixture-ext too\n",
  ],
] as const)("flag errors stay byte stable: %j", async (args, code, stderr) => {
  const value = await fixture();
  const result = await install(value, [...args], value.root);

  expect(result.code).toBe(code);
  expect(result.stderr).toBe(stderr);
  expect(result.stdout).toBe("");
  expect(existsSync(value.agents)).toBe(false);
  expect(existsSync(value.conf)).toBe(false);
});

function opencodeCatalog(value: ReturnType<typeof installHome>) {
  const bin = join(value.home, "bin");
  mkdirSync(bin);
  const path = join(bin, "opencode");
  writeFileSync(
    path,
    `#!/bin/sh
case "$*" in
models) printf 'vendor/main\\nvendor/plain\\nopenai/gpt-6.2-sol\\n' ;;
'api model.list') printf '%s\\n' '{"data":[{"providerID":"vendor","id":"main","variants":[{"id":"high"}]},{"providerID":"vendor","id":"plain","variants":[]},{"providerID":"openai","id":"gpt-6.2-sol","variants":[{"id":"high"}]}]}' ;;
*) exit 1 ;;
esac
`,
  );

  chmodSync(path, 0o755);
  value.env.PATH = `${bin}:${value.env.PATH}`;
}

test("README delegation examples replace only the roster and survive unattended reruns", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  const settings = [
    "ARMS_IMPLEMENTATION=codex",
    "CODEX_FAST_MODE=yes",
    "CLAUDE_FAST_MODE=no",
    "PLANS_WAVE_MODEL=codex/gpt-6.3-astra",
    "PLANS_WAVE_EFFORT=high",
  ].join("\n");

  writeFileSync(value.conf, settings + "\nARMS_ROSTER=claude\n");

  const readme = readFileSync(join(repo, "README.md"), "utf8");
  const examples = Array.from(readme.matchAll(/^\.\/install\.sh --arms "([^"]+)"/gm), (m) => m[1]!);
  const expected = new Map([
    ["claude codex", "claude cli=no\ncodex cli=no\nimplementation=codex\n"],
    [
      "claude codex opencode:gpt antigravity:gemini",
      "claude cli=no\ncodex cli=no\ngrant=opencode:gpt\ngrant=antigravity:gemini\nimplementation=codex\n",
    ],
    ["codex:gpt,claude", "codex cli=no\ngrant=codex:claude,gpt\nimplementation=codex\n"],
    [
      "opencode sol=openai/gpt-6.2-sol#high",
      "opencode cli=yes sol=openai/gpt-6.2-sol#high\nimplementation=lead\n",
    ],
  ]);

  expect(examples.toSorted()).toEqual([...expected.keys()].sort());
  const path = value.env.PATH;
  opencodeCatalog(value);
  const catalog = value.env.PATH;
  for (const roster of examples) {
    value.env.PATH = roster.includes("sol=") ? catalog : path;
    const result = await install(value, ["--arms", roster], value.root);
    expect(result.code).toBe(0);
    const saved = readFileSync(value.conf, "utf8");
    expect(saved).toContain(settings + "\n");
    const arms = await runCommand([process.execPath, "--no-env-file", cli, "arms"], {
      cwd: repo,
      env: value.env,
    });

    expect(arms.stdout).toBe(expected.get(roster)!);

    value.env.PATH = path;
    expect((await install(value, [], value.root)).code).toBe(0);
    expect(readFileSync(value.conf, "utf8")).toBe(saved);
  }

  for (const invalid of [
    "codex:future",
    "opencode:gpt opencode:gemini",
    "opencode:gpt sol=vendor/main",
  ]) {
    const before = readFileSync(value.conf, "utf8");
    expect((await install(value, ["--arms", invalid], value.root)).code).toBe(1);
    expect(readFileSync(value.conf, "utf8")).toBe(before);
  }
}, 30_000);

test("non-terminal install preserves the saved roster without reading a catalog", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  const saved =
    "# keep\nDELIVERY=hands-off\nWITH=\nARMS_ROSTER=claude opencode sol=vendor/old#high\n";

  writeFileSync(value.conf, saved);

  const result = await install(value, [], value.root);
  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("Which agents can help with tasks?");
  expect(readFileSync(value.conf, "utf8")).toBe(saved);
});

test.each(["--arms", "--arms="])("%s replaces the roster without a prompt", async (flag) => {
  const value = await fixture();
  opencodeCatalog(value);
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "# keep\nARMS_ROSTER=codex\nARMS_ROSTER=claude\n");

  const roster = "opencode claude sol=vendor/main#high luna=vendor/plain";
  const args = flag === "--arms" ? [flag, roster] : [`${flag}${roster}`];
  const result = await install(value, args, value.root);

  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("Which agents can help with tasks?");
  expect(readFileSync(value.conf, "utf8")).toContain("# keep\n");
  expect(readFileSync(value.conf, "utf8").match(/^ARMS_ROSTER=.*$/gm)).toEqual([
    "ARMS_ROSTER=claude opencode luna=vendor/plain sol=vendor/main#high",
  ]);
});

test("an explicit default roster leaves an absent roster key absent", async () => {
  const value = await fixture();
  const result = await install(value, ["--arms", "codex claude"], value.root);
  expect(result.code).toBe(0);
  expect(existsSync(value.conf)).toBe(false);
});

test.each([false, true])(
  "unknown OpenCode model writes nothing with saved conf %j",
  async (saved) => {
    const value = await fixture();
    opencodeCatalog(value);
    const content = "# keep\nDELIVERY=prs\nWITH=fixture-ext\nARMS_ROSTER=codex\n";
    if (saved) {
      mkdirSync(dirname(value.conf));
      writeFileSync(value.conf, content);
    }

    const result = await install(value, ["--arms", "opencode sol=vendor/missing#high"], value.root);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "install.sh: OpenCode sol model vendor/missing is not in the catalog\n",
    );

    expect(result.stdout).toBe("");
    expect(existsSync(value.agents)).toBe(false);
    expect(existsSync(value.conf)).toBe(saved);

    if (saved) expect(readFileSync(value.conf, "utf8")).toBe(content);
  },
);

test.each([
  "unknown",
  "claude sol=vendor/main",
  "opencode astra=vendor/main",
  "opencode sol=vendor/main#missing",
])("invalid roster %s fails before creating the store or config", async (roster) => {
  const value = await fixture();
  opencodeCatalog(value);
  const result = await install(value, ["--arms", roster], value.root);

  expect(result.code).toBe(1);
  expect(result.stderr).toStartWith("install.sh: ");
  expect(existsSync(value.agents)).toBe(false);
  expect(existsSync(value.conf)).toBe(false);
});

test("flag roster errors fail without claiming anything was skipped", async () => {
  const value = await fixture();
  const result = await install(value, ["--arms", "opencode"], value.root);

  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "install.sh: --arms opencode requires a sol model; no arm families selected\n",
  );

  expect(existsSync(value.agents)).toBe(false);
  expect(existsSync(value.conf)).toBe(false);
});

test("revoking a provider with --arms keeps unchanged offline pins only", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  const pin = "opencode sol=vendor/main#high";
  writeFileSync(value.conf, `ARMS_ROSTER=claude ${pin} luna=vendor/small\n`);

  expect((await install(value, ["--arms", pin], value.root)).code).toBe(0);
  const saved = readFileSync(value.conf, "utf8");
  expect(saved).toContain(`ARMS_ROSTER=${pin}\n`);

  const changed = await install(value, ["--arms", "opencode sol=vendor/main"], value.root);
  expect(changed.code).toBe(1);
  expect(readFileSync(value.conf, "utf8")).toBe(saved);
});

test("OpenCode flag requires its executable before creating anything", async () => {
  const value = await fixture();
  const result = await install(value, ["--arms", "opencode sol=vendor/main"], value.root);

  expect(result.code).toBe(1);
  expect(result.stderr).toBe("install.sh: opencode is not on PATH\n");
  expect(existsSync(value.agents)).toBe(false);
  expect(existsSync(value.conf)).toBe(false);
});

test.each([
  { args: ["--arms"] },
  { args: ["--arms="] },
  { args: ["--arms", " "] },
  { args: ["--arms", "--with", "prs"] },
  { args: ["--arms", "claude", "--arms=codex"] },
])("empty or repeated arms flags are usage errors: %j", async ({ args }) => {
  const value = await fixture();
  const result = await install(value, [...args], value.root);

  expect(result.code).toBe(2);
  expect(result.stderr).toContain("usage: install.sh");
  expect(existsSync(value.agents)).toBe(false);
  expect(existsSync(value.conf)).toBe(false);
});

test.each(["--auto-update", "--auto-update="])(
  "%s on saves the key and keeps every other line",
  async (flag) => {
    const value = await fixture();
    mkdirSync(dirname(value.conf));
    const saved = "# keep\nDELIVERY=prs\nWITH=fixture-ext\nAGENT_RULES=deny\nARMS_ROSTER=codex\n";
    writeFileSync(value.conf, saved);

    const args = flag === "--auto-update" ? [flag, "on"] : [`${flag}on`];
    const result = await install(value, args, value.root);

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("AUTO_UPDATE");
    expect(readFileSync(value.conf, "utf8")).toBe(
      "# keep\nDELIVERY=prs\nWITH=fixture-ext\nAGENT_RULES=deny\nAUTO_UPDATE=on\nARMS_ROSTER=codex\n",
    );
  },
);

test("--auto-update keeps one line where the first one stood", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "AUTO_UPDATE=off\nDELIVERY=prs\nWITH=\nAUTO_UPDATE=notify\n");

  expect((await install(value, ["--auto-update", "on"], value.root)).code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toBe("AUTO_UPDATE=on\nDELIVERY=prs\nWITH=\n");
});

test("an unchanged --auto-update value writes nothing", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "# keep\nAUTO_UPDATE=notify\n");

  const result = await install(value, ["--auto-update", "notify"], value.root);
  expect(result.code).toBe(0);
  expect(result.stdout).not.toMatch(/^config /m);
  expect(readFileSync(value.conf, "utf8")).toBe("# keep\nAUTO_UPDATE=notify\n");
});

test("--auto-update maybe refuses before writing anything", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "# keep\nDELIVERY=prs\nWITH=\n");

  const result = await install(value, ["--auto-update", "maybe"], value.root);

  expect(result.code).toBe(1);
  expect(result.stderr).toBe("install.sh: --auto-update maybe is not off, notify or on\n");
  expect(result.stdout).toBe("");
  expect(existsSync(value.agents)).toBe(false);
  expect(readFileSync(value.conf, "utf8")).toBe("# keep\nDELIVERY=prs\nWITH=\n");
});

test.each([
  { args: ["--auto-update"] },
  { args: ["--auto-update="] },
  { args: ["--auto-update", "--with", "prs"] },
  { args: ["--auto-update", "on", "--auto-update=off"] },
])("empty or repeated auto update flags are usage errors: %j", async ({ args }) => {
  const value = await fixture();
  const result = await install(value, [...args], value.root);

  expect(result.code).toBe(2);
  expect(result.stderr).toContain("usage: install.sh");
  expect(existsSync(value.agents)).toBe(false);
  expect(existsSync(value.conf)).toBe(false);
});

test.each([
  [undefined, "AUTO_UPDATE is unset"],
  ["sometimes", "AUTO_UPDATE=sometimes is not off, notify or on"],
  ["notify", undefined],
] as const)("a run with no prompt and AUTO_UPDATE %j notes it", async (saved, state) => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  const content = `# keep\nDELIVERY=prs\nWITH=\n${saved ? `AUTO_UPDATE=${saved}\n` : ""}`;
  writeFileSync(value.conf, content);

  const result = await install(value, [], value.root);
  const notes = result.stdout.split("\n").filter((line) => line.includes("AUTO_UPDATE"));

  expect(result.code).toBe(0);
  expect(notes).toEqual(
    state
      ? [
          `note   ${state}, so Renga never updates itself; run renga install --advanced at a terminal with CI unset to choose, or pass --auto-update off|notify|on`,
        ]
      : [],
  );

  expect(readFileSync(value.conf, "utf8")).toBe(content);
});

test("store that cannot be created leaves config untouched", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=prs\nWITH=\n");
  writeFileSync(value.agents, "not a directory\n");
  const result = await install(value, ["--without", "prs"], value.root);

  expect(result.code).toBe(1);
  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=prs\nWITH=\n");
});

test("malformed config does not hide invalid names or contradictory flags", async () => {
  const value = await fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=invalid\n");
  const badName = await install(value, ["--with", "NOT-valid"], value.root);
  const contradictory = await install(value, ["--with", "prs", "--without", "prs"], value.root);

  expect(badName.stderr).toBe("install.sh: no optional skill named NOT-valid\n");
  expect(contradictory.stderr).toBe("install.sh: prs is in both --with and --without\n");
  expect(existsSync(value.agents)).toBe(false);
});

test("noninteractive source clone without node_modules installs without fetching dependencies", async () => {
  const value = installHome();
  const clone = join(value.home, "clone");
  mkdirSync(clone);

  for (const path of ["packages/cli/src", "packages/cli/package.json", "package.json"])
    cpSync(join(repo, path), join(clone, path), { recursive: true });

  const result = await runCommand(
    [
      process.execPath,
      "--no-env-file",
      join(clone, "packages/cli/src/cli.ts"),
      "--root",
      join(repo, "skills"),
      "install",
    ],
    { cwd: clone, env: value.env },
  );

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(existsSync(join(clone, "node_modules"))).toBe(false);
  expect(existsSync(join(clone, "packages/cli/node_modules"))).toBe(false);
  expect(existsSync(join(value.codex, "hooks.json"))).toBe(true);
});

test("bootstrap missing Bun diagnostic and home fallback", async () => {
  const value = installHome();
  const path = join(value.home, "bin");
  mkdirSync(path);
  symlinkSync(Bun.which("dirname")!, join(path, "dirname"));
  value.env.PATH = path;
  const missing = await runCommand(["/bin/sh", join(repo, "install.sh")], {
    cwd: repo,
    env: value.env,
  });

  expect(missing.code).toBe(1);
  expect(missing.stdout).toBe("");
  expect(missing.stderr).toBe(
    "install.sh: Bun 1.4.0 or newer is required: curl -fsSL https://bun.sh/install | bash\n",
  );

  mkdirSync(join(value.home, ".bun/bin"), { recursive: true });
  symlinkSync(process.execPath, join(value.home, ".bun/bin/bun"));
  symlinkSync(Bun.which("readlink")!, join(path, "readlink"));
  const fallback = await runCommand(["/bin/sh", join(repo, "install.sh")], {
    cwd: repo,
    env: value.env,
  });

  expect(fallback.code).toBe(0);
  expect(fallback.stderr).toBe("");
  expect(fallback.stdout).toContain("mode   hands-off\n");
});

test("checkout markers recognise both current and older skill links", async () => {
  const value = await fixture();
  const older = await createRepo();
  directories.push(older);

  await writeFixture(older, "install.sh", "#!/bin/sh\n");
  await writeFixture(older, "skills/playbook/scripts/delivery-mode.sh", "#!/bin/sh\n");
  await writeFixture(older, "skills/playbook/SKILL.md", "---\n---\n");

  mkdirSync(value.agents, { recursive: true });
  symlinkSync(join(older, "skills/playbook"), join(value.agents, "playbook"));

  expect((await install(value, [], value.root)).code).toBe(0);
  expect(readlinkSync(join(value.agents, "playbook"))).toBe(join(resolve(value.root), "playbook"));
  expect(await fixtureGit(dirname(value.root), ["status", "--porcelain"])).toBe("");
});

test("--hub-url writes both hub keys and prints one join step", async () => {
  const value = installHome();
  writeFileSync(join(value.home, "tools/tailscale"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const result = await install(value, [
    "--with",
    "hub",
    "--hub-url",
    "https://hub.tail0000.ts.net/",
    "--hub-network",
    "tailscale",
  ]);

  expect(result.code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=hands-off\nWITH=hub\nHUB_URL=https://hub.tail0000.ts.net\nHUB_NETWORK=tailscale\n",
  );

  expect(result.stdout.match(/^[a-z]+ +.*renga hub join .*$/gm)).toEqual([
    "next   to join it: renga hub join https://hub.tail0000.ts.net <invite>, with the line renga hub invite prints on an enrolled machine",
  ]);

  expect(result.stdout).toContain(join(repo, "apps/hub/compose.tailscale.yaml"));
  expect(existsSync(join(value.home, "Plans"))).toBe(true);
});

test.skipIf(existsSync("/Applications/Tailscale.app/Contents/MacOS/Tailscale"))(
  "--hub-network tailscale refuses a machine without tailscale",
  async () => {
    const value = installHome();
    const result = await install(value, [
      "--with",
      "hub",
      "--hub-network",
      "tailscale",
      "--hub-url",
      "https://hub.tail0000.ts.net",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "install.sh: HUB_NETWORK=tailscale reads this machine's tailnet, and tailscale is not installed, install it from https://tailscale.com/download\n",
    );
  },
);

test("--hub-url alone means public, and --without hub drops both keys", async () => {
  const value = installHome();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "# keep\nHUB_NETWORK=local\nWITH=hub\n");

  expect((await install(value, ["--hub-url", "https://hub.example.net"])).code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toBe(
    "# keep\nHUB_URL=https://hub.example.net\nHUB_NETWORK=public\nWITH=hub\nDELIVERY=hands-off\n",
  );

  expect((await install(value, ["--without", "hub"])).code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toBe("# keep\nWITH=\nDELIVERY=hands-off\n");
});

test.each([
  [
    ["--with", "hub", "--hub-url", "http://hub.example.net"],
    "HUB_URL must be https for HUB_NETWORK=public, not http://hub.example.net",
  ],
  [
    ["--with", "hub", "--hub-network", "vpn"],
    "--hub-network takes public, tailscale, local, not vpn",
  ],
  [
    ["--with", "hub", "--hub-network", "local", "--hub-url", "http://203.0.113.5:8080"],
    "HUB_NETWORK=local takes http only on a private address, and 203.0.113.5 is not private",
  ],
  [["--with", "hub", "--hub-network", "tailscale"], "--hub-network needs --hub-url"],
  [["--hub-url", "https://hub.example.net"], "--hub-url needs --with hub"],
  [
    ["--with", "hub", "--hub-network", "tailscale", "--hub-url", "https://hub.example.ts.net:8443"],
    "HUB_NETWORK=tailscale serves the hub on port 443, so its URL names no port, not 8443",
  ],
  [
    ["--with", "hub", "--hub-network", "tailscale", "--hub-url", "https://hub.example.net"],
    "hub.example.net is not a tailnet name, HUB_NETWORK=tailscale takes the sidecar's MagicDNS name, such as renga.<your tailnet>.ts.net",
  ],
  [
    ["--with", "hub", "--hub-url", "https://hub.example.net/plans"],
    "the hub URL names the hub's root, with no path",
  ],
])("hub flags %j refuse before writing anything", async (args, reason) => {
  const value = installHome();
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "# keep\nDELIVERY=prs\nWITH=\n");

  const result = await install(value, args);

  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`install.sh: ${reason}\n`);
  expect(result.stdout).toBe("");
  expect(readFileSync(value.conf, "utf8")).toBe("# keep\nDELIVERY=prs\nWITH=\n");
});

test("--with hub without a terminal or a URL names how to set one", async () => {
  const value = installHome();
  const result = await install(value, ["--with", "hub"]);

  expect(result.code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=hands-off\nWITH=hub\n");
  expect(result.stdout).toContain("note   HUB_URL is unset");
});

test("a rollback install prunes only the copies the failed release shipped", async () => {
  const value = await fixture();
  const checkout = dirname(value.root);
  const restored = (await fixtureGit(checkout, ["rev-parse", "HEAD"])).trim();

  await writeFixture(checkout, "agents/new.md", "new agent\n");
  await writeFixture(checkout, "agents/edited.md", "edited agent\n");
  await writeFixture(checkout, "hooks/new-hook", "new hook\n");
  await writeFixture(checkout, "hooks/edited-hook", "edited hook\n");

  await commitFixture(checkout);
  const failed = (await fixtureGit(checkout, ["rev-parse", "HEAD"])).trim();

  await fixtureGit(checkout, ["reset", "-q", "--hard", restored]);

  const agents = join(value.claude, "agents");
  const hooks = join(value.claude, "hooks");
  mkdirSync(agents, { recursive: true });
  mkdirSync(hooks, { recursive: true });

  writeFileSync(join(agents, "new.md"), "new agent\n");
  writeFileSync(join(agents, "edited.md"), "edited agent, changed by hand\n");
  writeFileSync(join(hooks, "new-hook"), "new hook\n");
  writeFileSync(join(hooks, "edited-hook"), "edited hook, changed by hand\n");

  value.env.RENGA_INSTALL_SHIPPED_TO = failed;
  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(result.stdout).toContain("prune  new\n");
  expect(result.stdout).toContain("prune  new-hook\n");
  expect([existsSync(join(agents, "new.md")), existsSync(join(hooks, "new-hook"))]).toEqual([
    false,
    false,
  ]);

  expect(readFileSync(join(agents, "edited.md"), "utf8")).toBe("edited agent, changed by hand\n");
  expect(readFileSync(join(hooks, "edited-hook"), "utf8")).toBe("edited hook, changed by hand\n");
});

test("install links the CLI into ~/.local/bin and notes a PATH without it", async () => {
  const value = await fixture();
  const path = join(value.home, ".local/bin/renga");

  const first = await install(value, [], value.root);

  expect(first.code).toBe(0);
  expect(readlinkSync(path)).toBe(join(value.agents, "playbook/bin/renga"));
  expect(first.stdout).toContain(`cli    ${path}\n`);
  expect(first.stdout).toContain(
    `note   ${join(value.home, ".local/bin")} is not on PATH, add it to run renga by name\n`,
  );

  value.env.PATH = `${join(value.home, ".local/bin")}:${value.env.PATH}`;
  const rerun = await install(value, [], value.root);

  expect(rerun.code).toBe(0);
  expect(readlinkSync(path)).toBe(join(value.agents, "playbook/bin/renga"));
  expect(rerun.stdout).toContain(`cli    ${path}\n`);
  expect(rerun.stdout).not.toContain("is not on PATH");
});

test("install replaces a stale CLI link and leaves anything else at the path", async () => {
  const value = await fixture();
  const directory = join(value.home, ".local/bin");
  const path = join(directory, "renga");
  mkdirSync(directory, { recursive: true });
  symlinkSync("/gone/skills/playbook/bin/renga", path);

  expect((await install(value, [], value.root)).code).toBe(0);
  expect(readlinkSync(path)).toBe(join(value.agents, "playbook/bin/renga"));

  rmSync(path);
  writeFileSync(path, "personal\n");
  const kept = await install(value, [], value.root);

  expect(kept.code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe("personal\n");
  expect(kept.stdout).toContain(
    `skip   cli (${path} is not a link to a renga CLI, left in place)\n`,
  );
});

test("install links the CLI to an absolute store under a relative AGENTS_DIR", async () => {
  const value = await fixture();
  value.env.AGENTS_DIR = relative(dirname(value.root), value.agents);

  const result = await install(value, [], value.root);
  const path = join(value.home, ".local/bin/renga");

  expect(result.code).toBe(0);
  expect(readlinkSync(path).startsWith("/")).toBe(true);
  expect(realpathSync(path)).toBe(realpathSync(join(value.agents, "playbook/bin/renga")));
});

test("an unreadable ~/.local/bin skips the CLI link and finishes the install", async () => {
  const value = await fixture();
  const directory = join(value.home, ".local/bin");
  mkdirSync(directory, { recursive: true });
  chmodSync(directory, 0o000);

  try {
    const result = await install(value, [], value.root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`skip   cli (${join(directory, "renga")} could not be linked:`);

    expect(result.stdout).toContain("linked into");
  } finally {
    chmodSync(directory, 0o755);
  }
});

test("an install over the former name moves its config, hooks, rules and link", async () => {
  const value = await fixture();
  const env = { ...value.env };
  delete env.RENGA_CONF;

  const installed = { ...value, env };
  const conf = join(value.home, ".agents/renga.conf");
  const formerConf = join(value.home, ".agents/skills.conf");
  mkdirSync(dirname(formerConf), { recursive: true });
  writeFileSync(formerConf, "DELIVERY=prs\nAGENT_RULES=deny\nAGENT_RULES_SKILLS_CLI=off\n");

  const settings = join(value.claude, "settings.json");
  writeFileSync(
    settings,
    JSON.stringify({
      hooks: Object.fromEntries(
        hookTable.map((row) => [
          row.event,
          [
            {
              ...(row.matcher ? { matcher: row.matcher.claude } : {}),
              hooks: [{ type: "command", command: formerCommandFor(row.target, value.agents) }],
            },
          ],
        ]),
      ),
      permissions: { deny: ["Edit(~/.agents/skills.conf)"] },
    }),
  );

  const bin = join(value.home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(join(value.agents, "playbook/bin/skills"), join(bin, "skills"));

  const rules = join(value.codex, "rules");
  mkdirSync(rules, { recursive: true });
  writeFileSync(
    join(rules, "skills.rules"),
    `# Written by skills install. Edits are replaced on the next run.\n`,
  );

  const codexHooks = join(value.codex, "hooks.json");
  const trusted = JSON.stringify({
    hooks: Object.fromEntries(
      hookTable.map((row) => [
        row.event,
        [
          {
            ...(row.matcher ? { matcher: row.matcher.codex } : {}),
            hooks: [{ type: "command", command: formerCommandFor(row.target, value.agents) }],
          },
        ],
      ]),
    ),
  });

  writeFileSync(codexHooks, trusted);

  const first = await install(installed, [], value.root);
  const written = JSON.parse(readFileSync(settings, "utf8"));

  expect(readFileSync(codexHooks, "utf8")).toBe(trusted);
  expect(first.stdout).not.toContain("codex  replace");
  expect(first.stdout).not.toContain("codex  add");

  expect(first.code).toBe(0);
  expect(first.stdout).toContain(`moved  ${formerConf} to ${conf}\n`);
  expect(existsSync(formerConf)).toBe(false);
  expect(readFileSync(conf, "utf8")).toContain("AGENT_RULES_RENGA_CLI=off\n");
  expect(readFileSync(conf, "utf8")).not.toContain("SKILLS");

  for (const row of hookTable) {
    const commands = written.hooks[row.event].flatMap((group: { hooks: { command: string }[] }) =>
      group.hooks.map((hook) => hook.command),
    );

    expect(commands).toEqual([commandFor(row.target, "~/.agents/skills")]);
    expect(first.stdout).toContain(`claude replace ${row.event} `);
  }

  expect(written.permissions.deny).toContain("Edit(~/.agents/renga.conf)");
  expect(written.permissions.deny).not.toContain("Edit(~/.agents/skills.conf)");

  expect(first.stdout).toContain(`unlink ${join(bin, "skills")}\n`);
  expect(lstatSync(join(bin, "skills"), { throwIfNoEntry: false })).toBeUndefined();
  expect(readlinkSync(join(bin, "renga"))).toBe(join(value.agents, "playbook/bin/renga"));

  expect(first.stdout).toContain(
    `moved  ${join(rules, "skills.rules")} to ${join(rules, "renga.rules")}\n`,
  );

  expect(existsSync(join(rules, "skills.rules"))).toBe(false);
  expect(readFileSync(join(rules, "renga.rules"), "utf8").split("\n")[0]).toBe(rulesHeader);

  const second = await install(installed, [], value.root);

  expect(second.code).toBe(0);
  expect(second.stdout).not.toContain("moved  ");
  expect(second.stdout).not.toContain("claude replace");
  expect(second.stdout).not.toContain("unlink ");
});

test("a rule spelled for the checkout's former path is respelled for its new one", async () => {
  const value = await fixture();
  const former = "/elsewhere/renga";
  const rule = (checkout: string) => `Bash(${checkout}/install.sh *)`;
  const path = join(value.claude, "settings.json");

  mkdirSync(join(value.home, "Plans"));
  writeFileSync(
    join(value.home, "Plans/relocations.tsv"),
    `${former}\t${realpathSync(dirname(value.root))}\t1\n`,
  );

  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");
  writeFileSync(path, `${JSON.stringify({ permissions: { deny: [rule(former)] } })}\n`);

  const result = await install(value, [], value.root);
  const { deny } = JSON.parse(readFileSync(path, "utf8")).permissions;

  expect(result.code).toBe(0);
  expect(deny).not.toContain(rule(former));
  expect(deny.filter((text: string) => text.endsWith("/install.sh *)"))).not.toEqual([]);
});

test("a rule for a former path another folder now holds stays", async () => {
  const value = await fixture();
  const former = join(value.home, "reused");
  const rule = `Bash(${former}/install.sh *)`;
  const path = join(value.claude, "settings.json");

  mkdirSync(former);
  mkdirSync(join(value.home, "Plans"));
  writeFileSync(
    join(value.home, "Plans/relocations.tsv"),
    `${former}\t${realpathSync(dirname(value.root))}\t1\n`,
  );

  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");
  writeFileSync(path, `${JSON.stringify({ permissions: { deny: [rule] } })}\n`);

  const result = await install(value, [], value.root);

  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8")).permissions.deny).toContain(rule);
});
