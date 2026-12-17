import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { extensionVerdict } from "../delivery.ts";
import { shellQuote } from "../shell.ts";
import { claudeBlock } from "./hook-table.ts";
import { ruleLabel } from "./interactive.ts";
import { hubReport } from "./hub.ts";
import {
  expandEntry,
  readRuleGroups,
  type Cell,
  type Placeholder,
  type RuleGroup,
} from "../deny-set.ts";
import {
  installerEnvironment,
  removeTemporary,
  runCommand,
  suiteEnvironment,
} from "../test/process.ts";
import { startHubFixture } from "../test/hub-fixture.ts";

const repo = resolve(import.meta.dir, "../../../..");
const cli = join(repo, "packages/cli/src/cli.ts");
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) await removeTemporary(directory);
});

function fixture(claude = true) {
  const home = mkdtempSync(join(tmpdir(), "renga-install-tty-"));
  directories.push(home);

  const conf = join(home, ".agents/renga.conf");
  const agents = join(home, ".agents/skills");
  const tools = join(home, "tools");
  mkdirSync(tools);

  symlinkSync(process.execPath, join(tools, "bun"));
  writeFileSync(join(tools, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(
    join(tools, "tailscale"),
    `#!/bin/sh\n/bin/cat '${join(import.meta.dir, "fixture/tailscale-status.json")}'\n`,
    { mode: 0o755 },
  );

  const env = installerEnvironment({
    PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    AGENTS_DIR: agents,
    RENGA_CONF: conf,
    CLAUDE_HOME: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    EXTRA_DIRS: join(home, "missing"),
    TERM: "xterm-256color",
  });

  if (claude) mkdirSync(join(home, ".claude"));

  return { home, conf, agents, env };
}

function screen(stdout: string): string {
  return Bun.stripANSI(stdout).replaceAll(/[\s│]+/g, " ");
}

function pickGreptile(checkout = repo): string {
  const skills = join(checkout, "skills");
  const optional = readdirSync(skills)
    .filter((name) => ["none", "prs"].includes(extensionVerdict(join(skills, name, "SKILL.md"))))
    .sort();

  expect(optional).toContain("greptile");
  return `${"\u001b[B".repeat(optional.indexOf("greptile"))} \r`;
}

function snapshot(home: string): Record<string, Buffer | string> {
  const entries: Record<string, Buffer | string> = {};
  const visit = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const stats = lstatSync(path);
      if (stats.isSymbolicLink()) entries[path] = readlinkSync(path);
      else if (stats.isDirectory()) {
        entries[path] = "directory";
        visit(path);
      } else entries[path] = readFileSync(path);
    }
  };

  for (const name of [".agents", ".claude", ".codex"])
    if (existsSync(join(home, name))) visit(join(home, name));

  return entries;
}

function placeholders(value: ReturnType<typeof fixture>): Record<Placeholder, string> {
  return {
    claude: join(value.home, ".claude"),
    agents: value.agents,
    conf: value.conf,
    codex: join(value.home, ".codex"),
    checkout: repo,
  };
}

function rendered(value: ReturnType<typeof fixture>, group: RuleGroup): string[] {
  return group.entries.flatMap((entry) => expandEntry(entry, placeholders(value), value.home));
}

function guardrails(
  value: ReturnType<typeof fixture>,
  mode: "prs" | "hands-off",
  cells: readonly Cell[] = ["deny", "deny-until-guard"],
): string[] {
  return readRuleGroups(join(repo, "skills"))
    .filter((group) => group.kind !== "retired" && cells.includes(group.cells[mode]))
    .flatMap((group) => rendered(value, group));
}

function terminal(
  value: ReturnType<typeof fixture>,
  args: readonly string[] = ["--advanced"],
  inputNull = false,
  entry = cli,
  cols = 400,
) {
  const command = entry.endsWith(".sh")
    ? [entry, ...args]
    : [process.execPath, "--no-env-file", entry, "install", ...args];

  const argv = inputNull
    ? ["/bin/sh", "-c", `exec ${command.map(shellQuote).join(" ")} </dev/null`]
    : command;

  const responses = new Map<string, { keys: string; before?: () => void; delay?: number }>();
  responses.set("How should Renga handle updates?", { keys: "\r" });
  responses.set("Which agents can help with tasks?", { keys: "\r" });

  for (const provider of ["Claude", "Codex", "OpenCode", "Antigravity"])
    responses.set("Models available through " + provider, { keys: "\r" });

  responses.set("OpenCode selection", { keys: "\r" });
  responses.set("Save these choices?", { keys: "\r" });
  responses.set("Which extras do you want?", { keys: "\r" });

  const answered = new Set<string>();
  let output = "";
  const pty = new Bun.Terminal({
    cols,
    rows: 40,
    data(term, bytes) {
      output += new TextDecoder().decode(bytes);

      for (const [prompt, { keys, before, delay = 0 }] of responses) {
        if (!output.includes(prompt) || answered.has(prompt)) continue;

        answered.add(prompt);
        setTimeout(() => {
          if (!term.closed) {
            before?.();
            term.write(keys);
          }
        }, delay);
      }
    },
  });

  const child = Bun.spawn(argv, { cwd: repo, env: value.env, terminal: pty });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
    pty.close();
  }, 15_000);

  const result = (async () => {
    const code = await child.exited;
    clearTimeout(timer);
    await Bun.sleep(25);
    pty.close();

    return { code, stdout: output, timedOut };
  })();

  return {
    result,
    answer: (prompt: string, keys: string, before?: () => void, delay?: number) => {
      responses.set(prompt, { keys, before, delay });
    },
  };
}

function opencodeCatalog(value: ReturnType<typeof fixture>, body?: string) {
  const bin = join(value.home, "bin");
  mkdirSync(bin);
  const path = join(bin, "opencode");
  writeFileSync(
    path,
    `#!/bin/sh\n${
      body ??
      `case "$*" in
models) printf 'vendor/first\\nother/second\\nother/plain\\n' ;;
'api model.list') printf '%s\\n' '{"data":[{"providerID":"vendor","id":"first","variants":[{"id":"low"},{"id":"high"}]},{"providerID":"other","id":"second","variants":[{"id":"medium"},{"id":"max"}]},{"providerID":"other","id":"plain","variants":[]},{"providerID":"private","id":"hidden","variants":[]}]}' ;;
*) exit 1 ;;
esac`
    }\n`,
  );

  chmodSync(path, 0o755);
  value.env.PATH = `${bin}:${value.env.PATH}`;
  return path;
}

async function arms(value: ReturnType<typeof fixture>) {
  return runCommand([process.execPath, "--no-env-file", cli, "arms"], {
    cwd: repo,
    env: value.env,
  });
}

test("PTY OpenCode tier picks save, rerun preselects them, and unticking removes them", async () => {
  const value = fixture(false);
  opencodeCatalog(value);

  const running = terminal(value);
  for (const [prompt, keys] of [
    ["Who should publish your changes?", "\r"],
    ["Which agents can help with tasks?", "\u001b[B\u001b[B \r"],
    ["OpenCode selection", "\u001b[B\r"],
    ["OpenCode sol model", "\u001b[B\r"],
    ["OpenCode sol variant", "\u001b[A\r"],
    ["OpenCode terra model", "\u001b[B\r"],
    ["OpenCode terra variant", "\u001b[A\r"],
    ["OpenCode luna model", "\u001b[B\u001b[B\r"],
    ["OpenCode luna variant", "\u001b[B\r"],
    ["OpenCode astra model", "\u001b[B\r"],
    ["OpenCode astra variant", "\u001b[B\r"],
  ] as const)
    running.answer(prompt, keys);

  const result = await running.result;
  expect({
    code: result.code,
    timedOut: result.timedOut,
    failure: result.code ? screen(result.stdout) : "",
  }).toEqual({ code: 0, timedOut: false, failure: "" });

  const tiers =
    "luna=other/second#medium terra=vendor/first#high sol=other/second#max astra=vendor/first#low";

  const saved = readFileSync(value.conf, "utf8");
  expect(saved).toContain(`ARMS_ROSTER=claude codex opencode ${tiers}\n`);

  for (const model of ["vendor/first", "other/second", "other/plain"])
    expect(screen(result.stdout)).toContain(model);

  for (const variant of ["low", "high", "medium", "max"])
    expect(screen(result.stdout)).toContain(variant);

  expect(result.stdout).not.toContain("private/hidden");
  expect((await arms(value)).stdout).toContain(`opencode cli=yes ${tiers}\n`);

  const rerun = terminal(value);
  rerun.answer("Who should publish your changes?", "\r");

  const kept = await rerun.result;
  expect({ code: kept.code, timedOut: kept.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(kept.stdout).toContain("OpenCode pinned");
  expect(kept.stdout).not.toContain("OpenCode sol model");
  expect(readFileSync(value.conf, "utf8")).toBe(saved);

  const untick = terminal(value);
  untick.answer("Who should publish your changes?", "\r");
  untick.answer("Which agents can help with tasks?", "\u001b[B\u001b[B \r");
  const removed = await untick.result;

  expect({ code: removed.code, timedOut: removed.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(removed.stdout).not.toContain("OpenCode sol model");
  expect(readFileSync(value.conf, "utf8")).toContain("ARMS_ROSTER=claude codex\n");
  expect((await arms(value)).stdout).not.toContain("opencode");
}, 60_000);

test("PTY renga.conf edit made during a prompt survives", async () => {
  const value = fixture(false);
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=hands-off\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\u001b[B\r", () =>
    appendFileSync(value.conf, "PLANS_DISPOSABLE=1\n"),
  );

  const result = await running.result;
  expect({
    code: result.code,
    timedOut: result.timedOut,
    failure: result.code ? screen(result.stdout) : "",
  }).toEqual({ code: 0, timedOut: false, failure: "" });

  const saved = readFileSync(value.conf, "utf8");
  expect(saved).toContain("DELIVERY=prs\n");
  expect(saved).toContain("PLANS_DISPOSABLE=1\n");
}, 30_000);

test("PTY defaults exclude a detected OpenCode and show both automatic families", async () => {
  const value = fixture(false);
  opencodeCatalog(value, "exit 1");
  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  const result = await running.result;

  expect(result.code).toBe(0);
  expect(screen(result.stdout)).toContain("Claude (claude)");
  expect(screen(result.stdout)).toContain("Codex (gpt)");
  expect(result.stdout).not.toContain("OpenCode selection");

  expect(readFileSync(value.conf, "utf8")).not.toContain("ARMS_ROSTER");
  expect((await arms(value)).stdout).toBe("claude cli=no\ncodex cli=no\nimplementation=lead\n");
}, 30_000);

test("PTY automatic grants preview, cancel, save and rerun without a catalog", async () => {
  const value = fixture(false);
  const marker = join(value.home, "launched");
  opencodeCatalog(value, "touch " + shellQuote(marker) + "\nexit 1");
  const down = "\u001b[B";
  const row = "ARMS_ROSTER=opencode:gpt antigravity:gemini";

  for (const confirm of [false, true]) {
    const running = terminal(value);

    running.answer("Who should publish your changes?", "\r");
    running.answer("Which agents can help with tasks?", " " + (down + " ").repeat(3) + "\r");
    running.answer("Models available through OpenCode", down + " \r");
    running.answer("Models available through Antigravity", down.repeat(2) + " \r");
    running.answer("Save these choices?", confirm ? "\r" : "n\r");

    const result = await running.result;
    expect(result.code).toBe(confirm ? 0 : 1);
    expect(screen(result.stdout)).toContain(
      "Share tasks with OpenCode (gpt), Antigravity (gemini)",
    );

    expect(result.stdout).not.toMatch(/sol model|variant|effort/i);
    expect(existsSync(value.conf)).toBe(confirm);
  }

  const saved = readFileSync(value.conf, "utf8");
  expect(saved).toContain(row + "\n");
  expect((await arms(value)).stdout).toBe(
    "grant=opencode:gpt\ngrant=antigravity:gemini\nimplementation=lead\n",
  );

  const rerun = terminal(value);
  rerun.answer("Who should publish your changes?", "\r");
  expect((await rerun.result).code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toBe(saved);
  expect(existsSync(marker)).toBe(false);

  const narrow = terminal(value);
  narrow.answer("Who should publish your changes?", "\r");
  narrow.answer("Which agents can help with tasks?", down.repeat(3) + " \r");
  expect((await narrow.result).code).toBe(0);
  expect((await arms(value)).stdout).toBe("grant=opencode:gpt\nimplementation=lead\n");
}, 60_000);

test.each([
  "",
  "codex:future",
  "codex:gpt,claude opencode:future",
  "opencode sol=vendor/main#high",
])(
  "PTY rerun preserves %j without a local CLI or an implicit default",
  async (roster) => {
    const value = fixture(false);
    mkdirSync(dirname(value.conf));
    const row = "ARMS_ROSTER=" + roster + "\n";
    writeFileSync(value.conf, row);

    const running = terminal(value);
    running.answer("Who should publish your changes?", "\r");
    const result = await running.result;

    expect(result.code).toBe(0);
    expect(readFileSync(value.conf, "utf8")).toContain(row);
    if (roster.includes("future")) expect(result.stdout).toContain("this version");
    if (!roster || roster === "codex:future")
      expect((await arms(value)).stdout).toBe("implementation=lead\n");

    if (roster.includes("sol="))
      expect((await arms(value)).stdout).toContain("opencode cli=no sol=vendor/main#high");
  },
  30_000,
);

test.each(["opencode:gpt", "opencode sol=vendor/main#high"])(
  "PTY failed pin lookup preserves %s and authorizes no substitute",
  async (roster) => {
    const value = fixture(false);
    opencodeCatalog(value, "exit 1");
    mkdirSync(dirname(value.conf));
    const saved = "ARMS_ROSTER=" + roster + "\n";
    writeFileSync(value.conf, saved);

    const running = terminal(value);
    running.answer("Who should publish your changes?", "\r");
    running.answer("OpenCode selection", "\u001b[A\r");

    const result = await running.result;
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("opencode models failed");
    expect(readFileSync(value.conf, "utf8")).toBe(saved);
  },
  30_000,
);

test("PTY a revocation made during preview wins over the earlier prompt", async () => {
  const value = fixture(false);
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "ARMS_ROSTER=claude codex\n");
  const revoked = "ARMS_ROSTER=\n";

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which agents can help with tasks?", " \r");
  running.answer("Save these choices?", "\r", () => writeFileSync(value.conf, revoked));

  const result = await running.result;
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("ARMS_ROSTER changed");
  expect(readFileSync(value.conf, "utf8")).toBe(revoked);
}, 30_000);

test("PTY removing the last provider saves an empty roster", async () => {
  const value = fixture(false);
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "ARMS_ROSTER=claude\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which agents can help with tasks?", " \r");

  const result = await running.result;
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Keep tasks with the current agent");
  expect(readFileSync(value.conf, "utf8")).toContain("ARMS_ROSTER=\n");
  expect((await arms(value)).stdout).toBe("implementation=lead\n");
}, 30_000);

test("PTY editing pins never substitutes a missing model, variant or automatic effort", async () => {
  const value = fixture(false);
  opencodeCatalog(value);
  mkdirSync(dirname(value.conf));
  const saved = "ARMS_ROSTER=opencode luna=vendor/first terra=gone/old sol=other/second#gone\n";
  writeFileSync(value.conf, saved);

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("OpenCode selection", "\u001b[A\r");

  for (const tier of ["sol", "terra", "luna", "astra"]) {
    running.answer("OpenCode " + tier + " model", "\r");
    running.answer("OpenCode " + tier + " variant", "\r");
  }

  const result = await running.result;
  expect(result.code).toBe(0);
  expect(screen(result.stdout)).toContain("gone/old (saved, unavailable)");
  expect(screen(result.stdout)).toContain("gone (saved, unavailable)");
  expect(readFileSync(value.conf, "utf8")).toContain(saved);
}, 30_000);

test("PTY setup installs all three agents with Enter and leaves advanced settings off", async () => {
  const value = fixture(false);
  const running = terminal(value, [], false, cli, 80);
  running.answer("Which agents should get Renga?", "d");
  running.answer("Add planning tools and remember your selection.", "\r");

  const result = await running.result;
  const output = screen(result.stdout);

  expect(result.code, output).toBe(0);
  expect(output).toContain("[x] Codex [x] Claude Code [x] OpenCode");
  expect(output).toContain("D to show changes");
  expect(output).toContain("Renga is installed.");
  expect(output).not.toMatch(
    /~\/|\.json|PATH|hook[s]? updated|dash:|gh exited|linked|hands-off|renga.conf/,
  );

  expect(output).not.toContain(value.home);
  expect(output).not.toContain("Who should publish your changes?");

  expect(output).toContain(
    "Codex Start a new chat and type /hooks. Review Renga's checks and approve the ones you trust.",
  );

  expect(output).toContain("Claude Code Start a new chat.");
  expect(output).toContain("OpenCode Close and reopen OpenCode.");

  const again = terminal(value, [], false, cli, 80);
  again.answer("Which agents should get Renga?", "\r");
  const rerun = await again.result;
  expect(rerun.code).toBe(0);
  expect(screen(rerun.stdout).split("Setting up Renga...").at(-1)?.trim()).toBe(
    "Renga is already set up.",
  );

  const conf = readFileSync(value.conf, "utf8");
  expect(conf).toContain("INSTALL_AGENTS=codex,claude,opencode\n");
  expect(conf).toContain("DELIVERY=hands-off\n");

  expect(conf).toContain("AUTO_UPDATE=off\n");
  expect(conf).toContain("ARMS_ROSTER=\n");
  expect(conf).toContain("AGENT_RULES=off\n");

  for (const path of [
    ".claude/settings.json",
    ".codex/hooks.json",
    ".config/opencode/plugins/renga.ts",
  ])
    expect(existsSync(join(value.home, path))).toBe(true);
}, 30_000);

test("PTY an unreadable agent gets help instead of a success message or a settings dump", async () => {
  const value = fixture(false);
  const dir = join(value.home, ".codex");
  mkdirSync(dir);
  const path = join(dir, "hooks.json");
  writeFileSync(path, "{broken");

  mkdirSync(join(value.home, ".claude"));
  writeFileSync(join(value.home, ".claude/settings.json"), "{bad");
  const result = await terminal(value, ["--agents", "codex,claude"], true).result;
  const output = screen(result.stdout);
  expect(result.code).toBe(0);

  expect(output).toContain("Setup needs attention.");
  expect(output).toContain("couldn't read your Codex settings");
  expect(output).toContain("getting-started#setup-help");
  expect(output).toContain("couldn't read your Claude Code settings");
  expect(output).not.toMatch(
    /~\/|JSON|hooks|OpenCode|up to date|Renga is installed|Start a new chat/,
  );

  const verbose = terminal(value, ["--verbose"]);
  verbose.answer("Which agents should get Renga?", "d");
  verbose.answer("Four hooks in", "\r");
  const details = await verbose.result;

  expect(details.code).toBe(0);
  expect(screen(details.stdout)).toContain("~/.codex/hooks.json");
  expect(screen(details.stdout)).toContain("invalid JSON");
  expect(screen(details.stdout)).toContain("PreToolUse");
  expect(readFileSync(path, "utf8")).toBe("{broken");
}, 30_000);

test("PTY Space changes the saved selection, never the personal settings", async () => {
  const value = fixture();
  mkdirSync(dirname(value.conf));
  const settings = "DELIVERY=prs\nWITH=greptile\nAUTO_UPDATE=on\nARMS_ROSTER=codex\n";
  writeFileSync(value.conf, settings);

  const running = terminal(value, []);
  running.answer("Which agents should get Renga?", "\u001b[B \r");
  const result = await running.result;

  expect(result.code, result.stdout).toBe(0);
  expect(screen(result.stdout)).toContain("still allow commits and pull requests");
  expect(readFileSync(value.conf, "utf8")).toBe(settings + "INSTALL_AGENTS=codex,opencode\n");
  expect(readdirSync(join(value.home, ".claude"))).toEqual([]);

  const rerun = terminal(value, ["--verbose"]);
  rerun.answer("Which agents should get Renga?", "\r");
  const again = await rerun.result;

  expect(again.code, again.stdout).toBe(0);
  expect(screen(again.stdout)).toContain("[x] Codex [ ] Claude Code [x] OpenCode");
  expect(readdirSync(join(value.home, ".claude"))).toEqual([]);
}, 30_000);

test("PTY existing checkout without a saved list starts with the agents it found", async () => {
  const value = fixture();
  expect((await terminal(value, [], true).result).code).toBe(0);

  const running = terminal(value, []);
  running.answer("Which agents should get Renga?", "\r");
  const result = await running.result;

  expect(result.code, result.stdout).toBe(0);
  expect(screen(result.stdout)).toContain("[ ] Codex [x] Claude Code [ ] OpenCode");
  expect(readFileSync(value.conf, "utf8")).toContain("INSTALL_AGENTS=claude\n");
  expect(existsSync(join(value.home, ".codex"))).toBe(false);
}, 30_000);

test("PTY setup refuses settings that changed while the picker was open", async () => {
  const value = fixture(false);
  const running = terminal(value, []);
  const settings = "DELIVERY=prs\nINSTALL_AGENTS=claude\n";
  running.answer("Which agents should get Renga?", "\r", () => {
    mkdirSync(dirname(value.conf));
    writeFileSync(value.conf, settings);
  });

  const result = await running.result;
  expect(result.code).toBe(1);
  expect(screen(result.stdout)).toContain("settings changed during setup");
  expect(readFileSync(value.conf, "utf8")).toBe(settings);
  expect(existsSync(value.agents)).toBe(false);
}, 30_000);

test("PTY empty setup cannot install and Esc leaves the home unchanged", async () => {
  const value = fixture(false);
  const before = snapshot(value.home);

  const running = terminal(value, []);
  running.answer("Which agents should get Renga?", "a\r");
  running.answer("Select at least one agent", "\u001b");
  const result = await running.result;

  expect(result.code, result.stdout).toBe(1);
  expect(screen(result.stdout)).toContain("Setup canceled");
  expect(snapshot(value.home)).toEqual(before);
}, 30_000);

test("PTY prs and greptile match --with prs --with greptile byte for byte", async () => {
  const human = fixture(false);
  const flags = fixture(false);

  const running = terminal(human);
  running.answer("Who should publish your changes?", "\u001b[B\r");
  running.answer("Which extras do you want?", pickGreptile());
  const result = await running.result;
  const noninteractive = await runCommand(
    [join(repo, "install.sh"), "--with", "prs", "--with", "greptile", "--auto-update", "notify"],
    { cwd: repo, env: flags.env },
  );

  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Who should publish your changes?");
  expect(result.stdout).toContain("Which extras do you want?");

  expect(noninteractive.code).toBe(0);
  expect(readFileSync(human.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=greptile\nAUTO_UPDATE=notify\n",
  );

  expect(readFileSync(human.conf)).toEqual(readFileSync(flags.conf));
}, 30_000);

test.each(["stdin from /dev/null", "CI=1", "CI empty", "any flag"])(
  "PTY %s never prompts",
  async (kind) => {
    const value = fixture();
    if (kind === "CI=1") value.env.CI = "1";
    if (kind === "CI empty") value.env.CI = "";
    const running = terminal(
      value,
      kind === "any flag" ? ["--without", "prs"] : [],
      kind === "stdin from /dev/null",
    );

    const result = await running.result;

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("Who should publish your changes?");
    expect(result.stdout).not.toContain("Which extras do you want?");
    expect(result.stdout).not.toContain("How should agents handle risky actions?");

    expect(existsSync(value.agents)).toBe(true);
    expect(existsSync(value.conf)).toBe(false);
  },
  30_000,
);

test.each([false, true])(
  "PTY --verbose %j still prompts before the summary",
  async (verbose) => {
    const value = fixture(false);
    const running = terminal(value, verbose ? ["--advanced", "--verbose"] : ["--advanced"]);
    running.answer("Who should publish your changes?", "\r");
    running.answer("Which extras do you want?", "\r");

    const result = await running.result;
    const output = screen(result.stdout);

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(output.indexOf("Who should publish your changes?")).toBeGreaterThan(-1);
    const summary = verbose ? "renga · hands-off mode" : "Renga is installed.";
    expect(output.indexOf(summary)).toBeGreaterThan(
      output.indexOf("Who should publish your changes?"),
    );

    if (verbose) {
      expect(output).toMatch(
        /renga · hands-off mode Config ~\/\.agents\/renga\.conf saved config ~\/\.agents\/renga\.conf Skills \d+ linked /,
      );

      expect(output).toContain("Claude Code not found, agents and hooks skipped");
    } else expect(output).not.toMatch(/~\/|PATH|linked/);

    expect(output.includes("skill playbook")).toBe(verbose);
  },
  30_000,
);

test.each([
  "Who should publish your changes?",
  "How should Renga handle updates?",
  "Which extras do you want?",
])(
  "PTY cancellation at %s writes nothing",
  async (prompt) => {
    const value = fixture();
    mkdirSync(dirname(value.conf));

    const saved = "# preserve me\nDELIVERY=prs\nWITH=greptile\n";
    writeFileSync(value.conf, saved);

    const running = terminal(value);
    if (prompt !== "Who should publish your changes?")
      running.answer("Who should publish your changes?", "\r");

    running.answer(prompt, "\u0003");
    const result = await running.result;

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(readFileSync(value.conf, "utf8")).toBe(saved);
    expect(existsSync(value.agents)).toBe(false);
  },
  30_000,
);

test("PTY auto update preselects notify when unset and saves the pick", async () => {
  const value = fixture(false);
  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(screen(result.stdout)).toContain(
    "Install updates and run new code automatically without asking",
  );

  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=hands-off\nWITH=\nAUTO_UPDATE=notify\n");

  const off = terminal(value);
  off.answer("Who should publish your changes?", "\r");
  off.answer("How should Renga handle updates?", "\u001b[A\r");
  const picked = await off.result;

  expect({ code: picked.code, timedOut: picked.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=hands-off\nWITH=\nAUTO_UPDATE=off\n");
}, 30_000);

test.each(["on", "sometimes"])(
  "PTY saved AUTO_UPDATE=%s sets the initial auto update choice",
  async (saved) => {
    const value = fixture(false);
    mkdirSync(dirname(value.conf));
    const content = `# keep\nDELIVERY=hands-off\nWITH=\nAUTO_UPDATE=${saved}\n`;
    writeFileSync(value.conf, content);

    const running = terminal(value);
    running.answer("Who should publish your changes?", "\r");
    const result = await running.result;

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(result.stdout).not.toContain("AUTO_UPDATE");
    expect(readFileSync(value.conf, "utf8")).toBe(
      saved === "on" ? content : content.replace("sometimes", "notify"),
    );
  },
  30_000,
);

test("PTY saved WITH=prs keeps prs mode and matches the flag path", async () => {
  const saved = "DELIVERY=prs\nWITH=prs greptile\n";
  const value = fixture(false);
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, saved);

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  const result = await running.result;

  const flagged = fixture(false);
  mkdirSync(dirname(flagged.conf));
  writeFileSync(flagged.conf, saved);
  const flags = await runCommand(
    [
      process.execPath,
      "--no-env-file",
      cli,
      "install",
      "--with",
      "prs",
      "--with",
      "greptile",
      "--auto-update",
      "notify",
    ],
    { cwd: repo, env: flagged.env },
  );

  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(0);
  expect(flags.code).toBe(0);
  expect(readFileSync(value.conf, "utf8")).toStartWith("DELIVERY=prs\n");
  expect(readFileSync(value.conf, "utf8")).toBe(readFileSync(flagged.conf, "utf8"));
}, 30_000);

test("PTY malformed config fails like flags before prompting", async () => {
  const value = fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=invalid\n");
  const running = terminal(value);
  const result = await running.result;
  const flags = await runCommand(
    [process.execPath, "--no-env-file", cli, "install", "--with", "prs"],
    { cwd: repo, env: value.env },
  );

  expect(result.timedOut).toBe(false);
  expect(result.stdout).toContain(flags.stderr.trimEnd());
  expect(result.code).toBe(1);
  expect(result.stdout).not.toContain("Who should publish your changes?");

  expect(existsSync(value.agents)).toBe(false);
  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=invalid\n");
}, 30_000);

test("PTY saved defaults can switch to hands-off and clear prs reviewers", async () => {
  const value = fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=prs\nWITH=greptile\nGREPTILE_REREVIEWS=3\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\u001b[A\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\r");

  const result = await running.result;

  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(0);

  const optional = screen(result.stdout)
    .split("Which extras do you want?")[1]
    ?.split("Which agents can help with tasks?")[0];

  expect(optional).toContain("hub");
  expect(optional).not.toContain("greptile");
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=hands-off\nWITH=\nGREPTILE_REREVIEWS=3\nAGENT_RULES=deny\nAUTO_UPDATE=notify\n",
  );
}, 30_000);

test("PTY saved mode and selected reviewers are the initial prompt values", async () => {
  const value = fixture();
  mkdirSync(dirname(value.conf));

  const saved = "# my settings\nDELIVERY=prs\nWITH=greptile\nAGENT_RULES=off\n";
  writeFileSync(value.conf, saved);

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\r");

  const result = await running.result;

  expect(result.code).toBe(0);
  expect(result.timedOut).toBe(false);
  expect(readFileSync(value.conf, "utf8")).toBe(`${saved}AUTO_UPDATE=notify\n`);
}, 30_000);

test("PTY prs permits an empty optional selection", async () => {
  const value = fixture();

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\u001b[B\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\r");

  const result = await running.result;

  expect(result.code).toBe(0);
  expect(result.timedOut).toBe(false);
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\nAUTO_UPDATE=notify\n",
  );
}, 30_000);

test("PTY mode switches rewrite renga.rules after the confirm and reruns leave it identical", async () => {
  const value = fixture();
  const rules = join(value.home, ".codex/rules/renga.rules");

  mkdirSync(join(value.home, ".codex"));
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=prs\nAGENT_RULES=deny\n");

  await terminal(value, [], true).result;
  const prs = readFileSync(rules, "utf8");

  const handsOff = terminal(value);

  handsOff.answer("Who should publish your changes?", "\u001b[A\r");
  handsOff.answer("How should agents handle risky actions?", "\r");
  handsOff.answer("Changes to", "\r");

  const switched = await handsOff.result;
  const strengthened = readFileSync(rules, "utf8");
  const rerun = await terminal(value, [], true).result;

  expect(switched.code).toBe(0);
  expect(screen(switched.stdout)).toContain("Commit, push or open a PR (block)");
  expect(prs).not.toContain('"commit"');
  expect(strengthened).toContain('["git", ["commit", "push"]], decision = "forbidden"');

  expect(rerun.code).toBe(0);
  expect(readFileSync(rules, "utf8")).toBe(strengthened);

  const back = terminal(value);

  back.answer("Who should publish your changes?", "\u001b[B\r");
  back.answer("Which extras do you want?", "\r");
  back.answer("How should agents handle risky actions?", "\r");
  back.answer("Changes to", "\r");
  const weakened = await back.result;

  expect(weakened.code).toBe(0);
  expect(screen(weakened.stdout)).toContain(
    "Commit, push or open a PR (stop blocking, fewer restrictions)",
  );

  expect(readFileSync(rules, "utf8")).toBe(prs);

  const codex = Bun.which("codex");
  if (!codex) return;

  writeFileSync(join(value.home, "hands-off.rules"), strengthened);
  const check = Bun.spawnSync(
    [
      codex,
      "execpolicy",
      "check",
      "--rules",
      join(value.home, "hands-off.rules"),
      "--",
      "git",
      "push",
      "origin",
      "feat/x",
    ],
    { stdout: "pipe" },
  );

  expect(JSON.parse(check.stdout.toString()).decision).toBe("forbidden");
}, 60_000);

test("PTY prompts fit an 80 column terminal, show app names and echo a count", async () => {
  const value = fixture();
  const config = join(value.home, "opencode");
  mkdirSync(config);
  mkdirSync(join(value.home, ".codex"));
  value.env.OPENCODE_CONFIG_DIR = config;

  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=prs\nWITH=greptile coderabbit\nAGENT_RULES=deny\n");

  const running = terminal(value, ["--advanced"], false, cli, 80);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\u001b[B \r");

  const result = await running.result;
  const written = Bun.stripANSI(result.stdout.replaceAll(/\p{Cc}\[[\d;]*[A-HJK]/gu, "\n"));
  const prompts = written.slice(0, written.indexOf("Renga is installed."));
  const rows = prompts.split(/\r?\n/).filter(Boolean);

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(rows.filter((row) => Bun.stringWidth(row) > 80)).toEqual([]);
  expect(rows.filter((row) => !/^[│◆◇└├▲]/.test(row))).toEqual([]);

  expect(screen(written)).toContain("Codex Reopen Codex and type /hooks.");
  expect(prompts).not.toContain(value.home);
  expect(screen(prompts)).not.toMatch(/~\/|\.json|AGENT_RULES|ARMS_ROSTER|AUTO_UPDATE/);

  for (const heading of ["Codex permissions", "OpenCode permissions", "Renga settings"])
    expect(screen(prompts)).toContain(heading);

  const echo =
    /◇ Changes to Claude Code \(Esc cancels the whole install\) Permission choices also apply to other selected agents\. (\d+) of (\d+) changes $/.exec(
      screen(prompts),
    );

  expect(echo).not.toBeNull();
  expect(Number(echo?.[1]) + 1).toBe(Number(echo?.[2]));
}, 30_000);

test("PTY a Codex only machine gets the rules prompt and its rules file", async () => {
  const value = fixture(false);
  mkdirSync(join(value.home, ".codex"));

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Apply these changes?", "\r");
  const result = await running.result;

  expect(result.code).toBe(0);
  expect(result.timedOut).toBe(false);
  expect(screen(result.stdout)).toContain("Codex permissions Merge a PR (block)");
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\nAUTO_UPDATE=notify\n",
  );

  expect(readFileSync(join(value.home, ".codex/rules/renga.rules"), "utf8")).toContain(
    '["git", ["commit", "push"]], decision = "forbidden"',
  );
}, 30_000);

function sourceClone(value: ReturnType<typeof fixture>): string {
  const clone = join(value.home, "clone");
  mkdirSync(clone);

  for (const path of [
    "packages/cli/src",
    "packages/cli/package.json",
    "packages/core/src",
    "packages/core/package.json",
    "third-party/gitleaks",
    "skills",
    "agents",
    "install.sh",
    "package.json",
    "bun.lock",
    "bunfig.toml",
  ])
    cpSync(join(repo, path), join(clone, path), { recursive: true });

  return clone;
}

function installed(from: string, name: string): string {
  for (let directory = from; directory !== dirname(directory); directory = dirname(directory)) {
    const path = join(directory, "node_modules", name);
    if (existsSync(path)) return realpathSync(path);
  }

  throw new Error(`${name} is not installed above ${from}`);
}

function productionClosure(): Map<string, string> {
  const entries = new Map<string, string>();

  const visit = (directory: string) => {
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    for (const [name, range] of Object.entries<string>(manifest.dependencies ?? {})) {
      const source = installed(directory, name);
      if (range.startsWith("workspace:")) {
        visit(source);
        continue;
      }

      const { version } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
      const entry = `${name}@${version}@@@1`;
      if (entries.has(entry)) continue;

      entries.set(entry, source);
      visit(source);
    }
  };

  visit(join(repo, "packages/cli"));
  return entries;
}

function cacheEntries(cache: string): string[] {
  return readdirSync(cache)
    .flatMap((name) =>
      name.startsWith("@")
        ? readdirSync(join(cache, name)).map((scoped) => `${name}/${scoped}`)
        : [name],
    )
    .sort();
}

test("PTY source clone without Clack refuses and names install.sh", async () => {
  const value = fixture(false);
  const clone = sourceClone(value);

  const result = await terminal(value, [], false, join(clone, "packages/cli/src/cli.ts")).result;

  expect(result.timedOut).toBe(false);
  expect(result.code).not.toBe(0);
  expect(screen(result.stdout)).toContain(
    `the prompts need @clack, which is not installed in ${realpathSync(clone)}; run ./install.sh there`,
  );

  expect(result.stdout).not.toContain("bun install v");
  expect(existsSync(join(clone, "node_modules"))).toBe(false);
}, 30_000);

test("PTY install.sh in a source clone installs Clack before it prompts", async () => {
  const value = fixture(false);
  const clone = sourceClone(value);
  const cache = join(value.home, "cache");

  const closure = productionClosure();
  for (const [entry, source] of closure) {
    const target = join(cache, entry);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true, dereference: true });
  }

  const seeded = cacheEntries(cache);

  expect(seeded).toEqual([...closure.keys()].sort());

  value.env.BUN_INSTALL_CACHE_DIR = cache;
  value.env.TMPDIR = value.home;

  const running = terminal(value, ["--advanced"], false, join(clone, "install.sh"));
  running.answer("Who should publish your changes?", "\u001b[B\r");
  running.answer("Which extras do you want?", pickGreptile(clone));
  const result = await running.result;

  expect({ code: result.code, failure: result.code ? result.stdout : "" }).toEqual({
    code: 0,
    failure: "",
  });

  expect(result.timedOut).toBe(false);
  expect(existsSync(join(clone, "packages/cli/node_modules/@clack/prompts"))).toBe(true);
  expect(existsSync(join(clone, "node_modules/@clack"))).toBe(false);
  expect(cacheEntries(cache)).toEqual(seeded);
  expect(result.stdout).not.toMatch(/dash:|gh exited/);

  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=greptile\nAUTO_UPDATE=notify\n",
  );

  const script = join(clone, "install.sh");
  const quiet = await terminal(value, ["--agents=codex"], true, script).result;
  expect(quiet.code).toBe(0);
  expect(quiet.stdout).not.toMatch(/dash:|gh exited/);

  const verbose = await terminal(value, ["--agents=codex", "--verbose"], true, script).result;
  expect(verbose.code).toBe(0);
  expect(verbose.stdout).toContain("dash: no dashboard build");
}, 60_000);

test("PTY Ask writes only after confirmation and Customize saves one deny override", async () => {
  const value = fixture();
  const before = snapshot(value.home);
  let preview: ReturnType<typeof snapshot> | undefined;

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\u001b[B\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\u001b[B\r");
  running.answer("Changes to", "\r", () => {
    preview = snapshot(value.home);
  });

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(preview).toEqual(before);
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=ask\nAUTO_UPDATE=notify\n",
  );

  const path = join(value.home, ".claude/settings.json");

  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    ...JSON.parse(claudeBlock("~/.agents/skills")),
    permissions: {
      ask: guardrails(value, "prs", ["deny", "ask"]),
      allow: guardrails(value, "prs", ["allow"]),
    },
  });

  const output = screen(result.stdout);

  expect(output).toContain(
    "How should agents handle risky actions? (Esc cancels the whole install)",
  );

  expect(output).toContain("even when other prompts are off. Block if no one can answer");
  expect(output.indexOf("Which extras do you want?")).toBeLessThan(
    output.indexOf("How should agents handle risky actions?"),
  );

  const confirm = output.indexOf("Renga is installed.");

  expect(output).toContain("Changes to Claude Code");
  expect(output).not.toContain("settings.json");
  expect(output).not.toContain(path);
  expect(output.indexOf("Changes to Claude Code")).toBeLessThan(confirm);

  for (const group of readRuleGroups(join(repo, "skills"))) {
    if (group.kind !== "deny" || !["deny", "ask"].includes(group.cells.prs)) continue;

    const line = output.indexOf(`${ruleLabel(group)} (ask first)`);

    expect(line).toBeGreaterThan(-1);
    expect(line).toBeLessThan(confirm);
  }

  expect(output).not.toContain("Bash(gh pr merge:*)");

  const customized = terminal(value);
  customized.answer("Who should publish your changes?", "\r");
  customized.answer("Which extras do you want?", "\r");
  customized.answer("How should agents handle risky actions?", "\u001b[B\r");
  customized.answer("What should agents do by default?", "\r");

  for (const group of readRuleGroups(join(repo, "skills"))) {
    if (group.kind === "retired") continue;
    customized.answer(ruleLabel(group), group.id === "merge" ? "\u001b[A\r" : "\r");
  }

  customized.answer("Changes to", "\r");
  const second = await customized.result;

  expect({ code: second.code, timedOut: second.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=ask\nAGENT_RULES_MERGE=deny\nAUTO_UPDATE=notify\n",
  );

  expect(screen(second.stdout)).toContain("usual setting is no rule");
  const permissions = JSON.parse(readFileSync(path, "utf8")).permissions;
  const merge = readRuleGroups(join(repo, "skills")).find((group) => group.id === "merge")!.entries;

  expect(permissions.deny).toEqual(merge);
  expect(permissions.allow).toEqual(guardrails(value, "prs", ["allow"]));
  expect(permissions.ask).toEqual(
    guardrails(value, "prs", ["deny", "ask"]).filter((entry) => !merge.includes(entry)),
  );
}, 30_000);

test("PTY saved overrides preselect Customize and Deny previews every cleared key", async () => {
  const value = fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(
    value.conf,
    "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\nAGENT_RULES_MERGE=deny\nAGENT_RULES_UNKNOWN=off\nAGENT_RULES_SKILLS_CONF_WRITE=off\n",
  );

  const seeding = terminal(value, ["--with", "prs"]);
  seeding.answer("Changes to", "\r");

  const seed = await seeding.result;

  expect({ code: seed.code, timedOut: seed.timedOut }).toEqual({ code: 0, timedOut: false });
  const before = snapshot(value.home);
  let preview: ReturnType<typeof snapshot> | undefined;

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\u001b[A\u001b[A\r");
  running.answer("Apply these changes?", "\r", () => {
    preview = snapshot(value.home);
  });

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(preview).toEqual(before);
  const output = screen(result.stdout);
  for (const key of ["Merge a PR", "AGENT_RULES_UNKNOWN", "Write skills.conf"]) {
    expect(output).toContain(`Reset ${key}`);
    expect(output.indexOf(`Reset ${key}`)).toBeLessThan(output.indexOf("Apply these changes?"));
  }

  expect(output).not.toContain("What should agents do by default?");
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\nAUTO_UPDATE=notify\n",
  );
}, 30_000);

test("PTY Customize keeps a saved pin and confirms dropping its duplicate line", async () => {
  const value = fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(
    value.conf,
    "DELIVERY=prs\nWITH=\nAGENT_RULES=ask\nAGENT_RULES_MERGE=ask\nAGENT_RULES_MERGE=ask\n",
  );

  const seeding = terminal(value, ["--with", "prs"]);
  seeding.answer("Changes to", "\r");

  const seed = await seeding.result;

  expect({ code: seed.code, timedOut: seed.timedOut }).toEqual({ code: 0, timedOut: false });
  const before = snapshot(value.home);
  let preview: ReturnType<typeof snapshot> | undefined;

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("What should agents do by default?", "\r");

  for (const group of readRuleGroups(join(repo, "skills")))
    if (group.kind !== "retired") running.answer(ruleLabel(group), "\r");

  running.answer("Apply these changes?", "\r", () => {
    preview = snapshot(value.home);
  });

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(preview).toEqual(before);
  expect(screen(result.stdout)).toContain(
    "Renga settings Default for risky actions (ask first) Merge a PR (ask first)",
  );

  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=ask\nAGENT_RULES_MERGE=ask\nAUTO_UPDATE=notify\n",
  );
}, 30_000);

test.each(["level", "drift Esc", "drift Ctrl-C"])(
  "PTY cancel at %s preserves config, settings and every skill link",
  async (where) => {
    const value = fixture();
    mkdirSync(dirname(value.conf));
    writeFileSync(value.conf, "DELIVERY=prs\nWITH=greptile\nAGENT_RULES=deny\n");
    const seed = await runCommand(
      [process.execPath, "--no-env-file", cli, "install", "--with", "prs"],
      { cwd: repo, env: value.env },
    );

    expect(seed.code).toBe(0);
    const before = snapshot(value.home);

    const running = terminal(value);
    running.answer("Who should publish your changes?", "\r");
    running.answer("Which extras do you want?", "\r");
    running.answer(
      "How should agents handle risky actions?",
      where === "level" ? "\u001b" : "\u001b[B\r",
    );

    if (where !== "level")
      running.answer("Changes to", where === "drift Esc" ? "\u001b" : "\u0003");

    const result = await running.result;

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 1, timedOut: false });
    expect(snapshot(value.home)).toEqual(before);
    if (where !== "level") expect(screen(result.stdout)).toContain("fewer restrictions");
  },
  30_000,
);

test.each(["remove", "leave"])(
  "PTY Don't manage can %s owned entries even when already off",
  async (action) => {
    const value = fixture();
    mkdirSync(dirname(value.conf));
    writeFileSync(value.conf, "DELIVERY=prs\nWITH=\nAGENT_RULES=off\n");
    const path = join(value.home, ".claude/settings.json");
    const personal = {
      deny: ["Bash(personal *)"],
      ask: ["Read(~/private/**)"],
      allow: ["Bash(gh pr merge:*)"],
    };

    const settings =
      JSON.stringify({
        permissions: { ...personal, deny: [...personal.deny, ...guardrails(value, "hands-off")] },
      }) + "\n";

    writeFileSync(path, settings);

    const running = terminal(value);
    running.answer("Who should publish your changes?", "\r");
    running.answer("Which extras do you want?", "\r");
    running.answer("How should agents handle risky actions?", "\r");
    running.answer("Renga permissions in Claude Code", action === "remove" ? "\u001b[A\r" : "\r");

    if (action === "remove") running.answer("Apply these changes?", "\r");
    else running.answer("Changes to", "\r");

    const result = await running.result;

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(readFileSync(value.conf, "utf8")).toBe(
      "DELIVERY=prs\nWITH=\nAGENT_RULES=off\nAUTO_UPDATE=notify\n",
    );

    if (action === "remove")
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        ...JSON.parse(claudeBlock("~/.agents/skills")),
        permissions: personal,
      });
    else {
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        ...JSON.parse(settings),
        ...JSON.parse(claudeBlock("~/.agents/skills")),
      });

      expect(result.stdout).not.toContain("Apply these changes?");
    }
  },
  30_000,
);

test("PTY unticking a Claude hook saves its off key and does not propose it again", async () => {
  const value = fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=prs\nWITH=\nAGENT_RULES=off\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\u001b[B \r");

  const result = await running.result;
  const path = join(value.home, ".claude/settings.json");

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(readFileSync(value.conf, "utf8")).toContain("CLAUDE_HOOK_PRE_TOOL_USE=off\n");
  expect(screen(result.stdout)).toContain("Check commands before they run");
  expect(JSON.parse(readFileSync(path, "utf8")).hooks.PreToolUse).toBeUndefined();

  const rerun = terminal(value);
  rerun.answer("Who should publish your changes?", "\r");
  rerun.answer("Which extras do you want?", "\r");
  rerun.answer("How should agents handle risky actions?", "\r");
  const second = await rerun.result;

  expect({ code: second.code, timedOut: second.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(second.stdout).not.toContain("Changes to");
  expect(JSON.parse(readFileSync(path, "utf8")).hooks.PreToolUse).toBeUndefined();
}, 30_000);

test("PTY declining the Claude guard shows the replanned prs comment deny", async () => {
  const value = fixture();
  const path = await seeded(value, "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\n");
  const settings = JSON.parse(readFileSync(path, "utf8"));

  delete settings.hooks;
  settings.permissions.allow = guardrails(value, "prs", ["allow"]);
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\u001b[B \r");

  const result = await running.result;
  const output = screen(result.stdout);
  const written = JSON.parse(readFileSync(path, "utf8"));

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(output).toContain("Permissions with your checks turned off");
  expect(output).toContain(`${group("pr-comment").label} (block)`);
  expect(readFileSync(value.conf, "utf8")).toContain("CLAUDE_HOOK_PRE_TOOL_USE=off\n");

  expect(written.hooks.PreToolUse).toBeUndefined();
  expect(written.permissions.deny).toContain("Bash(gh pr comment:*)");
}, 30_000);

async function seeded(value: ReturnType<typeof fixture>, conf: string) {
  mkdirSync(dirname(value.conf), { recursive: true });
  writeFileSync(value.conf, conf);

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\r");

  const seed = await running.result;

  expect({ code: seed.code, timedOut: seed.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(readFileSync(value.conf, "utf8")).toBe(`${conf}AUTO_UPDATE=notify\n`);
  return join(value.home, ".claude/settings.json");
}

test.each([true, false])(
  "PTY arms-only changes join the preview and confirm %j",
  async (confirm) => {
    const value = fixture();
    await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
    const before = snapshot(value.home);
    let preview: ReturnType<typeof snapshot> | undefined;

    const running = terminal(value);
    running.answer("Who should publish your changes?", "\r");
    running.answer("Which agents can help with tasks?", " \r");
    running.answer("How should agents handle risky actions?", "\r");
    running.answer("Apply these changes?", confirm ? "\r" : "n\r", () => {
      preview = snapshot(value.home);
    });

    const result = await running.result;
    expect({ code: result.code, timedOut: result.timedOut }).toEqual({
      code: confirm ? 0 : 1,
      timedOut: false,
    });

    expect(preview).toEqual(before);
    expect(result.stdout).toContain("Share tasks with Codex (gpt)");
    expect(result.stdout).toContain("Apply these changes?");

    if (confirm) expect(readFileSync(value.conf, "utf8")).toContain("ARMS_ROSTER=codex\n");
    else expect(snapshot(value.home)).toEqual(before);
  },
  60_000,
);

test("PTY arms changes appear in the drift note before its confirm", async () => {
  const value = fixture();

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which agents can help with tasks?", " \r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\r");

  const result = await running.result;
  const output = screen(result.stdout);

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(output.indexOf("Share tasks with Codex (gpt)")).toBeGreaterThan(-1);
  expect(output.indexOf("Share tasks with Codex (gpt)")).toBeLessThan(output.indexOf("Changes to"));
  expect(readFileSync(value.conf, "utf8")).toContain("ARMS_ROSTER=codex\n");
}, 30_000);

test("PTY an auto update change appears in the drift note before its confirm", async () => {
  const value = fixture();
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "AUTO_UPDATE=off\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("How should Renga handle updates?", "\u001b[B\u001b[B\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\r");

  const result = await running.result;
  const output = screen(result.stdout);

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(
    output.indexOf("Install updates and run new code automatically without asking"),
  ).toBeGreaterThan(-1);

  expect(
    output.indexOf("Install updates and run new code automatically without asking"),
  ).toBeLessThan(output.indexOf("Changes to"));

  expect(readFileSync(value.conf, "utf8")).toBe(
    "AUTO_UPDATE=on\nDELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n",
  );
}, 30_000);

test("PTY an auto update change alone is previewed and confirmed", async () => {
  const value = fixture();
  await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("How should Renga handle updates?", "\u001b[B\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Apply these changes?", "\r");

  const result = await running.result;
  const output = screen(result.stdout);

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(
    output.indexOf("Install updates and run new code automatically without asking"),
  ).toBeGreaterThan(-1);

  expect(
    output.indexOf("Install updates and run new code automatically without asking"),
  ).toBeLessThan(output.indexOf("Apply these changes?"));

  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\nAUTO_UPDATE=on\n",
  );
}, 30_000);

test.each([false, true])(
  "PTY flag hook declines show replanned rules before linking with rule decline %j",
  async (declineRules) => {
    const value = fixture();
    const path = await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
    writeFileSync(path, "{}\n");

    const running = terminal(value, ["--with", "prs"]);
    running.answer("Changes to", `${declineRules ? " " : ""}\u001b[B\u001b[B \r`);
    const result = await running.result;
    const output = screen(result.stdout);

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(output).toContain("Permissions with your checks turned off");
    expect(output).toContain(`${group("pr-comment").label} (block)`);
    expect(output.indexOf("Permissions with your checks turned off")).toBeLessThan(
      output.indexOf("renga · "),
    );

    expect(readFileSync(value.conf, "utf8")).toContain("CLAUDE_HOOK_PRE_TOOL_USE=off\n");
    expect(JSON.parse(readFileSync(path, "utf8")).permissions.deny).toContain(
      "Bash(gh pr comment:*)",
    );

    if (declineRules) {
      const note = output.slice(
        output.indexOf("Permissions with your checks turned off"),
        output.indexOf("renga · "),
      );

      expect(note).not.toContain(ruleLabel(group("renga-cli")));
      expect(readFileSync(value.conf, "utf8")).toContain("AGENT_RULES_RENGA_CLI=off\n");
      expect(JSON.parse(readFileSync(path, "utf8")).permissions.allow).toBeUndefined();
    }
  },
  30_000,
);

test("PTY post-link hook declines show replanned rules", async () => {
  const value = fixture();
  const path = await seeded(value, "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\n");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  settings.permissions.deny = settings.permissions.deny.filter(
    (entry: string) => !group("pr-review").entries.includes(entry),
  );

  writeFileSync(path, JSON.stringify(settings) + "\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\r", () => {
    delete settings.hooks;
    settings.permissions.allow = [];
    writeFileSync(path, JSON.stringify(settings) + "\n");
  });

  running.answer("changed during the install", "\u001b[B\u001b[B \r");

  const result = await running.result;
  const output = screen(result.stdout);

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(output).toContain("Permissions with your checks turned off");
  expect(output).toContain(`${group("pr-comment").label} (block)`);
  expect(readFileSync(value.conf, "utf8")).toContain("CLAUDE_HOOK_PRE_TOOL_USE=off\n");
  expect(JSON.parse(readFileSync(path, "utf8")).permissions.deny).toContain(
    "Bash(gh pr comment:*)",
  );
}, 30_000);

test("PTY Esc at the post-link prompt writes none of its pending hooks", async () => {
  const value = fixture();
  const path = await seeded(value, "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\n");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  settings.permissions.deny = settings.permissions.deny.filter(
    (entry: string) => !group("pr-review").entries.includes(entry),
  );

  writeFileSync(path, JSON.stringify(settings) + "\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", "\r", () => {
    delete settings.hooks;
    settings.permissions.allow = [];
    writeFileSync(path, JSON.stringify(settings) + "\n");
  });

  running.answer("changed during the install", "\u001b");

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(JSON.parse(readFileSync(path, "utf8")).hooks).toBeUndefined();
  expect(readFileSync(value.conf, "utf8")).not.toContain("CLAUDE_HOOK_");
}, 30_000);

function listed(output: string, heading: string, line: string): boolean {
  const at = output.indexOf(line);
  const nearest = ["Add", "Update", "Remove"]
    .map((name) => ({ name, index: output.lastIndexOf(` ${name} `, at) }))
    .sort((left, right) => right.index - left.index)[0]!;

  return at > -1 && nearest.name === heading && nearest.index > output.indexOf("Changes to");
}

function group(id: string): RuleGroup {
  return readRuleGroups(join(repo, "skills")).find((group) => group.id === id)!;
}

test("PTY an unticked add is saved as off and never proposed again", async () => {
  const value = fixture();
  const path = await seeded(value, "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\n");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  settings.permissions.deny = settings.permissions.deny.filter(
    (entry: string) => !group("pr-review").entries.includes(entry),
  );

  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
  const edited = readFileSync(path, "utf8");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", " \r");

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  const output = screen(result.stdout);

  expect(listed(output, "Add", `${group("pr-review").label} (block)`)).toBe(true);
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\nAGENT_RULES_PR_REVIEW=off\nAUTO_UPDATE=notify\n",
  );

  expect(readFileSync(path, "utf8")).toBe(edited);

  const third = terminal(value);
  third.answer("Who should publish your changes?", "\r");
  third.answer("Which extras do you want?", "\r");
  third.answer("How should agents handle risky actions?", "\r");
  third.answer("What should agents do by default?", "\r");

  for (const group of readRuleGroups(join(repo, "skills")))
    if (group.kind !== "retired") third.answer(ruleLabel(group), "\r");

  const rerun = await third.result;

  expect({ code: rerun.code, timedOut: rerun.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(rerun.stdout).not.toContain("Changes to");
  expect(rerun.stdout).not.toContain("Apply these changes?");
  expect(readFileSync(path, "utf8")).toBe(edited);
}, 60_000);

test("PTY OpenCode only previews its rules and offers owned removal", async () => {
  const value = fixture(false);
  const config = join(value.home, "opencode");
  mkdirSync(config);
  value.env.OPENCODE_CONFIG_DIR = config;

  const running = terminal(value, ["--advanced", "--verbose"]);
  running.answer("Who should publish your changes?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Apply these changes?", "\r");

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  const files = screen(result.stdout).split("Who should publish your changes?")[0]!;
  expect(files).toContain("~/opencode/opencode.jsonc");
  expect(screen(result.stdout)).toContain("OpenCode permissions");
  expect(screen(result.stdout)).toContain("Merge a PR (block)");

  const path = join(config, "opencode.jsonc");
  expect(JSON.parse(readFileSync(path, "utf8")).policies.length).toBeGreaterThan(0);

  const removal = terminal(value);
  removal.answer("Who should publish your changes?", "\r");
  removal.answer("How should agents handle risky actions?", "\u001b[A\r");
  removal.answer("Renga permissions in OpenCode", "\u001b[A\r");
  removal.answer("Apply these changes?", "\r");

  const removed = await removal.result;

  expect({ code: removed.code, timedOut: removed.timedOut }).toEqual({ code: 0, timedOut: false });
  const review = screen(removed.stdout).split("Apply these changes?")[0]!;
  expect(review).not.toContain("opencode.jsonc");
  expect(review).toContain("Merge a PR (stop blocking, fewer restrictions)");

  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ policies: [], permissions: [] });
  expect(readFileSync(value.conf, "utf8")).toContain("AGENT_RULES=off\n");
}, 60_000);

test.each([true, false])(
  "PTY OpenCode --with prs removes publishing only after confirmation %j",
  async (confirm) => {
    const value = fixture(false);
    const config = join(value.home, "opencode");
    mkdirSync(config);
    mkdirSync(join(value.home, ".agents"), { recursive: true });

    value.env.OPENCODE_CONFIG_DIR = config;
    writeFileSync(value.conf, "AGENT_RULES=deny\n");

    const seeded = await runCommand(
      [process.execPath, "--no-env-file", cli, "install", "--without", "prs"],
      { cwd: repo, env: value.env },
    );

    expect(seeded.code).toBe(0);
    const path = join(config, "opencode.jsonc");
    const before = readFileSync(path, "utf8");
    let preview: string | undefined;
    const running = terminal(value, ["--with", "prs"]);
    running.answer("Apply these OpenCode changes?", confirm ? "\r" : "n\r", () => {
      preview = readFileSync(path, "utf8");
    });

    const result = await running.result;

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(preview).toBe(before);
    expect(screen(result.stdout)).toContain("OpenCode permissions");
    expect(screen(result.stdout)).toContain(
      "Commit, push or open a PR (stop blocking, fewer restrictions)",
    );

    const after = readFileSync(path, "utf8");
    const publishing = { action: "tool.use", resource: "shell:gh pr create *", effect: "deny" };
    if (confirm) expect(JSON.parse(after).policies).not.toContainEqual(publishing);
    else {
      expect(after).toBe(before);
      expect(screen(result.stdout)).toContain(
        "left opencode publishing remove deny (weakening, not confirmed; rerun ./install.sh in a terminal to apply it)",
      );
    }

    expect(readFileSync(value.conf, "utf8")).not.toContain("AGENT_RULES_PUBLISHING");
  },
  60_000,
);

test.each([true, false])(
  "PTY Claude and OpenCode share the publishing confirmation %j",
  async (confirm) => {
    const value = fixture();
    const config = join(value.home, "opencode");
    mkdirSync(config);
    value.env.OPENCODE_CONFIG_DIR = config;

    const settings = await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
    const path = join(config, "opencode.jsonc");
    const before = [settings, path].map((file) => readFileSync(file, "utf8"));

    let preview: string[] | undefined;
    let confirmations = 0;
    const running = terminal(value, ["--with", "prs"]);
    running.answer("Changes to", confirm ? "\r" : "\u001b[B \r", () => {
      confirmations++;
      preview = [settings, path].map((file) => readFileSync(file, "utf8"));
    });

    const result = await running.result;

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(preview).toEqual(before);
    const output = screen(result.stdout);
    const publishing = group("publishing");
    const summary = `${publishing.label} (stop blocking, fewer restrictions)`;

    expect(output).toContain(summary);
    expect(confirmations).toBe(1);
    expect(output).not.toContain("changed during the install");
    expect(output).not.toContain("Apply these OpenCode changes?");

    const deny = JSON.parse(readFileSync(settings, "utf8")).permissions.deny;
    const policies = JSON.parse(readFileSync(path, "utf8")).policies;

    for (const entry of publishing.entries)
      if (confirm) expect(deny).not.toContain(entry);
      else expect(deny).toContain(entry);

    const create = { action: "tool.use", resource: "shell:gh pr create *", effect: "deny" };
    if (confirm) expect(policies).not.toContainEqual(create);
    else expect(policies).toContainEqual(create);

    expect(readFileSync(value.conf, "utf8").includes("AGENT_RULES_PUBLISHING=off\n")).toBe(
      !confirm,
    );

    if (!confirm) {
      const expected = [
        before[0]!.replace(/^.*"Bash\(gh pr comment:\*\)",\n/m, ""),
        before[1]!.replace(/^.*"resource": "shell:gh pr comment \*".*\n/m, ""),
      ];

      expect([settings, path].map((file) => readFileSync(file, "utf8"))).toEqual(expected);
    }
  },
  60_000,
);

test("PTY a second Claude drift confirmation refreshes OpenCode confirmation for that group", async () => {
  const value = fixture();
  const config = join(value.home, "opencode");
  mkdirSync(config);
  value.env.OPENCODE_CONFIG_DIR = config;

  const settings = await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
  const path = join(config, "opencode.jsonc");
  const publishing = group("publishing").entries;

  const running = terminal(value, ["--with", "prs"]);
  running.answer("Changes to", "\r", () => {
    const document = JSON.parse(readFileSync(settings, "utf8"));
    document.permissions.ask = [...document.permissions.ask, publishing[0]];
    writeFileSync(settings, JSON.stringify(document, null, 2) + "\n");
  });

  running.answer("changed during the install", "\r", () => {
    const document = JSON.parse(readFileSync(path, "utf8"));
    document.policies.push({
      action: "tool.use",
      resource: "shell:gh pr create *",
      effect: "deny",
    });

    writeFileSync(path, JSON.stringify(document, null, 2) + "\n");
  });

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(screen(result.stdout)).toContain("changed during the install");
  expect(screen(result.stdout)).not.toContain("left opencode publishing");
  expect(screen(result.stdout)).not.toContain("Apply these OpenCode changes?");
  const permissions = JSON.parse(readFileSync(settings, "utf8")).permissions;
  for (const entry of publishing) {
    expect(permissions.deny).not.toContain(entry);
    expect(permissions.ask).not.toContain(entry);
  }

  expect(JSON.parse(readFileSync(path, "utf8")).policies).not.toContainEqual({
    action: "tool.use",
    resource: "shell:gh pr create *",
    effect: "deny",
  });
}, 60_000);

test.each([true, false])(
  "PTY Claude and Codex share the publishing confirmation %j",
  async (confirm) => {
    const value = fixture();
    mkdirSync(join(value.home, ".codex"));

    const settings = await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
    const rules = join(value.home, ".codex/rules/renga.rules");
    const before = [settings, rules].map((file) => readFileSync(file, "utf8"));

    let preview: string[] | undefined;
    const running = terminal(value, ["--with", "prs"]);
    running.answer("Changes to", confirm ? "\r" : "\u001b[B \r", () => {
      preview = [settings, rules].map((file) => readFileSync(file, "utf8"));
    });

    const result = await running.result;

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(preview).toEqual(before);

    const output = screen(result.stdout);
    expect(output).not.toContain("changed during the install");
    expect(output).not.toContain("Apply these Codex changes?");
    expect(output).not.toContain("left codex publishing");

    const after = readFileSync(rules, "utf8");
    if (confirm) expect(after).not.toContain('"commit"');
    else expect(after).toContain('["git", ["commit", "push"]]');

    expect(after).not.toContain("# pr-comment:");
    expect(readFileSync(value.conf, "utf8").includes("AGENT_RULES_PUBLISHING=off\n")).toBe(
      !confirm,
    );
  },
  60_000,
);

test.each([true, false])(
  "PTY Codex --with prs removes publishing only after confirmation %j",
  async (confirm) => {
    const value = fixture(false);
    mkdirSync(join(value.home, ".codex"));
    mkdirSync(join(value.home, ".agents"), { recursive: true });
    writeFileSync(value.conf, "AGENT_RULES=deny\n");

    const seed = await runCommand(
      [process.execPath, "--no-env-file", cli, "install", "--without", "prs"],
      { cwd: repo, env: value.env },
    );

    expect(seed.code).toBe(0);
    const path = join(value.home, ".codex/rules/renga.rules");
    const before = readFileSync(path, "utf8");
    expect(before).toContain('["git", ["commit", "push"]]');

    let preview: string | undefined;
    const running = terminal(value, ["--with", "prs"]);
    running.answer("Apply these Codex changes?", confirm ? "\r" : "n\r", () => {
      preview = readFileSync(path, "utf8");
    });

    const result = await running.result;

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(preview).toBe(before);

    const output = screen(result.stdout);
    const note = output.slice(
      output.indexOf("Codex permissions"),
      output.indexOf("Apply these Codex changes?"),
    );

    expect(note).toStartWith("Codex permissions");
    expect(note).toContain("Commit, push or open a PR (stop blocking, fewer restrictions)");

    const after = readFileSync(path, "utf8");
    if (confirm) {
      expect(after).not.toContain('["git", ["commit", "push"]]');
      expect(output).not.toContain("left codex publishing");
    } else {
      expect(after).toBe(before);
      expect(output).toContain(
        "left codex publishing remove forbidden (weakening, not confirmed; rerun ./install.sh in a terminal to apply it)",
      );
    }

    expect(readFileSync(value.conf, "utf8")).not.toContain("AGENT_RULES_PUBLISHING");
  },
  60_000,
);

test("PTY Esc at the Codex confirm cancels the install and writes nothing", async () => {
  const value = fixture(false);
  mkdirSync(join(value.home, ".codex"));
  mkdirSync(join(value.home, ".agents"), { recursive: true });
  writeFileSync(value.conf, "AGENT_RULES=deny\n");

  const seed = await runCommand(
    [process.execPath, "--no-env-file", cli, "install", "--without", "prs"],
    { cwd: repo, env: value.env },
  );

  expect(seed.code).toBe(0);
  const before = snapshot(value.home);

  const running = terminal(value, ["--with", "prs"]);
  running.answer("Apply these Codex changes?", "\u001b");
  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 1, timedOut: false });
  expect(snapshot(value.home)).toEqual(before);
}, 60_000);

test.each([true, false])(
  "PTY a second Claude drift confirmation refreshes Codex confirmation %j",
  async (confirm) => {
    const value = fixture();
    mkdirSync(join(value.home, ".codex"));

    const settings = await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
    const rules = join(value.home, ".codex/rules/renga.rules");
    const publishing = group("publishing").entries;
    const block = /^(# publishing:.*\n(prefix_rule.*\n))(?:prefix_rule.*\n)+/m;
    let kept: string | undefined;

    const running = terminal(value, ["--with", "prs"]);
    running.answer("Changes to", "\r", () => {
      const document = JSON.parse(readFileSync(settings, "utf8"));
      document.permissions.ask = [...document.permissions.ask, publishing[0]];
      writeFileSync(settings, JSON.stringify(document, null, 2) + "\n");
    });

    running.answer("changed during the install", confirm ? "\r" : " \r", () => {
      const text = readFileSync(rules, "utf8");
      kept = text.match(block)?.[2];
      writeFileSync(rules, text.replace(block, "$1"));
    });

    const result = await running.result;

    expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(kept).toBeDefined();

    const output = screen(result.stdout);
    expect(output).toContain("changed during the install");

    const after = readFileSync(rules, "utf8");
    if (confirm) {
      expect(output).not.toContain("left codex publishing");
      expect(after).not.toContain("# publishing:");
    } else {
      expect(after.match(/^# publishing:.*\n((?:prefix_rule.*\n)*)/m)?.[1]).toBe(kept);
      expect(output).not.toContain("the rule plan changed after the preview");
    }
  },
  60_000,
);

test("PTY owned removal names all three config surfaces as a comma list", async () => {
  const value = fixture();
  const config = join(value.home, "opencode");
  mkdirSync(config);
  mkdirSync(join(value.home, ".codex"));
  value.env.OPENCODE_CONFIG_DIR = config;

  const settings = await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
  const rules = join(value.home, ".codex/rules/renga.rules");
  const path = join(config, "opencode.jsonc");
  const before = [settings, rules, path].map((file) => readFileSync(file, "utf8"));
  const running = terminal(value);

  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\u001b[B\u001b[B\u001b[B\r");
  running.answer("Renga permissions in Claude Code, Codex and OpenCode", "\r");
  running.answer("Changes to", "\r");

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(screen(result.stdout)).toContain("Renga permissions in Claude Code, Codex and OpenCode");

  expect(screen(result.stdout)).not.toContain("settings.json");
  expect([settings, rules, path].map((file) => readFileSync(file, "utf8"))).toEqual(before);
}, 60_000);

test("PTY --with prs confirms dropping publishing and names a declined group on every run", async () => {
  const value = fixture();
  const path = await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
  const publishing = group("publishing");
  const before = snapshot(value.home);
  let preview: ReturnType<typeof snapshot> | undefined;

  const running = terminal(value, ["--with", "prs"]);
  running.answer("Changes to", "\u001b[B \r", () => {
    preview = snapshot(value.home);
  });

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(preview).toEqual(before);
  const output = screen(result.stdout);

  expect(listed(output, "Remove", `${publishing.label} (stop blocking, fewer restrictions)`)).toBe(
    true,
  );

  expect(output).toContain("Esc cancels the whole install");
  expect(output).not.toContain("Who should publish your changes?");
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\nAGENT_RULES_PUBLISHING=off\nAUTO_UPDATE=notify\n",
  );

  const deny = JSON.parse(readFileSync(path, "utf8")).permissions.deny;
  for (const entry of publishing.entries) expect(deny).toContain(entry);

  const blocked = `note   publishing is off (AGENT_RULES_PUBLISHING=off) and ${publishing.entries.length} entries in ${path} block prs mode; run renga install --advanced in a terminal with CI unset and set it under Customize to lift it`;
  const named = (stdout: string) =>
    Bun.stripANSI(stdout)
      .split(/\r?\n/)
      .filter((line) => line.includes("publishing is off"));

  const shown = screen(blocked.replaceAll(`${value.home}/`, "~/"));
  expect(output.split(shown)).toHaveLength(2);

  const next = await runCommand(
    [process.execPath, "--no-env-file", cli, "install", "--with", "prs"],
    { cwd: repo, env: value.env },
  );

  expect(next.code).toBe(0);
  expect(named(next.stdout)).toEqual([blocked]);
  expect(JSON.parse(readFileSync(path, "utf8")).permissions.deny).toEqual(deny);
}, 60_000);

test("PTY an unticked update records the placement the file holds", async () => {
  const value = fixture();
  const path = await seeded(value, "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\n");
  const merge = group("merge").entries;
  const settings = JSON.parse(readFileSync(path, "utf8"));
  settings.permissions.deny = settings.permissions.deny.filter(
    (entry: string) => !merge.includes(entry),
  );

  settings.permissions.ask = [...settings.permissions.ask, ...merge];
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
  const edited = readFileSync(path, "utf8");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");
  running.answer("Changes to", " \r");

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(
    listed(screen(result.stdout), "Update", `${group("merge").label} (block instead of ask first)`),
  ).toBe(true);

  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\nAGENT_RULES_MERGE=ask\nAUTO_UPDATE=notify\n",
  );

  expect(readFileSync(path, "utf8")).toBe(edited);
}, 60_000);

test("PTY a settings change after the confirm is recomputed and confirmed again", async () => {
  const value = fixture();
  const path = await seeded(value, "DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
  const publishing = group("publishing").entries;

  const running = terminal(value, ["--with", "prs"]);
  running.answer("Changes to", "\r", () => {
    const settings = JSON.parse(readFileSync(path, "utf8"));
    settings.permissions.ask = [...settings.permissions.ask, publishing[0]];
    writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
  });

  running.answer("changed during the install", " \r");
  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\nAGENT_RULES_PUBLISHING=off\nAUTO_UPDATE=notify\n",
  );

  const permissions = JSON.parse(readFileSync(path, "utf8")).permissions;
  for (const entry of publishing) expect(permissions.deny).toContain(entry);
  expect(permissions.ask).toContain(publishing[0]);
}, 60_000);

test("PTY a retired entry alone is removed without a prompt", async () => {
  const value = fixture();
  const path = await seeded(value, "DELIVERY=prs\nWITH=\nAGENT_RULES=deny\n");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  const retired = group("skills-conf-write").entries[0]!;

  settings.permissions.deny.push(retired);
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");

  const running = terminal(value);
  running.answer("Who should publish your changes?", "\r");
  running.answer("Which extras do you want?", "\r");
  running.answer("How should agents handle risky actions?", "\r");

  const result = await running.result;

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(result.stdout).not.toContain("Changes to");
  expect(result.stdout).not.toContain("Apply these changes?");
  expect(JSON.parse(readFileSync(path, "utf8")).permissions.deny).not.toContain(retired);
}, 60_000);

test("PTY a declined group stays unchanged when saving its override fails", async () => {
  const value = fixture();
  const path = await seeded(value, "DELIVERY=prs\nWITH=\nAGENT_RULES=ask\n");
  const merge = group("merge").entries;
  const settings = JSON.parse(readFileSync(path, "utf8"));
  settings.permissions.ask = settings.permissions.ask.filter(
    (entry: string) => !merge.includes(entry),
  );

  settings.permissions.deny = [merge[0]];
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");

  const running = terminal(value, ["--with", "prs"]);
  running.answer("Changes to", "\r", () => {
    const current = JSON.parse(readFileSync(path, "utf8"));
    current.permissions.ask = [...current.permissions.ask, merge[0]];
    writeFileSync(path, JSON.stringify(current, null, 2) + "\n");
  });

  running.answer("changed during the install", " \r", () => {
    chmodSync(dirname(value.conf), 0o555);
  });

  const result = await running.result;
  chmodSync(dirname(value.conf), 0o755);

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(screen(result.stdout)).toContain("is not writable");
  expect(readFileSync(value.conf, "utf8")).toBe(
    "DELIVERY=prs\nWITH=\nAGENT_RULES=ask\nAUTO_UPDATE=notify\n",
  );

  const permissions = JSON.parse(readFileSync(path, "utf8")).permissions;

  expect(permissions.deny).toContain(merge[0]);
  expect(permissions.ask).not.toContain(merge[1]);
}, 60_000);

async function lineMatching(stream: ReadableStream<Uint8Array>, pattern: RegExp): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();

  let text = "";
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    text += decoder.decode(read.value, { stream: true });
    const found = text
      .split("\n")
      .slice(0, -1)
      .find((line) => pattern.test(line));

    if (found === undefined) continue;

    void (async () => {
      while (!(await reader.read()).done);
    })();

    return found;
  }

  throw new Error(`no line matched ${pattern} in ${text}`);
}

test("joining over tailscale offers the tailnet's renga peers", async () => {
  const value = fixture(false);
  const running = terminal(value, ["--with", "hub"]);

  running.answer("Join a hub or start one", "\r");
  running.answer("Network mode", "\u001b[B\r");
  running.answer("Hub on your tailnet", "\r");
  running.answer("Invite line", "\u0003");

  const result = await running.result;
  const shown = screen(result.stdout);

  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 1, timedOut: false });
  expect(shown).toContain("https://renga.tail0000.ts.net");
  expect(shown).toContain("https://renga-1.tail0000.ts.net");
  expect(shown).not.toContain("renga-old");
  expect(shown).not.toContain("build-box");
}, 30_000);

test("PTY delivery edit made during the hub prompt survives a flag run", async () => {
  const value = fixture(false);
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=hands-off\nWITH=\n");

  const running = terminal(value, ["--with", "hub"]);
  running.answer("Join a hub or start one", "\u001b[B\r", () =>
    writeFileSync(value.conf, "DELIVERY=prs\nWITH=\n"),
  );

  running.answer("Network mode", "\u001b[B\r");
  running.answer("Hub URL", "\r");

  const result = await running.result;
  expect({
    code: result.code,
    timedOut: result.timedOut,
    failure: result.code ? screen(result.stdout) : "",
  }).toEqual({ code: 0, timedOut: false, failure: "" });

  const saved = readFileSync(value.conf, "utf8");
  expect(saved).toContain("DELIVERY=prs\n");
  expect(saved).toContain("WITH=hub\n");
}, 30_000);

test("PTY renga.conf broken during the hub prompt is left as it is", async () => {
  const value = fixture(false);
  mkdirSync(dirname(value.conf));
  writeFileSync(value.conf, "DELIVERY=prs\nWITH=\n");

  const running = terminal(value, ["--with", "hub"]);
  running.answer("Join a hub or start one", "\u001b[B\r", () =>
    appendFileSync(value.conf, "half a line\n"),
  );

  running.answer("Network mode", "\u001b[B\r");
  running.answer("Hub URL", "\r");

  const result = await running.result;
  expect({ code: result.code, timedOut: result.timedOut }).toEqual({ code: 1, timedOut: false });
  expect(screen(result.stdout)).toContain(`install.sh: ${value.conf} is invalid`);
  expect(readFileSync(value.conf, "utf8")).toBe("DELIVERY=prs\nWITH=\nhalf a line\n");
}, 30_000);

test("hub prompts join or init", async () => {
  const started = fixture(false);
  const start = terminal(started, ["--with", "hub"]);
  start.answer("Join a hub or start one", "\u001b[B\r");
  start.answer("Network mode", "\u001b[B\r");
  start.answer("Hub URL", "\r");

  const made = await start.result;
  const shown = screen(made.stdout);
  const compose = `docker compose -f ${join(repo, "apps/hub/compose.yaml")} -f ${join(repo, "apps/hub/compose.tailscale.yaml")}`;

  expect({ code: made.code, timedOut: made.timedOut }).toEqual({ code: 0, timedOut: false });
  expect(shown).toContain(
    "write TS_AUTHKEY=<a reusable tagged auth key> into ~/renga.env, readable only by you",
  );

  expect(shown).toContain(`TS_HOSTNAME=renga-2 ${compose} --env-file ~/renga.env up -d`);
  expect(shown).not.toContain("TS_AUTHKEY=<auth key>");
  expect(shown).toContain(
    "the sidecar joins your tailnet as renga-2 and serves https://renga-2.tail0000.ts.net once you turn on HTTPS certificates in the Tailscale admin console; when another machine holds that name it takes one ending in -1, and https://renga-2.tail0000.ts.net has to change to match",
  );

  expect(shown).toContain(
    `renga hub init https://renga-2.tail0000.ts.net --code <init code>, with the init code from ${compose} logs hub`,
  );

  expect(readFileSync(started.conf, "utf8")).toContain(
    "HUB_URL=https://renga-2.tail0000.ts.net\nHUB_NETWORK=tailscale\n",
  );

  const hub = await startHubFixture();
  const inviter = mkdtempSync(join(tmpdir(), "renga-hub-inviter-"));
  directories.push(inviter);
  mkdirSync(join(inviter, "plans"));

  const skills = [process.execPath, "--no-env-file", cli];
  const inviterEnv: NodeJS.ProcessEnv = {
    ...suiteEnvironment(),
    HOME: inviter,
    RENGA_CONF: join(inviter, "renga.conf"),
    PLANS_DIR: join(inviter, "plans"),
    HUB_KEYS: "file",
    HUB_URL: hub.url,
    HUB_NETWORK: "local",
  };

  let invite: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const init = await runCommand(
      [...skills, "hub", "init", hub.url, "--code", hub.initCode!, "--label", "A"],
      { cwd: repo, env: inviterEnv },
    );

    expect(init.code).toBe(0);

    invite = Bun.spawn([...skills, "hub", "invite", "--label", "B"], {
      cwd: repo,
      env: inviterEnv,
      stdout: "pipe",
      stderr: "pipe",
    });

    const line = await lineMatching(
      invite.stdout as ReadableStream<Uint8Array>,
      /^renga hub join \S+ \S+$/,
    );

    const joiner = fixture(false);
    joiner.env.PLANS_DIR = join(joiner.home, "plans");
    joiner.env.HUB_KEYS = "file";

    const joining = terminal(joiner, ["--with", "hub"]);
    joining.answer("Join a hub or start one", "\r");
    joining.answer("Network mode", "\u001b[B\u001b[B\r");
    joining.answer("Hub URL", `${hub.url}\r`);
    joining.answer("Invite line", `${line}\r`);

    const joined = await joining.result;

    expect({ code: joined.code, timedOut: joined.timedOut }).toEqual({ code: 0, timedOut: false });
    expect(Bun.stripANSI(joined.stdout)).toMatch(/^enrolled\r?$/m);
    expect(await invite.exited).toBe(0);
    expect(readFileSync(joiner.conf, "utf8")).toContain(
      `HUB_URL=${new URL(hub.url).origin}\nHUB_NETWORK=local\n`,
    );

    const status = await runCommand([...skills, "hub", "status"], { cwd: repo, env: joiner.env });

    expect(status.stdout).toMatch(/^device B [0-9a-f]{32}$/m);
  } finally {
    invite?.kill();
    await hub.stop();
  }
}, 60_000);

test("hub start lines quote a checkout path containing >", () => {
  const checkout = mkdtempSync(join(tmpdir(), "renga-hub->-"));
  directories.push(checkout);
  mkdirSync(join(checkout, "apps/hub"), { recursive: true });

  for (const name of ["compose.yaml", "compose.tailscale.yaml"])
    writeFileSync(join(checkout, "apps/hub", name), "");

  const files = ["compose.yaml", "compose.tailscale.yaml"]
    .map((name) => `-f ${shellQuote(join(checkout, "apps/hub", name))}`)
    .join(" ");

  const shown = hubReport(checkout, {
    kind: "new",
    target: { url: "https://renga.tail0000.ts.net", network: "tailscale" },
  }).join("\n");

  expect(shown).toContain(`docker compose ${files} --env-file ~/renga.env up -d`);
  expect(shown).toContain(`docker compose ${files} logs hub`);
});
