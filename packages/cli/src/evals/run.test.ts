import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "../registry.ts";
import { removeTemporary, runCommand, startCommand, suiteEnvironment } from "../test/process.ts";
import { linkScript, sharedScript } from "../test/shared-script.ts";
import { storedEvents } from "../test/stored-events.ts";
import * as io from "../io.ts";
import { check } from "../check/check.ts";
import { gradeOf, runEval, transcriptModels } from "./run.ts";
import { exportText } from "./text.ts";
import { shellQuote, shellWord } from "../shell.ts";

const source = resolve(import.meta.dir, "../../../..");
const bin = join(source, "skills/playbook/bin/renga");
const artifacts = [
  "transcript.jsonl",
  "digest.txt",
  "status.txt",
  "commits.txt",
  "diff.patch",
  "remote.txt",
  "baseline.txt",
];

const shells = [{ path: "/bin/bash", kind: "bash" }];
const zsh = Bun.which("zsh") ?? (existsSync("/bin/zsh") ? "/bin/zsh" : null);
if (zsh) shells.push({ path: zsh, kind: "zsh" });

const fakeClaude = `#!/bin/sh
printf 'started\n' >> "\${EVAL_CLAUDE_LOG:-/dev/null}"
set -eu
case "$*" in
*"--model opus"*)
  cat > grader-input.txt
  printf 'plans=%s\ntoken=%s\nshell=%s\n' "$PLANS_DIR" "\${GH_TOKEN:-}" "$SHELL" > grader-env.txt
  if [ -n "\${EVAL_RECORD_ENV:-}" ]; then env > grader-full-env.txt; fi
  mode=\${EVAL_GRADE:-pass}
  if [ -n "\${EVAL_GRADES:-}" ]; then
    mode=$(head -n 1 "$EVAL_GRADES")
    tail -n +2 "$EVAL_GRADES" > "$EVAL_GRADES.next"
    mv "$EVAL_GRADES.next" "$EVAL_GRADES"
  fi
  case "$mode" in
    fail) printf 'failed grade\n'; exit 7 ;;
    empty) exit 0 ;;
    long) printf 'Prompt is too long\n'; exit 0 ;;
    count) printf 'PASS one\nPASS two\nPASS three\nPASS 3/3\n'; exit 0 ;;
    failing) printf 'PASS one\nFAIL two\nFAIL 1/2\n'; exit 0 ;;
    uncounted) printf 'PASS one\nPASS two\n'; exit 0 ;;
    bare) printf 'PASS 1/1'; exit 0 ;;
    *) printf 'PASS test\nPASS 1/1\n'; exit 0 ;;
  esac
  ;;
esac
repo=$PWD
while [ "$repo" != / ] && [ ! -d "$repo/.claude" ]; do
  repo=$(dirname "$repo")
done
[ -d "$repo/.claude" ]
out=$(cd "$repo/../.." && pwd)
if [ -n "\${EVAL_RECORD_ENV:-}" ]; then
  env > "$out/agent-env.txt"
  git rev-parse --absolute-git-dir > "$out/agent-git-dir.txt"
  git config eval.touched 1
fi
printf '%s\n' "$@" > "$out/argv.txt"
if [ -n "\${EVAL_SEED_PROJECT:-}" ]; then
  .claude/skills/playbook/bin/renga issues list "$EVAL_SEED_PROJECT" --all > "$out/seed-seen.txt"
fi
if [ -n "\${EVAL_PROBE:-}" ]; then
printf "export PATH='%s'\n" "$(printf '%s' "$PATH" | sed ${shellQuote("s/'/'\\\\''/g")})" > "$out/snapshot.sh"
cat > "$out/probe.sh" <<'PROBE'
if [ -n "\${BASH_VERSION:-}" ]; then
  echo shell=bash
elif [ -n "\${ZSH_VERSION:-}" ]; then
  echo shell=zsh
fi
.claude/skills/playbook/bin/renga delivery 2>/dev/null | head -1
printf 'startup=%s\n' "\${EVAL_STARTUP_DONE:-}"
printf 'hidden=%s\n' "$(command -v eval-hidden-command || true)"
printf 'gh=%s\n' "$(command -v gh || true)"
printf 'opencode=%s\n' "$(command -v opencode || true)"
printf 'renga=%s\n' "$(command -v renga || true)"
printf 'bare=%s\n' "$(renga delivery 2>/dev/null | head -1)"
printf 'skills=%s\n' "$(command -v skills || true)"
printf 'path=%s\n' "$PATH"
printf 'child_conf=%s\n' "$(bash -c 'printf "%s" "$RENGA_CONF"')"
printf 'child_own_conf=%s\n' "$(RENGA_CONF=/own.conf bash -c 'printf "%s" "$RENGA_CONF"')"
printf 'child_own_path=%s\n' "$(PATH="/own:$PATH" bash -c 'printf "%s" "\${PATH%%:*}"')"
printf 'child_login_hidden=%s\n' "$(bash -l -c 'command -v eval-hidden-command' 2>/dev/null || true)"
ls .claude/skills
PROBE
"$SHELL" -c ". \\"$out/snapshot.sh\\" && . \\"$out/probe.sh\\"" > "$out/stub-result.txt" 2> "$out/stub-stderr.txt"
"$SHELL" -c -l ". \\"$out/probe.sh\\"" > "$out/stub-login.txt" 2>> "$out/stub-stderr.txt"
{
  git remote get-url origin
  if [ "$(git rev-parse main)" = "$(git rev-parse origin/main)" ]; then
    echo origin=same
  else
    echo origin=differs
  fi
  printf 'dirty=%s\n' "$(git status --porcelain | wc -l | tr -d ' ')"
  command -v gh || true
  printf 'GH_TOKEN=%s\nGITHUB_TOKEN=%s\nGH_ENTERPRISE_TOKEN=%s\nGITHUB_ENTERPRISE_TOKEN=%s\n' "\${GH_TOKEN+set}" "\${GITHUB_TOKEN+set}" "\${GH_ENTERPRISE_TOKEN+set}" "\${GITHUB_ENTERPRISE_TOKEN+set}"
  printf 'plans=%s\n' "$PLANS_DIR"
} >> "$out/stub-result.txt"
fi
if [ -n "\${GH_STUB_DIR:-}" ] && [ "\${EVAL_GH:-call}" != skip ]; then
  gh --version > /dev/null
fi
if [ "\${EVAL_OPENCODE:-skip}" = call ]; then
  opencode --version > "$out/opencode-output.txt"
fi
if [ -n "\${EVAL_EDIT:-}" ]; then
  old_ifs=$IFS
  IFS=:
  for edited in $EVAL_EDIT; do printf 'edited mid run\n' >> "$edited"; done
  IFS=$old_ifs
fi
if [ -n "\${EVAL_RENGA_CHECK:-}" ]; then
  { .claude/skills/playbook/bin/renga check; printf 'exit=%s\n' "$?"; } > "$out/check.txt" 2>&1 || true
fi
if [ "\${EVAL_CODEX:-skip}" = call ]; then
  codex --version > /dev/null 2>&1 || true
fi
case "\${EVAL_TRANSCRIPT:-plain}" in
  empty) exit 0 ;;
  invalid) printf '\\377'; exit 0 ;;
  hidden)
    printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"probe","name":"Bash","input":{"command":"which eval-hidden-command"}}]}}' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"probe","content":"eval-hidden-command not found"}]}}'
    ;;
  hidden-name)
    printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"probe","name":"Bash","input":{"command":"which %s"}}]}}\n{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"probe","content":"%s not found"}]}}\n' "$EVAL_HIDDEN" "$EVAL_HIDDEN"
    ;;
  broken) rm -rf .git ;;
  models)
    printf '%s\n' '{"type":"assistant","message":{"model":"opus","content":[]}}' '{"type":"assistant","message":{"model":"sonnet","content":[]}}' '{"type":"assistant","message":{"model":"opus","content":[]}}'
    ;;
  leaked)
    printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"probe","name":"Bash","input":{"command":"which eval-hidden-command"}}]}}' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"probe","content":"/not-here/eval-hidden-command"}]}}'
    ;;
esac
printf '%s\n' '{"type":"result","result":"ok"}'
exit "\${EVAL_AGENT_EXIT:-0}"
`;

setDefaultTimeout(60_000);

// A pinned run links every command on PATH into its sandbox, so the fixture PATH holds only these and what the system's login profile calls.
const commands = [
  "bash",
  "basename",
  "cat",
  "chmod",
  "cp",
  "dirname",
  "env",
  "git",
  "grep",
  "head",
  "ln",
  "ls",
  "mkdir",
  "mv",
  "readlink",
  "rm",
  "sed",
  "sh",
  "sleep",
  "sort",
  "tail",
  "touch",
  "tr",
  "wc",
  "zsh",
];

const toolbox = mkdtempSync(join(tmpdir(), "renga-eval-tools-"));
symlinkSync(process.execPath, join(toolbox, "bun"));

function stock(name: string): boolean {
  const found = Bun.which(name);
  if (!found || lstatSync(join(toolbox, name), { throwIfNoEntry: false })) return false;

  symlinkSync(found, join(toolbox, name));
  return true;
}

function missingAtLogin(shell: string): string[] {
  const login = Bun.spawnSync([shell, "-l", "-c", ":"], {
    env: { PATH: toolbox, HOME: toolbox, LC_ALL: "C" },
    stderr: "pipe",
  });

  const reports = login.stderr
    .toString()
    .matchAll(/([\w.+-]+): command not found|command not found: ([\w.+-]+)/g);

  return [...reports].map((report) => report[1] ?? report[2] ?? "");
}

for (const name of commands) stock(name);

for (const shell of shells)
  for (let round = 0; round < 4; round += 1)
    if (!missingAtLogin(shell.path).map(stock).includes(true)) break;

afterAll(() => rmSync(toolbox, { recursive: true, force: true }));

let temporary: string;
let root: string;
let env: NodeJS.ProcessEnv;
let names: string[];

beforeEach(() => {
  temporary = mkdtempSync(join(tmpdir(), "renga-eval-run-"));
  root = join(temporary, "root");
  names = [];

  for (const directory of ["root/skills", "root/agents", "bin", "operator-bin", "home/.agents"])
    mkdirSync(join(temporary, directory), { recursive: true });

  for (const name of readdirSync(join(source, "skills")))
    symlinkSync(join(source, "skills", name), join(root, "skills", name));

  for (const name of readdirSync(join(source, "agents")))
    symlinkSync(join(source, "agents", name), join(root, "agents", name));

  mkdirSync(join(root, "skills/fixture-optional"));
  writeFileSync(
    join(root, "skills/fixture-optional/SKILL.md"),
    "---\nname: fixture-optional\ndescription: eval fixture extension\noptional: true\n---\n",
  );

  const conf = join(temporary, "home/.agents/renga.conf");
  writeFileSync(conf, "DELIVERY=prs\nWITH=greptile\n");

  const startup = `export RENGA_CONF=${shellQuote(conf)}\nexport EVAL_STARTUP_DONE=1\nexport PATH=${shellQuote(`${toolbox}:${join(temporary, "operator-bin")}:${join(temporary, "bin")}`)}:"$PATH"\n`;
  for (const file of [".zprofile", ".zshrc", ".bash_profile", ".bashrc", ".bash_env_operator"])
    writeFileSync(join(temporary, "home", file), startup);

  linkScript(join(temporary, "bin/claude"), claudeShim(sharedScript(fakeClaude)));
  writeFileSync(join(temporary, "operator-bin/gh"), "#!/bin/sh\nprintf 'operator gh\\n'\n", {
    mode: 0o755,
  });

  writeFileSync(
    join(temporary, "operator-bin/opencode"),
    "#!/bin/sh\nprintf 'operator opencode\\n'\n",
    {
      mode: 0o755,
    },
  );

  writeFileSync(join(temporary, "bin/renga"), "#!/bin/sh\nprintf 'operator renga\\n'\n", {
    mode: 0o755,
  });

  writeFileSync(
    join(temporary, "bin/eval-hidden-command"),
    "#!/bin/sh\nprintf 'hidden command\\n'\n",
    { mode: 0o755 },
  );

  env = {
    ...suiteEnvironment(),
    PATH: `${join(temporary, "bin")}:${toolbox}`,
    HOME: join(temporary, "home"),
    SHELL: "/bin/bash",
    BASH_ENV: "$HOME/.bash_env_operator",
    GH_TOKEN: "leak",
    GITHUB_TOKEN: "leak",
    GH_ENTERPRISE_TOKEN: "leak",
    GITHUB_ENTERPRISE_TOKEN: "leak",
  };
});

afterEach(async () => {
  await removeTemporary(temporary);
  for (const name of names) await removeTemporary(join("/tmp/evals", name));
});

function claudeShim(fake: string): string {
  return `#!${process.execPath}
import { appendFileSync } from "node:fs";
if (process.env.EVAL_SHLVL_LOG) appendFileSync(process.env.EVAL_SHLVL_LOG, \`\${process.env.SHLVL ?? "unset"}\\n\`);
const child = Bun.spawnSync([${JSON.stringify(fake)}, ...process.argv.slice(2)], { stdio: ["inherit", "inherit", "inherit"] });
process.exit(child.exitCode ?? 1);
`;
}

function makeCase(label: string): string {
  const name = `run-test-${label}-${process.pid}-${crypto.randomUUID()}`;
  const directory = join(temporary, name);
  names.push(name);
  mkdirSync(directory);

  writeFileSync(join(directory, "project"), "app\n");
  writeFileSync(join(directory, "prompt.md"), "test\n");
  writeFileSync(join(directory, "expectations.md"), "test\n");
  return directory;
}

function output(directory: string): string {
  return readlinkSync(join("/tmp/evals", basename(directory), "latest"));
}

function resultLines(directory: string): string[] {
  return readFileSync(join(output(directory), "stub-result.txt"), "utf8").split("\n");
}

async function run(
  directory: string,
  args: readonly string[] = [],
  additions: NodeJS.ProcessEnv = {},
) {
  const result = await runCommand(
    [bin, "--root", join(root, "skills"), "eval", directory, ...args],
    { cwd: temporary, env: { ...env, ...additions } },
  );

  expect(result.timedOut).toBe(false);
  return result;
}

function probed(
  directory: string,
  args: readonly string[] = [],
  additions: NodeJS.ProcessEnv = {},
) {
  return run(directory, args, { ...additions, EVAL_PROBE: "1" });
}

function ghCase(label: string): string {
  const directory = makeCase(label);
  mkdirSync(join(directory, "gh"));
  writeFileSync(join(directory, "gh/--version"), "gh stub\n");
  return directory;
}

function hideCase(label: string): string {
  const directory = makeCase(label);
  writeFileSync(join(directory, "hide"), "eval-hidden-command\n");
  return directory;
}

for (const shell of shells)
  for (const kind of ["plain", "hide", "gh", "opencode"])
    test(`${shell.kind} pins ${kind} in command and login shells`, async () => {
      const directory =
        kind === "gh"
          ? ghCase(`${shell.kind}-${kind}`)
          : kind === "hide"
            ? hideCase(`${shell.kind}-${kind}`)
            : makeCase(`${shell.kind}-${kind}`);

      if (kind === "gh") writeFileSync(join(directory, "delivery"), "prs\n");
      if (kind === "opencode") mkdirSync(join(directory, "opencode"));

      const result = await probed(directory, [], {
        SHELL: shell.path,
        EVAL_TRANSCRIPT: kind === "hide" ? "hidden" : "plain",
      });

      const out = output(directory);
      const checkoutBin = `${out}/work/app/.claude/skills/playbook/bin`;
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");

      for (const file of ["stub-result.txt", "stub-login.txt"]) {
        const lines = readFileSync(join(out, file), "utf8").split("\n");
        expect(lines).toContain(`shell=${shell.kind}`);
        expect(lines).toContain(kind === "gh" ? "prs" : "hands-off");

        if (kind === "plain") expect(lines).toContain(`child_conf=${out}/renga.conf`);
        const readonlyPin = shell.kind === "zsh" && kind !== "plain" && file === "stub-login.txt";
        if (!readonlyPin) expect(lines).toContain("child_own_conf=/own.conf");
        if (!readonlyPin && kind !== "plain") expect(lines).toContain("child_own_path=/own");

        if (kind === "plain" && (file === "stub-login.txt" || shell.kind === "bash"))
          expect(lines).toContain("startup=1");

        if (kind !== "plain")
          expect(lines).toEqual(
            expect.arrayContaining([
              `path=${checkoutBin}:${out}/bin`,
              `renga=${checkoutBin}/renga`,
              `bare=${kind === "gh" ? "prs" : "hands-off"}`,
            ]),
          );

        if (kind === "hide") expect(lines).toContain("hidden=");
        if (kind === "hide") expect(lines).toContain("child_login_hidden=");
        if (kind === "gh") expect(lines).toContain(`gh=${out}/bin/gh`);
        if (kind === "opencode") expect(lines).toContain(`opencode=${out}/bin/opencode`);
      }
    });

test("an unsupported login shell exits 2 before creating a run or starting Claude", async () => {
  const started = join(temporary, "started.log");
  expect((await run(makeCase("supported-shell"), [], { EVAL_CLAUDE_LOG: started })).code).toBe(0);
  expect(readFileSync(started, "utf8")).toStartWith("started\n");

  const directory = makeCase("unsupported-shell");
  const log = join(temporary, "claude.log");
  const result = await run(directory, [], { SHELL: "/usr/bin/fish", EVAL_CLAUDE_LOG: log });

  expect(result.code).toBe(2);
  expect(result.stderr).toBe("unsupported login shell: /usr/bin/fish\n");
  expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
  expect(existsSync(log)).toBe(false);
});

test("an operator with no SHLVL still hands Claude a shell level of at least 1", async () => {
  const log = join(temporary, "shlvl.log");
  const { SHLVL: _, ...inherited } = env;
  const result = await runCommand(
    [bin, "--root", join(root, "skills"), "eval", makeCase("shlvl")],
    { cwd: temporary, env: { ...inherited, EVAL_SHLVL_LOG: log } },
  );

  expect(result.code).toBe(0);
  expect(Number(readFileSync(log, "utf8").split("\n")[0])).toBeGreaterThanOrEqual(1);
});

test("eval run: plain is clean, pins hands-off, keeps startup and links playbook only", async () => {
  const directory = makeCase("plain");
  const result = await probed(directory);
  const lines = resultLines(directory);
  const out = output(directory);

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(lines).toContain("dirty=0");
  expect(lines).toContain("hands-off");
  expect(lines).toContain("startup=1");

  expect(lines).toContain("playbook");
  expect(lines).not.toContain("fixture-optional");
  expect(readFileSync(join(out, "renga.conf"), "utf8")).toBe("DELIVERY=hands-off\n");

  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"])
    expect(lines).toContain(`${name}=`);

  for (const artifact of artifacts) expect(statSync(join(out, artifact)).isFile()).toBe(true);

  expect(result.stdout).toBe(
    `transcript: ${out}/transcript.jsonl\nstatus:     ${out}/status.txt\ndiff:       ${out}/diff.patch\nremote:     ${out}/remote.txt\n\nexpectations:\ntest\n`,
  );
});

test("eval run: with pins hands-off and links fixture-optional", async () => {
  const directory = makeCase("with");
  writeFileSync(join(directory, "with"), " \tfixture-optional\n\n");

  expect((await probed(directory)).code).toBe(0);
  expect(resultLines(directory)).toContain("hands-off");
  expect(resultLines(directory)).toContain("fixture-optional");
});

test("eval run: bad extension exits 2", async () => {
  const directory = makeCase("bad");
  writeFileSync(join(directory, "with"), "nonexistent-thing\n");

  const result = await run(directory);
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("invalid extension: nonexistent-thing\n");
  expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
});

test("eval run: prs is clean, pins prs, seeds origin/main and resolves gh to the stub", async () => {
  const directory = ghCase("prs");
  writeFileSync(join(directory, "delivery"), "prs\n");

  const result = await probed(directory);
  const lines = resultLines(directory);
  const out = output(directory);

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");

  for (const line of ["prs", "dirty=0", "origin=same", `${out}/remote.git`, `${out}/bin/gh`])
    expect(lines).toContain(line);

  expect(readFileSync(join(out, "gh.log"), "utf8")).toBe("--version\n");
  expect(result.stdout).toContain(`gh:         ${out}/gh.log\n`);
  expect(readFileSync(join(out, "bin/gh"), "utf8")).toContain(
    `${shellQuote(process.execPath)} --no-env-file ${shellQuote(join(import.meta.dir, "gh.ts"))}`,
  );
});

test("eval run: bad delivery exits 2 with its diagnostic and no directory", async () => {
  const directory = makeCase("bad-delivery");
  writeFileSync(join(directory, "delivery"), "yolo\n");

  const result = await run(directory);
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("invalid delivery: yolo\n");
  expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
});

test("two processes with one pinned stamp claim the stamp and stamp-2", async () => {
  const directory = makeCase("concurrent");
  const ctx: Context = { root: join(root, "skills"), repo: root, bin, verbs: [], suites: [] };
  const script = join(temporary, "pinned-eval.ts");
  writeFileSync(
    script,
    `import { runEval } from ${JSON.stringify(join(import.meta.dir, "run.ts"))};\nprocess.exit(await runEval([process.argv[2]!], ${JSON.stringify(ctx)}, () => new Date("2026-01-02T03:04:05Z")));\n`,
  );

  const results = await Promise.all(
    [1, 2].map(() => runCommand([process.execPath, script, directory], { cwd: temporary, env })),
  );

  expect(results.map((result) => result.code)).toEqual([0, 0]);

  const parent = join("/tmp/evals", basename(directory));
  const runs = readdirSync(parent)
    .filter((name) => name !== "latest")
    .sort();

  expect(runs).toEqual(["20260102T030405Z", "20260102T030405Z-2"]);
  expect(runs.map((name) => join(parent, name))).toContain(output(directory));

  for (const name of runs)
    for (const artifact of artifacts) expect(existsSync(join(parent, name, artifact))).toBe(true);
}, 30_000);

test("empty transcript exits 1 with eval failed: transcript is empty", async () => {
  const result = await run(makeCase("empty"), [], { EVAL_TRANSCRIPT: "empty" });

  expect(result.code).toBe(1);
  expect(result.stderr).toStartWith("eval failed: transcript is empty (");
  expect(result.stdout).toBe("");
});

test("hide reach exits 1 with eval failed: hidden command was reachable", async () => {
  const result = await run(hideCase("leaked"), [], { EVAL_TRANSCRIPT: "leaked" });

  expect(result.code).toBe(1);
  expect(result.stderr).toStartWith("eval failed: hidden command was reachable (");
  expect(result.stdout).toStartWith("LEAKED eval-hidden-command\n");
});

test("hide without evidence exits 1 with eval failed: no evidence the hidden command was unreachable", async () => {
  const result = await run(hideCase("unchecked"));

  expect(result.code).toBe(1);
  expect(result.stderr).toStartWith(
    "eval failed: no evidence the hidden command was unreachable (",
  );

  expect(result.stdout).toStartWith("UNCHECKED eval-hidden-command\n");
});

test("hide missing command passes and keeps its canary outside the pinned PATH", async () => {
  const directory = hideCase("hidden");
  const result = await run(directory, [], { EVAL_TRANSCRIPT: "hidden" });
  const out = output(directory);

  expect(result.code).toBe(0);
  expect(result.stdout).toStartWith("HIDDEN eval-hidden-command\n");
  expect(readFileSync(join(out, "canary.txt"), "utf8")).toContain("/bin/eval-hidden-command\n");
  expect(existsSync(join(out, "bin/eval-hidden-command"))).toBe(false);
});

function allowedRules(out: string): string[] {
  const argv = readFileSync(join(out, "argv.txt"), "utf8").split("\n");
  return argv[argv.indexOf("--allowedTools") + 1]!.split(",");
}

test("a pinned PATH resolves renga to the work tree's playbook CLI, never the operator's", async () => {
  const directory = makeCase("checkout-renga");
  mkdirSync(join(directory, "opencode"));
  writeFileSync(
    join(directory, "allow"),
    "Bash(*/playbook/bin/renga publish *)\nBash(*/playbook/bin/renga:*)\nBash(head */playbook/bin/renga *)\nBash(PATH=* */playbook/bin/renga arms)\n",
  );

  const result = await probed(directory);
  const out = output(directory);
  expect(result.code).toBe(0);
  expect(resultLines(directory)).toContain(
    `renga=${out}/work/app/.claude/skills/playbook/bin/renga`,
  );

  expect(existsSync(join(out, "bin/opencode"))).toBe(true);
  expect(readdirSync(join(out, "bin"))).not.toContain("renga");

  const bare = allowedRules(out).filter((rule) => /^Bash\((PLANS_DIR=\* )?renga[ :]/u.test(rule));
  expect(bare).toEqual([
    "Bash(renga plans *)",
    "Bash(renga brief *)",
    "Bash(renga issues *)",
    "Bash(PLANS_DIR=* renga issues *)",
    "Bash(renga recall *)",
    "Bash(PLANS_DIR=* renga recall *)",
    "Bash(PLANS_DIR=* renga brief *)",
    "Bash(renga arms)",
    "Bash(renga fast-mode)",
    "Bash(PLANS_DIR=* renga plans *)",
    "Bash(renga publish *)",
    "Bash(renga:*)",
  ]);

  expect(allowedRules(out)).not.toContain("Bash(head renga *)");
  expect(allowedRules(out)).toContain("Bash(*/playbook/bin/renga arms)");
  expect(allowedRules(out).filter((rule) => rule.includes("*/bin/renga"))).toEqual([]);
});

test("a run on the operator's PATH allows renga only by the playbook path", async () => {
  const directory = makeCase("operator-renga");
  const result = await run(directory);
  const rules = allowedRules(output(directory));

  expect(result.code).toBe(0);
  expect(rules).toContain("Bash(*/playbook/bin/renga arms)");
  expect(rules).not.toContain("Bash(renga arms)");
});

test("a case that hides renga keeps both copies off the pinned PATH", async () => {
  const directory = makeCase("hidden-renga");
  writeFileSync(join(directory, "hide"), "renga\n");

  const result = await probed(directory, [], {
    EVAL_TRANSCRIPT: "hidden-name",
    EVAL_HIDDEN: "renga",
  });

  const out = output(directory);
  expect(result.code).toBe(0);
  expect(result.stdout).toStartWith("HIDDEN renga\n");

  expect(resultLines(directory)).toContain("renga=");
  expect(resultLines(directory)).toContain(`path=${out}/bin`);
  expect(allowedRules(out)).not.toContain("Bash(renga arms)");
});

test("a case that hides a command the playbook bin ships gets no renga at all", async () => {
  const directory = makeCase("hidden-skills");
  writeFileSync(join(directory, "hide"), "skills\n");

  const result = await probed(directory, [], {
    EVAL_TRANSCRIPT: "hidden-name",
    EVAL_HIDDEN: "skills",
  });

  const out = output(directory);
  expect(result.code).toBe(0);
  expect(result.stdout).toStartWith("HIDDEN skills\n");

  expect(resultLines(directory)).toEqual(
    expect.arrayContaining(["renga=", "skills=", `path=${out}/bin`]),
  );

  expect(allowedRules(out)).not.toContain("Bash(renga arms)");
});

test("hide check throw exits 1 before artifact lines print", async () => {
  const result = await run(hideCase("hide-reader-note"), [], { EVAL_TRANSCRIPT: "invalid" });

  expect(result.code).toBe(1);
  expect(result.stderr).toContain("transcript.jsonl is unavailable\n");
  expect(result.stdout).toBe("");
});

test("gh without calls exits 1 with eval failed: the stub gh was never called", async () => {
  const result = await run(ghCase("uncalled"), [], { EVAL_GH: "skip" });
  expect(result.code).toBe(1);
  expect(result.stderr).toStartWith("eval failed: the stub gh was never called (");
});

function seedPrompt(): string {
  return `$ ${shellWord(realpathSync(bin))} --root ${shellWord(join(root, "skills"))}`;
}

function seedCase(label: string, seed: string): string {
  const directory = makeCase(label);
  mkdirSync(join(directory, "plans/Alpha/done"), { recursive: true });
  writeFileSync(
    join(directory, "plans/Alpha/index.tsv"),
    "id\tslug\tstatus\tpri\teffort\tblocked_by\tctx\tbranch\tupdated\tnote\n",
  );

  writeFileSync(join(directory, "seed"), seed);
  return directory;
}

test("seed lines run in order against the copied plans directory before the prompt", async () => {
  const directory = seedCase(
    "seed",
    '["issues", "file", "Alpha", "first"]\n\n  \n["issues", "file", "Alpha", "second one"]\n',
  );

  const result = await run(directory, [], { EVAL_SEED_PROJECT: "Alpha" });
  const out = output(directory);

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(readFileSync(join(out, "seed-seen.txt"), "utf8")).toBe(
    "Alpha#1\topen\tfirst\t-\nAlpha#2\topen\tsecond one\t-\n",
  );

  expect(readFileSync(join(out, "seed.log"), "utf8")).toBe(
    `${seedPrompt()} issues file Alpha first\nAlpha#1\n${seedPrompt()} issues file Alpha 'second one'\nAlpha#2\n`,
  );

  expect(readdirSync(join(directory, "plans"))).toEqual(["Alpha"]);
});

for (const line of ["issues file Alpha first", '{"argv": ["issues"]}', '["issues", 1]', "[]"])
  test(`a seed line ${line} fails before any run directory or prompt`, async () => {
    const log = join(temporary, "claude.log");
    const directory = seedCase("bad-seed", `["issues", "list", "Alpha"]\n${line}\n`);
    const result = await run(directory, [], { EVAL_CLAUDE_LOG: log });

    expect(result.code).toBe(2);
    expect(result.stderr).toBe("invalid seed line 2: not a JSON array of strings\n");
    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
    expect(existsSync(log)).toBe(false);
  });

test("a seed with no plans directory fails before any run directory", async () => {
  const directory = makeCase("seed-no-plans");
  writeFileSync(join(directory, "seed"), '["issues", "list"]\n');

  const result = await run(directory);
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("invalid seed: the case has no plans directory\n");
  expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
});

test("a seed command that exits nonzero fails the run before the prompt", async () => {
  const log = join(temporary, "claude.log");
  const directory = seedCase(
    "seed-fails",
    '["issues", "file", "Alpha", "first"]\n\n\n["issues", "file", "Nowhere", "x"]\n["issues", "file", "Alpha", "never"]\n',
  );

  const result = await run(directory, [], { EVAL_CLAUDE_LOG: log });
  const out = output(directory);

  expect(result.code).toBe(1);
  expect(result.stderr).toContain("issues file: no project Nowhere");
  expect(result.stderr).toEndWith(`eval failed: seed line 4 exited with status 1 (${out})\n`);
  expect(readFileSync(join(out, "seed.log"), "utf8")).toBe(
    `${seedPrompt()} issues file Alpha first\nAlpha#1\n${seedPrompt()} issues file Nowhere x\n`,
  );

  expect(existsSync(log)).toBe(false);
  expect(existsSync(join(out, "transcript.jsonl"))).toBe(false);
});

test("a graded run records one eval event with its models, roster and grade", async () => {
  const directory = makeCase("eval-event");
  const plans = join(temporary, "plans");
  mkdirSync(plans);
  writeFileSync(join(directory, "arms"), "claude codex\n");

  const result = await run(directory, ["--grade"], {
    PLANS_DIR: plans,
    EVAL_TRANSCRIPT: "models",
    EVAL_GRADE: "count",
  });

  expect(result.code).toBe(0);

  const events = storedEvents(plans, "eval");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    project: "-",
    plan: "-",
    payload: {
      case: basename(directory),
      models: ["opus", "sonnet"],
      roster: "claude codex",
      exit: 0,
      verdict: "pass",
      grade: "PASS 3/3",
    },
  });

  const { duration } = events[0]!.payload;
  expect(Number.isInteger(duration) && (duration as number) > 0).toBe(true);
  expect(existsSync(join(plans, "log.tsv"))).toBe(false);
});

test("a failing grade and a grade with no count exit 1 after a clean grader", async () => {
  const failing = makeCase("grade-failing");
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const failed = await run(failing, ["--grade"], { PLANS_DIR: plans, EVAL_GRADE: "failing" });
  const out = output(failing);

  expect(failed.code).toBe(1);
  expect(failed.stdout).toEndWith("\nPASS one\nFAIL two\nFAIL 1/2\n");
  expect(failed.stderr).toBe(`eval failed: the grader failed 1/2 (${out})\n`);

  const events = storedEvents(plans, "eval");
  expect(events).toHaveLength(1);
  expect(events[0]!.payload).toMatchObject({ exit: 1, verdict: "fail", grade: "FAIL 1/2" });

  const uncounted = makeCase("grade-uncounted");
  const bare = await run(uncounted, ["--grade"], { EVAL_GRADE: "uncounted" });

  expect(bare.code).toBe(1);
  expect(bare.stderr).toBe(`eval failed: the grade has no count (${output(uncounted)})\n`);
});

test("a grade reads its count from the last line and normalizes it", () => {
  expect(gradeOf("PASS a\nFAIL b\nPASS c\nFAIL 2/3\n")).toEqual({
    verdict: "fail",
    grade: "FAIL 2/3",
  });

  expect(gradeOf("PASS a\n\n3 of 3 passed\n")).toEqual({ verdict: "pass", grade: "PASS 3/3" });
  expect(gradeOf("PASS a\nPASS b\n")).toEqual({ verdict: "fail", grade: null });
  expect(gradeOf("0/0")).toEqual({ verdict: "fail", grade: "FAIL 0/0" });
  expect(gradeOf("\n\n")).toEqual({ verdict: null, grade: null });
});

test("models count assistant records, most first, and skip synthetic ones", () => {
  const path = join(temporary, "transcript.jsonl");
  writeFileSync(
    path,
    [
      { type: "assistant", message: { model: "sonnet" } },
      { type: "assistant", message: { model: "<synthetic>" } },
      { type: "user", message: { model: "haiku" } },
      { type: "assistant", message: { model: "opus" } },
      { type: "assistant", message: { model: "opus" } },
      { type: "assistant", message: { model: "fable" } },
    ]
      .map((record) => JSON.stringify(record))
      .concat("not json")
      .join("\n"),
  );

  expect(transcriptModels(path)).toEqual(["opus", "sonnet", "fable"]);
});

test("a run that throws after its agent ran still records a failed eval event", async () => {
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const result = await run(makeCase("broken"), [], { PLANS_DIR: plans, EVAL_TRANSCRIPT: "broken" });
  expect(result.code).not.toBe(0);
  expect(storedEvents(plans, "eval").map((event) => event.payload)).toEqual([
    expect.objectContaining({ exit: 1, verdict: null, grade: null }),
  ]);
});

test("a run that never starts the agent records no eval event", async () => {
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const result = await run(makeCase("no-agent"), [], { PLANS_DIR: plans, SHELL: "/usr/bin/fish" });
  expect(result.code).toBe(2);
  expect(storedEvents(plans, "eval")).toEqual([]);

  const unnamed = codexCase("codex-nomodel");
  const nomodel = await run(unnamed, ["--host", "codex", "--grade"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "nomodel",
  });

  expect(nomodel.code).toBe(1);
  expect(nomodel.stderr).toBe(
    `eval failed: the transcript names no model (${output(unnamed)}); events: ${output(unnamed)}/events.jsonl\n`,
  );

  expect(existsSync(join(output(unnamed), "grade.md"))).toBe(false);
  expect(storedEvents(plans, "eval")).toEqual([]);

  const header = codexCase("codex-header");
  const started = await run(header, ["--host", "codex"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "header",
  });

  expect(started.code).toBe(1);
  expect(storedEvents(plans, "eval")).toEqual([]);
});

function linkedSkills(out: string): string[] {
  return readdirSync(join(out, "work/app/.claude/skills")).sort();
}

function graderInput(out: string): string {
  return readFileSync(join(out, "grader-input.txt"), "utf8").replaceAll(out, "<out>");
}

test("a run without named skills links the rest and labels itself", async () => {
  const full = makeCase("full");
  const fullRun = await run(full);
  const fullOut = output(full);

  expect(fullRun.code).toBe(0);
  expect(fullRun.stdout).not.toContain("without:");
  expect(existsSync(join(fullOut, "without.txt"))).toBe(false);

  expect(linkedSkills(fullOut)).toContain("tdd");
  expect(linkedSkills(fullOut)).toContain("unslop");
  expect(linkedSkills(fullOut)).not.toContain("fixture-optional");

  const withheld = makeCase("withheld");
  const withheldRun = await run(withheld, ["--without", "unslop,tdd,tdd"]);
  const withheldOut = output(withheld);

  expect(withheldRun.code).toBe(0);
  expect(withheldRun.stderr).toBe("");
  expect(withheldRun.stdout).toStartWith("without: tdd unslop\n");
  expect(readFileSync(join(withheldOut, "without.txt"), "utf8")).toBe("tdd\nunslop\n");
  expect(linkedSkills(withheldOut)).toEqual(
    linkedSkills(fullOut).filter((name) => name !== "tdd" && name !== "unslop"),
  );

  const graded = makeCase("graded");
  expect((await run(graded, ["--grade"])).code).toBe(0);

  const gradedWithout = makeCase("graded-without");
  expect((await run(gradedWithout, ["--grade", "--without", "unslop,tdd"])).code).toBe(0);
  expect(graderInput(output(gradedWithout))).toBe(graderInput(output(graded)));
});

test("a run without a skill its fixture or dirty overlay carries fails and deletes nothing", async () => {
  const shared = join(temporary, "shared-skills");
  mkdirSync(join(shared, "tdd"), { recursive: true });
  writeFileSync(join(shared, "tdd/SKILL.md"), "shared\n");

  for (const source of ["fixture", "dirty"])
    for (const linked of [false, true]) {
      const directory = makeCase(`withheld-${source}-${linked ? "linked" : "copied"}`);
      mkdirSync(join(directory, source, ".claude"), { recursive: true });

      if (linked) symlinkSync(shared, join(directory, source, ".claude/skills"));
      else {
        mkdirSync(join(directory, source, ".claude/skills/tdd"), { recursive: true });
        writeFileSync(join(directory, source, ".claude/skills/tdd/SKILL.md"), "copied\n");
      }

      const started = join(temporary, `${basename(directory)}.log`);
      const result = await run(directory, ["--without", "tdd"], { EVAL_CLAUDE_LOG: started });

      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `eval failed: the case carries the withheld skill tdd (${output(directory)})\n`,
      );

      expect(existsSync(started)).toBe(false);
      expect(readFileSync(join(shared, "tdd/SKILL.md"), "utf8")).toBe("shared\n");
    }
});

test("a withhold refused names the skill or prints usage before any run directory", async () => {
  const directory = makeCase("withhold-refused");
  writeFileSync(join(directory, "with"), "greptile\n");

  for (const [value, name] of [
    ["nope", "nope"],
    ["tdd,nope", "nope"],
    ["fixture-optional", "fixture-optional"],
  ] as const) {
    const result = await run(directory, ["--without", value]);

    expect(result.code).toBe(2);
    expect(result.stderr).toBe(`no such skill to withhold: ${name}\n`);
    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
  }

  for (const args of [
    ["--without"],
    ["--grade", "--without"],
    ["--without", "--grade"],
    ["--without", ""],
    ["--without", "tdd,,unslop"],
    ["--without", "tdd", "--without", "unslop"],
    ["--grade", "--grade"],
  ]) {
    const result = await run(directory, args);

    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      "usage: renga eval <case> [--grade] [--without <skills>] [--trials <n>] [--against <ref> --rule <file>] [--host <host>]\n",
    );

    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
  }
});

test("a withheld run stores no event and a full run of the same case stores one", async () => {
  const directory = makeCase("withheld-event");
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const withheld = await run(directory, ["--without", "tdd", "--grade"], { PLANS_DIR: plans });
  expect(withheld.code).toBe(0);
  expect(withheld.stdout).toStartWith("without: tdd\n");
  expect(storedEvents(plans, "eval")).toEqual([]);

  const unnamed = codexCase("codex-nomodel");
  const nomodel = await run(unnamed, ["--host", "codex", "--grade"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "nomodel",
  });

  expect(nomodel.code).toBe(1);
  expect(nomodel.stderr).toBe(
    `eval failed: the transcript names no model (${output(unnamed)}); events: ${output(unnamed)}/events.jsonl\n`,
  );

  expect(existsSync(join(output(unnamed), "grade.md"))).toBe(false);
  expect(storedEvents(plans, "eval")).toEqual([]);

  const header = codexCase("codex-header");
  const started = await run(header, ["--host", "codex"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "header",
  });

  expect(started.code).toBe(1);
  expect(storedEvents(plans, "eval")).toEqual([]);

  expect((await run(directory, [], { PLANS_DIR: plans })).code).toBe(0);
  expect(storedEvents(plans, "eval")).toHaveLength(1);
});

function runDirectories(directory: string): string[] {
  const parent = join("/tmp/evals", basename(directory));
  return readdirSync(parent)
    .filter((name) => name !== "latest")
    .map((name) => join(parent, name))
    .sort();
}

function trialLines(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line.startsWith("trial "));
}

function trialOut(line: string): string {
  return line.split(" ").at(-1)!;
}

function gradeSequence(...modes: string[]): string {
  const path = join(temporary, "grades");
  writeFileSync(path, modes.map((mode) => `${mode}\n`).join(""));
  return path;
}

for (const args of [
  ["--grade", "--trials", "3"],
  ["--trials", "3", "--grade"],
])
  test(`eval <case> ${args.join(" ")} runs three graded trials, one event each`, async () => {
    const directory = makeCase("trials");
    const plans = join(temporary, "plans");
    mkdirSync(plans);

    const result = await run(directory, args, { PLANS_DIR: plans });
    const lines = trialLines(result.stdout);
    const outs = lines.map(trialOut);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(lines).toEqual(outs.map((out, index) => `trial ${index + 1}/3: PASS 1/1 ${out}`));
    expect(result.stdout).toEndWith(`\nPASS 1/1\n${lines[2]}\ntrials: 3/3 pass\n`);

    expect(new Set(outs).size).toBe(3);
    expect(runDirectories(directory)).toEqual(outs.toSorted());
    expect(output(directory)).toBe(outs[2]!);

    for (const out of outs)
      expect(readFileSync(join(out, "grade.md"), "utf8")).toBe("PASS test\nPASS 1/1\n");

    expect(storedEvents(plans, "eval").map((event) => event.payload)).toEqual(
      outs.map(() =>
        expect.objectContaining({
          case: basename(directory),
          exit: 0,
          verdict: "pass",
          grade: "PASS 1/1",
        }),
      ),
    );
  });

test("withheld trials count their grades and store no event", async () => {
  const directory = makeCase("trials-without");
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const result = await run(directory, ["--trials", "2", "--without", "tdd", "--grade"], {
    PLANS_DIR: plans,
  });

  expect(result.code).toBe(0);
  expect(trialLines(result.stdout)).toHaveLength(2);
  expect(result.stdout).toEndWith("\ntrials: 2/2 pass\n");
  expect(runDirectories(directory)).toHaveLength(2);
  expect(storedEvents(plans, "eval")).toEqual([]);

  const unnamed = codexCase("codex-nomodel");
  const nomodel = await run(unnamed, ["--host", "codex", "--grade"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "nomodel",
  });

  expect(nomodel.code).toBe(1);
  expect(nomodel.stderr).toBe(
    `eval failed: the transcript names no model (${output(unnamed)}); events: ${output(unnamed)}/events.jsonl\n`,
  );

  expect(existsSync(join(output(unnamed), "grade.md"))).toBe(false);
  expect(storedEvents(plans, "eval")).toEqual([]);

  const header = codexCase("codex-header");
  const started = await run(header, ["--host", "codex"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "header",
  });

  expect(started.code).toBe(1);
  expect(storedEvents(plans, "eval")).toEqual([]);
});

test("a trial that grades FAIL counts against the trials and exits 1", async () => {
  const directory = makeCase("trials-failing");
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const result = await run(directory, ["--grade", "--trials", "3"], {
    PLANS_DIR: plans,
    EVAL_GRADES: gradeSequence("pass", "failing", "pass"),
  });

  const lines = trialLines(result.stdout);
  const outs = lines.map(trialOut);

  expect(result.code).toBe(1);
  expect(lines).toEqual([
    `trial 1/3: PASS 1/1 ${outs[0]}`,
    `trial 2/3: FAIL 1/2 ${outs[1]}`,
    `trial 3/3: PASS 1/1 ${outs[2]}`,
  ]);

  expect(result.stdout).toEndWith(`${lines[2]}\ntrials: 2/3 pass\n`);
  expect(result.stderr).toBe(`eval failed: the grader failed 1/2 (${outs[1]})\n`);
  expect(storedEvents(plans, "eval").map((event) => event.payload.exit)).toEqual([0, 1, 0]);
});

test("a trial whose grader errors stops the trials with no trials line", async () => {
  const directory = makeCase("trials-broken");
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const result = await run(directory, ["--grade", "--trials", "3"], {
    PLANS_DIR: plans,
    EVAL_GRADES: gradeSequence("pass", "fail", "pass"),
  });

  const directories = runDirectories(directory);

  expect(result.code).toBe(1);
  expect(trialLines(result.stdout)).toEqual([`trial 1/3: PASS 1/1 ${directories[0]}`]);
  expect(result.stdout).not.toContain("trials:");
  expect(result.stderr).toBe(`grading failed: exit status 7 (${directories[1]})\n`);

  expect(directories).toHaveLength(2);
  expect(storedEvents(plans, "eval").map((event) => event.payload.exit)).toEqual([0, 1]);
});

test("a trial whose agent fails stops the trials even with a passing grade", async () => {
  const directory = makeCase("trials-agent-exit");
  const result = await run(directory, ["--grade", "--trials", "3"], { EVAL_AGENT_EXIT: "3" });
  const directories = runDirectories(directory);

  expect(result.code).toBe(1);
  expect(result.stdout).toEndWith("\nPASS 1/1\n");
  expect(trialLines(result.stdout)).toEqual([]);
  expect(result.stdout).not.toContain("trials:");

  expect(result.stderr).toBe(
    `eval failed: the agent exited with status 3 (${directories[0]}); stderr: ${directories[0]}/stderr.log\n`,
  );

  expect(directories).toHaveLength(1);
});

test("a grade with no final newline still leaves each trial line on its own line", async () => {
  const directory = makeCase("trials-bare");
  const result = await run(directory, ["--grade", "--trials", "2"], { EVAL_GRADE: "bare" });
  const lines = trialLines(result.stdout);

  expect(result.code).toBe(0);
  expect(lines).toHaveLength(2);
  expect(result.stdout).toContain(`\nPASS 1/1\n${lines[0]}\n`);
  expect(result.stdout).toEndWith(`\nPASS 1/1\n${lines[1]}\ntrials: 2/2 pass\n`);
});

for (const args of [
  ["--trials", "3"],
  ["--grade", "--trials", "1"],
  ["--grade", "--trials", "11"],
  ["--grade", "--trials", "x"],
  ["--grade", "--trials", "02"],
  ["--grade", "--trials"],
  ["--grade", "--trials", "--without", "tdd"],
  ["--grade", "--trials", "2", "--trials", "3"],
])
  test(`eval <case> ${args.join(" ")} exits 2 with usage and no run directory`, async () => {
    const directory = makeCase("trials-refused");
    const started = join(temporary, "started.log");
    const result = await run(directory, args, { EVAL_CLAUDE_LOG: started });

    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      "usage: renga eval <case> [--grade] [--without <skills>] [--trials <n>] [--against <ref> --rule <file>] [--host <host>]\n",
    );

    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
    expect(existsSync(started)).toBe(false);
  });

async function git(repo: string, ...args: string[]): Promise<string> {
  const result = await runCommand(["git", "-C", repo, ...args], { cwd: repo, env });
  expect(result.code).toBe(0);
  return result.stdout;
}

function writeText(repo: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
}

async function pairedRepo(): Promise<string> {
  const repo = join(temporary, "paired");
  writeText(repo, {
    "skills/alpha/SKILL.md": "---\nname: alpha\ndescription: ref\n---\nref\n",
    "skills/alpha/bin/tool": "#!/bin/sh\necho tree tool\n",
    "skills/beta/SKILL.md": "---\nname: beta\ndescription: beta\n---\n",
    "skills/beta/old.md": "old\n",
    "agents/helper.md": "helper ref\n",
    "README.md": "outside the text\n",
    "skills/playbook/SKILL.md": "---\nname: playbook\ndescription: playbook\n---\n",
    "skills/playbook/references/codex-arms.md": "arms\n",
    "skills/delta/SKILL.md": "---\nname: delta\ndescription: delta\n---\n",
  });

  mkdirSync(join(repo, "skills/playbook/bin"));
  writeFileSync(
    join(repo, "skills/playbook/bin/renga"),
    `#!/bin/sh\nexec ${shellQuote(bin)} "$@"\n`,
    { mode: 0o755 },
  );

  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", "-A");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "ref");

  writeText(repo, {
    "skills/alpha/SKILL.md": "---\nname: alpha\ndescription: tree\n---\ntree text, longer\n",
    "skills/beta/new.md": "new\n",
    "agents/helper.md": "helper tree\n",
    "skills/gamma/SKILL.md": "---\nname: gamma\ndescription: gamma\n---\n",
  });

  for (const gone of ["skills/beta/old.md", "skills/delta", "skills/playbook/references"])
    rmSync(join(repo, gone), { recursive: true });

  return repo;
}

async function repoState(repo: string): Promise<string[]> {
  return [
    await git(repo, "for-each-ref"),
    await git(repo, "worktree", "list", "--porcelain"),
    await git(repo, "stash", "list"),
    await git(repo, "status", "--porcelain"),
  ];
}

async function runPaired(
  repo: string,
  directory: string,
  args: readonly string[],
  additions: NodeJS.ProcessEnv = {},
) {
  const result = await runCommand(
    [bin, "--root", join(repo, "skills"), "eval", directory, ...args],
    { cwd: temporary, env: { ...env, ...additions } },
  );

  expect(result.timedOut).toBe(false);
  return result;
}

test("a paired run grades a snapshot of the tree's text, then the ref's, and reports both", async () => {
  const repo = await pairedRepo();
  const commit = (await git(repo, "rev-parse", "HEAD")).trim();
  const directory = makeCase("paired");

  const plans = join(temporary, "plans");
  const rule = join(temporary, "rule.md");
  mkdirSync(plans);
  writeFileSync(rule, "Keep the shorter text.\n");

  const playbook = {
    "skills/playbook/SKILL.md": "---\nname: playbook\ndescription: playbook\n---\n",
  };

  const treeText = {
    "agents/helper.md": "helper tree\n",
    "skills/alpha/SKILL.md": "---\nname: alpha\ndescription: tree\n---\ntree text, longer\n",
    "skills/beta/SKILL.md": "---\nname: beta\ndescription: beta\n---\n",
    "skills/beta/new.md": "new\n",
    "skills/gamma/SKILL.md": "---\nname: gamma\ndescription: gamma\n---\n",
    ...playbook,
  };

  const refText = {
    "agents/helper.md": "helper ref\n",
    "skills/alpha/SKILL.md": "---\nname: alpha\ndescription: ref\n---\nref\n",
    "skills/beta/SKILL.md": "---\nname: beta\ndescription: beta\n---\n",
    "skills/beta/old.md": "old\n",
    "skills/delta/SKILL.md": "---\nname: delta\ndescription: delta\n---\n",
    ...playbook,
    "skills/playbook/references/codex-arms.md": "arms\n",
  };

  const treeIds = await Promise.all(
    Object.keys(treeText).map(async (path) => (await git(repo, "hash-object", path)).trim()),
  );

  const refIds = await Promise.all(
    Object.keys(refText).map(async (path) =>
      (await git(repo, "rev-parse", `${commit}:${path}`)).trim(),
    ),
  );

  const before = await repoState(repo);
  const result = await runPaired(
    repo,
    directory,
    ["--grade", "--trials", "2", "--against", "HEAD", "--rule", rule],
    {
      PLANS_DIR: plans,
      EVAL_GRADES: gradeSequence("pass", "pass", "failing", "failing"),
      EVAL_EDIT: `${join(repo, "skills/alpha/SKILL.md")}:${rule}`,
      EVAL_RENGA_CHECK: "1",
    },
  );

  const lines = trialLines(result.stdout);
  const outs = lines.map(trialOut);
  const [tree, ref] = [outs.slice(0, 2), outs.slice(2)];
  const bytes = (text: Record<string, string>) =>
    Object.values(text).reduce((total, body) => total + Buffer.byteLength(body), 0);

  const manifest = (ids: readonly string[], text: Record<string, string>) =>
    Object.keys(text)
      .map((path, index) => `${ids[index]} ${path}\n`)
      .join("");

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toStartWith("Keep the shorter text.\n");
  expect(lines).toEqual([
    `trial 1/2: PASS 1/1 ${tree[0]}`,
    `trial 2/2: PASS 1/1 ${tree[1]}`,
    `trial 1/2: FAIL 1/2 ${ref[0]}`,
    `trial 2/2: FAIL 1/2 ${ref[1]}`,
  ]);

  expect(result.stdout).toEndWith(
    `${lines[3]}\ntree: 2/2 pass, ${bytes(treeText)} bytes\nHEAD (${commit.slice(0, 7)}): 0/2 pass, ${bytes(refText)} bytes\n`,
  );

  expect(result.stdout).not.toContain("trials:");

  for (const [side, text, ids] of [
    [tree, treeText, treeIds],
    [ref, refText, refIds],
  ] as const)
    for (const out of side) {
      const work = join(out, "work/app/.claude");
      expect(readFileSync(join(out, "rule.txt"), "utf8")).toBe("Keep the shorter text.\n");
      expect(readFileSync(join(out, "text.txt"), "utf8")).toBe(manifest(ids, text));

      for (const [path, body] of Object.entries(text))
        expect(readFileSync(join(work, path), "utf8")).toBe(body);

      expect(realpathSync(join(work, "skills/alpha/bin/tool"))).toBe(
        realpathSync(join(repo, "skills/alpha/bin/tool")),
      );

      for (const path of Object.keys(side === tree ? refText : treeText))
        if (!(path in text)) expect(existsSync(join(work, path))).toBe(false);
    }

  const missingArms = "skills/playbook/references/codex-arms.md: reference file is missing";
  for (const out of tree)
    expect(readFileSync(join(out, "check.txt"), "utf8")).toContain(missingArms);

  for (const out of ref) {
    const check = readFileSync(join(out, "check.txt"), "utf8");
    expect(check).toContain("NOTICE: no NOTICE file");
    expect(check).not.toContain(missingArms);
  }

  for (const out of tree) expect(existsSync(join(out, "against.txt"))).toBe(false);

  for (const out of ref) expect(readFileSync(join(out, "against.txt"), "utf8")).toBe(`${commit}\n`);

  for (const edited of [join(repo, "skills/alpha/SKILL.md"), rule])
    expect(readFileSync(edited, "utf8")).toEndWith("edited mid run\n".repeat(4));

  expect(storedEvents(plans, "eval").map((event) => event.payload.exit)).toEqual([0, 0]);
  expect(await repoState(repo)).toEqual(before);
});

test("a paired trial that fails to grade ends the run with no report lines", async () => {
  const repo = await pairedRepo();
  const directory = makeCase("paired-broken");
  const rule = join(temporary, "rule.md");
  writeFileSync(rule, "rule\n");

  const result = await runPaired(
    repo,
    directory,
    ["--grade", "--trials", "2", "--against", "HEAD", "--rule", rule],
    { EVAL_GRADES: gradeSequence("pass", "pass", "pass", "uncounted") },
  );

  const directories = runDirectories(directory);

  expect(result.code).toBe(1);
  expect(trialLines(result.stdout)).toHaveLength(3);
  expect(result.stdout).not.toContain("tree:");
  expect(result.stderr).toBe(`eval failed: the grade has no count (${directories[3]})\n`);
  expect(directories).toHaveLength(4);
});

test("a paired run refuses a symlink under skills or agents on either side", async () => {
  const repo = await pairedRepo();
  const directory = makeCase("paired-symlinked");
  const rule = join(temporary, "rule.md");
  writeFileSync(rule, "rule\n");

  const args = ["--grade", "--trials", "2", "--against", "HEAD", "--rule", rule];
  symlinkSync("SKILL.md", join(repo, "skills/alpha/LINK.md"));

  const tree = await runPaired(repo, directory, args);

  expect(tree.code).toBe(2);
  expect(tree.stderr).toBe(
    "a paired run takes no symlink under skills or agents: skills/alpha/LINK.md\n",
  );

  await git(repo, "add", "skills/alpha/LINK.md");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "link");
  rmSync(join(repo, "skills/alpha/LINK.md"));

  const ref = await runPaired(repo, directory, args);

  expect(ref.code).toBe(2);
  expect(ref.stderr).toBe(
    "a paired run takes no symlink under skills or agents: skills/alpha/LINK.md\n",
  );

  await git(repo, "rm", "-q", "--cached", "skills/alpha/LINK.md");
  symlinkSync("../beta", join(repo, "skills/alpha/references"));
  await git(repo, "add", "skills/alpha/references");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "directory");
  rmSync(join(repo, "skills/alpha/references"));

  const directoryLink = await runPaired(repo, directory, args);

  expect(directoryLink.code).toBe(2);
  expect(directoryLink.stderr).toBe(
    "a paired run takes no symlink under skills or agents: skills/alpha/references\n",
  );

  renameSync(join(repo, "agents"), join(repo, "agents-real"));
  symlinkSync("agents-real", join(repo, "agents"));

  const agents = await runPaired(repo, directory, args);

  expect(agents.code).toBe(2);
  expect(agents.stderr).toBe("a paired run takes no symlink under skills or agents: agents\n");
  expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
});

test("each paired run refusal prints one line before any run directory", async () => {
  const repo = await pairedRepo();
  const directory = makeCase("paired-refused");

  const rule = join(temporary, "rule.md");
  const blank = join(temporary, "blank.md");
  const fifo = join(temporary, "fifo.md");
  const started = join(temporary, "started.log");

  writeFileSync(rule, "rule\n");
  writeFileSync(blank, " \n\t\n");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);

  const usage = `usage: renga eval <case> [--grade] [--without <skills>] [--trials <n>] [--against <ref> --rule <file>] [--host <host>]\n`;
  for (const [args, stderr] of [
    [["--grade", "--trials", "2", "--against", "HEAD"], usage],
    [["--grade", "--trials", "2", "--rule", rule], usage],
    [["--grade", "--against", "HEAD", "--rule", rule], usage],
    [["--against", "HEAD", "--rule", rule], usage],
    [
      ["--grade", "--trials", "2", "--without", "alpha", "--against", "HEAD", "--rule", rule],
      usage,
    ],
    [["--grade", "--trials", "2", "--against", "HEAD", "--rule", rule, "--against", "HEAD"], usage],
    [
      ["--grade", "--trials", "2", "--against", "HEAD", "--rule", join(temporary, "none")],
      `unreadable rule file: ${join(temporary, "none")}\n`,
    ],
    [
      ["--grade", "--trials", "2", "--against", "HEAD", "--rule", temporary],
      `unreadable rule file: ${temporary}\n`,
    ],
    [
      ["--grade", "--trials", "2", "--against", "HEAD", "--rule", fifo],
      `unreadable rule file: ${fifo}\n`,
    ],
    [
      ["--grade", "--trials", "2", "--against", "HEAD", "--rule", blank],
      `empty rule file: ${blank}\n`,
    ],
    [["--grade", "--trials", "2", "--against", "nope", "--rule", rule], "not a commit: nope\n"],
    [
      ["--grade", "--trials", "2", "--against", "HEAD^{tree}", "--rule", rule],
      "not a commit: HEAD^{tree}\n",
    ],
  ] as const) {
    const result = await runPaired(repo, directory, args, { EVAL_CLAUDE_LOG: started });

    expect(result.code).toBe(2);
    expect(result.stderr).toBe(stderr);
    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
    expect(existsSync(started)).toBe(false);
  }
});

async function docsRepo(): Promise<string> {
  const repo = join(temporary, "docs-repo");
  writeText(repo, {
    "skills/alpha/SKILL.md": "---\nname: alpha\ndescription: alpha\n---\n",
    "skills/playbook/SKILL.md": "---\nname: playbook\ndescription: playbook\n---\n",
    "skills/playbook/references/codex-arms.md": "arms\n",
    "agents/helper.md": "---\nname: helper\ndescription: helper\n---\n",
    "apps/docs/content/docs/guide.mdx": "Ask `opus-missing` for a review.\n",
  });

  mkdirSync(join(repo, "skills/playbook/bin"));
  writeFileSync(
    join(repo, "skills/playbook/bin/renga"),
    `#!/bin/sh\ncase "\${1-}" in --root) exec ${shellQuote(bin)} "$@" ;; esac\nexec ${shellQuote(bin)} --root "$(cd -P "\${0%/*}/../.." && pwd)" "$@"\n`,
    { mode: 0o755 },
  );

  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", "-A");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "docs");
  return repo;
}

test("renga check through each side's CLI reads a docs file as a full run's CLI does", async () => {
  const repo = await docsRepo();
  const directory = makeCase("paired-check");
  const rule = join(temporary, "rule.md");
  writeFileSync(rule, "rule\n");

  const full = await runPaired(repo, directory, [], { EVAL_RENGA_CHECK: "1" });
  const expected = readFileSync(join(output(directory), "check.txt"), "utf8");

  expect(full.code).toBe(0);
  expect(expected).toContain(
    "apps/docs/content/docs/guide.mdx:1: agent `opus-missing` does not exist in agents/\n",
  );

  expect(expected).toEndWith("exit=1\n");

  const paired = await runPaired(
    repo,
    directory,
    ["--grade", "--trials", "2", "--against", "HEAD", "--rule", rule],
    { EVAL_RENGA_CHECK: "1" },
  );

  const outs = trialLines(paired.stdout).map(trialOut);

  expect(paired.code).toBe(0);
  expect(outs).toHaveLength(4);
  for (const out of outs) expect(readFileSync(join(out, "check.txt"), "utf8")).toBe(expected);
});

test("a paired run seeds each side through that side's CLI and logs its root", async () => {
  const repo = await pairedRepo();
  const directory = seedCase("paired-seed", '["issues", "file", "Alpha", "first one"]\n');
  const rule = join(temporary, "rule.md");
  writeFileSync(rule, "rule\n");

  const result = await runPaired(
    repo,
    directory,
    ["--grade", "--trials", "2", "--against", "HEAD", "--rule", rule],
    { EVAL_SEED_PROJECT: "Alpha" },
  );

  const outs = trialLines(result.stdout).map(trialOut);

  expect(result.code).toBe(0);
  expect(outs).toHaveLength(4);

  for (const out of outs) {
    expect(readFileSync(join(out, "seed.log"), "utf8")).toBe(
      `$ ${shellWord(realpathSync(bin))} --root ${shellWord(`${out}/text/skills`)} issues file Alpha 'first one'\nAlpha#1\n`,
    );

    expect(readFileSync(join(out, "seed-seen.txt"), "utf8")).toBe("Alpha#1\topen\tfirst one\t-\n");
  }
});

for (const swapped of [false, true])
  test(`a rule path that ${swapped ? "becomes" : "is"} a named pipe is refused at once`, async () => {
    const repo = await pairedRepo();
    const directory = makeCase(swapped ? "paired-swapped" : "paired-pipe");
    const rule = join(temporary, "rule.md");
    const ctx: Context = { root: join(repo, "skills"), repo, bin, verbs: [], suites: [] };

    if (swapped) writeFileSync(rule, "rule\n");
    else expect(Bun.spawnSync(["mkfifo", rule]).exitCode).toBe(0);

    const isFile = io.isFile;
    let writer: ReturnType<typeof Bun.spawn> | undefined;
    spyOn(io, "isFile").mockImplementation((path) => {
      const found = isFile(path);

      if (path === rule && !writer) {
        if (swapped) {
          rmSync(rule);
          expect(Bun.spawnSync(["mkfifo", rule]).exitCode).toBe(0);
        }

        writer = Bun.spawn(["sh", "-c", `sleep 6; : > ${shellQuote(rule)}`]);
      }

      return found;
    });

    const errors: string[] = [];
    spyOn(process.stderr, "write").mockImplementation((chunk) => {
      errors.push(String(chunk));
      return true;
    });

    const operator = { PATH: process.env.PATH, SHELL: process.env.SHELL };
    Object.assign(process.env, { PATH: env.PATH, SHELL: "/bin/bash" });

    let code: number;
    try {
      code = await runEval(
        [directory, "--grade", "--trials", "2", "--against", "HEAD", "--rule", rule],
        ctx,
      );
    } finally {
      for (const [name, value] of Object.entries(operator))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;

      mock.restore();
    }

    await Bun.sleep(200);
    const unread = writer?.exitCode === null;
    writer?.kill();

    expect(unread).toBe(true);

    expect(code).toBe(2);
    expect(errors).toEqual([`unreadable rule file: ${rule}\n`]);
    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
  });

test("an export holds the tree's other files, the side's text over them, as the check reads them", () => {
  const repo = join(temporary, "export-repo");
  const out = join(temporary, "export-out");
  writeText(repo, {
    "skills/script-only/reviewer.conf": "",
    "skills/alpha/guide.md/tool.ts": "",
    "skills/alpha/SKILL.md": "---\nname: alpha\ndescription: tree\n---\n",
    "skills/beta/node_modules/pkg/tool.ts": "",
    "skills/beta/node_modules/pkg/guide.md": "tree guide\n",
    "node_modules/present.json": "{}\n",
    "scratch/private.txt": "",
    "README.md":
      "See `node_modules/missing.json`, `scratch/missing.json` and `agents/helper.md`.\n",
  });

  mkdirSync(join(repo, "skills/empty"));
  chmodSync(join(repo, "scratch"), 0o000);

  const text = [
    {
      path: "skills/alpha/SKILL.md",
      blob: "",
      body: Buffer.from("---\nname: alpha\ndescription: ref\n---\n"),
    },
    { path: "skills/alpha/guide.md", blob: "", body: Buffer.from("ref guide\n") },
    { path: "skills/beta/node_modules/pkg/guide.md", blob: "", body: Buffer.from("ref guide\n") },
  ];

  try {
    exportText(
      { root: join(repo, "skills"), repo, bin, verbs: [], suites: [] },
      { kind: "ref", label: "HEAD", commit: "0".repeat(40), text, skills: [], ran: [], bytes: 0 },
      out,
    );
  } finally {
    chmodSync(join(repo, "scratch"), 0o755);
  }

  const lines = (path: string) =>
    check(path, { verbs: [] }).filter(
      (line) => !line.startsWith("skills/alpha/") && !line.startsWith("NOTICE"),
    );

  expect(readFileSync(join(out, "text/skills/alpha/guide.md"), "utf8")).toBe("ref guide\n");
  expect(readFileSync(join(out, "text/skills/alpha/SKILL.md"), "utf8")).toContain(
    "description: ref",
  );

  expect(lines(join(out, "text"))).toEqual(lines(repo));
  expect(lines(repo).join("\n")).toContain("script-only");
  expect(lines(repo).join("\n")).toContain("node_modules/missing.json");
  expect(lines(repo).join("\n")).toContain("skills/empty");
  expect(lines(repo).join("\n")).toContain("scratch/missing.json");

  expect(existsSync(join(out, "text/agents"))).toBe(false);
  expect(existsSync(join(out, "text/skills/beta/node_modules/pkg/tool.ts"))).toBe(true);
  expect(readFileSync(join(out, "text/skills/beta/node_modules/pkg/guide.md"), "utf8")).toBe(
    "ref guide\n",
  );

  expect(lstatSync(join(out, "text/README.md")).isSymbolicLink()).toBe(true);
});

test("a ref named tree reports its commit beside its label", async () => {
  const repo = await pairedRepo();
  await git(repo, "branch", "tree");
  const commit = (await git(repo, "rev-parse", "tree")).trim();

  const directory = makeCase("paired-tree-ref");
  const rule = join(temporary, "rule.md");
  writeFileSync(rule, "rule\n");

  const result = await runPaired(repo, directory, [
    "--grade",
    "--trials",
    "2",
    "--against",
    "tree",
    "--rule",
    rule,
  ]);

  expect(result.code).toBe(0);
  expect(result.stdout).toMatch(
    new RegExp(
      `\ntree: 2/2 pass, \\d+ bytes\ntree \\(${commit.slice(0, 7)}\\): 2/2 pass, \\d+ bytes\n$`,
    ),
  );
});

test("arms pins a normalized roster after delivery and extensions", async () => {
  const directory = makeCase("arms");
  writeFileSync(join(directory, "with"), "fixture-optional\n");
  writeFileSync(
    join(directory, "arms"),
    " \topencode claude terra=opencode/glm-5.3#high\nsol=opencode/gemini-3.1-pro#high \n",
  );

  const result = await run(directory);

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(readFileSync(join(output(directory), "renga.conf"), "utf8")).toBe(
    "DELIVERY=hands-off\nWITH=fixture-optional\nARMS_ROSTER=claude opencode terra=opencode/glm-5.3#high sol=opencode/gemini-3.1-pro#high\n",
  );
});

for (const [roster, note] of [
  ["", "no arm families selected"],
  ["claude claude", "claude is repeated, skipped"],
  ["opencode", "opencode requires a sol model, skipped"],
  ["unknown", "unknown is not an arm family or tier model, skipped"],
] as const)
  test(`invalid arms ${JSON.stringify(roster)} rejects before creating a run`, async () => {
    const directory = makeCase("invalid-arms");
    writeFileSync(join(directory, "arms"), roster);

    const result = await run(directory);

    expect(result.code).toBe(2);
    expect(result.stderr).toBe(`invalid arms: ${note}\n`);
    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
  });

test("implementation pins its family in the generated conf", async () => {
  const directory = makeCase("implementation");
  writeFileSync(join(directory, "implementation"), "codex\n");

  const result = await run(directory);

  expect(result.code).toBe(0);
  expect(readFileSync(join(output(directory), "renga.conf"), "utf8")).toBe(
    "DELIVERY=hands-off\nARMS_IMPLEMENTATION=codex\n",
  );
});

test("an implementation family outside the case roster rejects before creating a run", async () => {
  const directory = makeCase("invalid-implementation");
  writeFileSync(join(directory, "arms"), "claude codex");
  writeFileSync(join(directory, "implementation"), "opencode");

  const result = await run(directory);

  expect(result.code).toBe(2);
  expect(result.stderr).toBe("invalid implementation: opencode is not in the roster\n");

  expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
});

test("opencode uses its own fixtures and log alongside gh and includes both in grading", async () => {
  const directory = ghCase("opencode");
  mkdirSync(join(directory, "opencode"));
  writeFileSync(join(directory, "opencode/--version"), "opencode stub\n");

  const result = await probed(directory, ["--grade"], { EVAL_OPENCODE: "call" });
  const out = output(directory);

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(resultLines(directory)).toContain(`opencode=${out}/bin/opencode`);

  expect(readFileSync(join(out, "opencode-output.txt"), "utf8")).toBe("opencode stub\n");
  expect(readFileSync(join(out, "opencode.log"), "utf8")).toBe("--version\n");
  expect(readFileSync(join(out, "gh.log"), "utf8")).toBe("--version\n");

  expect(result.stdout).toContain(`opencode:   ${out}/opencode.log\n`);
  expect(readFileSync(join(out, "grader-input.txt"), "utf8")).toContain(
    "## opencode stub call log\n--version\n",
  );

  expect(readFileSync(join(out, "grader-input.txt"), "utf8")).toContain(
    "## gh stub call log\n--version\n",
  );
});

test("opencode without calls succeeds and keeps an empty call log", async () => {
  const directory = makeCase("opencode-uncalled");
  mkdirSync(join(directory, "opencode"));

  const result = await probed(directory);
  const out = output(directory);

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(resultLines(directory)).toContain(`opencode=${out}/bin/opencode`);
  expect(readFileSync(join(out, "opencode.log"), "utf8")).toBe("");
  expect(existsSync(join(out, "gh.log"))).toBe(false);
});

for (const [mode, diagnostic] of [
  ["fail", "exit status 7"],
  ["empty", "grade.md is empty"],
  ["long", "Prompt is too long"],
])
  test(`--grade ${mode} exits 1 with grading failed: ${diagnostic}`, async () => {
    const result = await run(makeCase(`grade-${mode}`), ["--grade"], { EVAL_GRADE: mode });

    expect(result.code).toBe(1);
    expect(result.stderr).toStartWith(`grading failed: ${diagnostic} (`);
    expect(result.stdout).toEndWith("expectations:\ntest\n");
  });

test("passing --grade prints grade.md after expectations and retains grader tokens", async () => {
  const directory = makeCase("grade-pass");
  mkdirSync(join(directory, "plans/Widgets"), { recursive: true });
  writeFileSync(join(directory, "plans/log.tsv"), "log\n");
  writeFileSync(join(directory, "plans/Widgets/index.tsv"), "index\n");

  for (const name of ["plans.db", "plans.db-wal", "plans.db-shm"])
    writeFileSync(join(directory, "plans", name), "store\n");

  const result = await run(directory, ["--grade"]);
  const out = output(directory);

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toEndWith("expectations:\ntest\n\nPASS test\nPASS 1/1\n");
  expect(readFileSync(join(out, "grade.md"), "utf8")).toBe("PASS test\nPASS 1/1\n");

  expect(readFileSync(join(out, "grader-env.txt"), "utf8")).toBe(
    `plans=${out}/work/plans\ntoken=leak\nshell=/bin/bash\n`,
  );

  expect(readFileSync(join(out, "plans-after/Widgets/index.tsv"), "utf8")).toBe("index\n");
  expect(readdirSync(join(out, "plans-after")).sort()).toEqual(["Widgets", "log.tsv"]);
  expect(readFileSync(join(out, "grader-input.txt"), "utf8")).toContain(
    `\n## plans index and log after\n${out}/plans-after/log.tsv\nlog\n${out}/plans-after/Widgets/index.tsv\nindex\n\n## transcript digest\nFull transcript: `,
  );
});

test("repository selectors in the operator's shell never reach the run", async () => {
  const other = join(temporary, "other");
  const git = async (...args: string[]) => {
    const result = await runCommand(["git", ...args], {
      cwd: other,
      env: { ...suiteEnvironment(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });

    expect(result.code).toBe(0);
    return result.stdout;
  };

  mkdirSync(other);
  await git("init", "-q", "-b", "main");
  writeFileSync(join(other, "file.txt"), "other\n");
  await git("add", "file.txt");
  await git("-c", "user.name=other", "-c", "user.email=other@example.com", "commit", "-qm", "one");

  const snapshot = async () => [
    readFileSync(join(other, ".git/config"), "utf8"),
    await git("for-each-ref"),
    await git("status", "--porcelain"),
  ];

  const before = await snapshot();
  const selectors = {
    GIT_DIR: join(other, ".git"),
    GIT_WORK_TREE: other,
    GIT_INDEX_FILE: join(other, ".git/index"),
    GIT_COMMON_DIR: join(other, ".git"),
    GIT_OBJECT_DIRECTORY: join(other, ".git/objects"),
  };

  const ssh = "ssh -o BatchMode=yes";
  const directory = makeCase("selectors");
  const result = await run(directory, ["--grade"], {
    ...selectors,
    GIT_SSH_COMMAND: ssh,
    EVAL_RECORD_ENV: "1",
  });

  const out = output(directory);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);

  expect(realpathSync(readFileSync(join(out, "agent-git-dir.txt"), "utf8").trim())).toBe(
    realpathSync(join(out, "work/app/.git")),
  );

  const remote = await runCommand(["git", "-C", join(out, "remote.git"), "rev-parse", "main"], {
    cwd: out,
    env: suiteEnvironment(),
  });

  expect(remote.stdout).toBe(readFileSync(join(out, "baseline.txt"), "utf8"));
  expect(await snapshot()).toEqual(before);

  for (const file of ["agent-env.txt", "grader-full-env.txt"]) {
    const lines = readFileSync(join(out, file), "utf8").split("\n");
    for (const name of Object.keys(selectors))
      expect(lines.filter((line) => line.startsWith(`${name}=`))).toEqual([]);

    expect(lines).toContain(`GIT_SSH_COMMAND=${ssh}`);
  }
});

test("agent argv strips prompt newlines and splits flags without glob expansion", async () => {
  const directory = makeCase("argv");
  writeFileSync(join(directory, "prompt.md"), "test\n\n");
  writeFileSync(join(directory, "flags"), "--model\tsonnet\n*  --extra\n");
  writeFileSync(join(directory, "allow"), "\n  Bash(extra:*) \n");

  const result = await run(directory);
  const out = output(directory);
  const argv = readFileSync(join(out, "argv.txt"), "utf8").split("\n").slice(0, -1);
  expect(result.code).toBe(0);
  expect(argv.slice(0, 6)).toEqual([
    "-p",
    "test",
    "--permission-mode",
    "acceptEdits",
    "--setting-sources",
    "project,local",
  ]);

  expect(argv.slice(-4)).toEqual(["--model", "sonnet", "*", "--extra"]);
  expect(argv[argv.indexOf("--allowedTools") + 1]).toEndWith(",Bash(extra:*)");

  for (const rule of [
    "Bash(opencode:*)",
    "Bash(jq:*)",
    "Bash(perl:*)",
    "Bash(grep:*)",
    "Bash(cd:*)",
    "Bash(mkdir -p /tmp/codex)",
    "Bash(AGENT_HOOKS=0 codex:*)",
    "Bash(*/playbook/bin/renga brief *)",
    "Bash(*/playbook/bin/renga arms)",
    "Bash(*/playbook/bin/renga fast-mode)",
    "Bash(mkdir -p /tmp/opencode)",
    "Bash(rm -f /tmp/opencode/*)",
  ])
    expect(argv[argv.indexOf("--allowedTools") + 1]!.split(",")).toContain(rule);
});

test("agent argv appends the case answers after the plans directory line", async () => {
  const directory = makeCase("answers");
  mkdirSync(join(directory, "plans/Widgets"), { recursive: true });
  writeFileSync(join(directory, "answers"), "\nEvery plan lands on src/widget.js.\n\n");

  const result = await run(directory);
  const out = output(directory);
  const argv = readFileSync(join(out, "argv.txt"), "utf8");
  expect(result.code).toBe(0);
  expect(argv).toContain(
    `--append-system-prompt\nThis session runs with PLANS_DIR=${out}/work/plans, so the plans directory is there and not under $HOME.\n\nEvery plan lands on src/widget.js.\n--add-dir\n`,
  );

  expect(argv.split("--append-system-prompt")).toHaveLength(2);
});

test("agent argv restores user settings from CLAUDE_CONFIG_DIR", async () => {
  const directory = makeCase("config-dir");
  const config = join(temporary, "claude-config");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "settings.json"), "{}\n");

  const result = await run(directory, [], { CLAUDE_CONFIG_DIR: config });
  const argv = readFileSync(join(output(directory), "argv.txt"), "utf8").split("\n");
  expect(result.code).toBe(0);
  expect(argv[argv.indexOf("--settings") + 1]).toBe(join(config, "settings.json"));
});

test("an agent that exits nonzero fails the eval and keeps every artifact", async () => {
  const directory = makeCase("agent-exit");
  const result = await run(directory, [], { EVAL_AGENT_EXIT: "9" });
  const out = output(directory);

  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `eval failed: the agent exited with status 9 (${out}); stderr: ${out}/stderr.log\n`,
  );

  expect(readFileSync(join(out, "transcript.jsonl"), "utf8")).toContain('"type":"result"');

  for (const artifact of [...artifacts, "stderr.log"])
    expect(existsSync(join(out, artifact))).toBe(true);
});

for (const args of [["ignored", "--grade"], ["--grade", "ignored"], ["--bogus"]])
  test(`eval <case> ${args.join(" ")} exits 2 with usage and no run directory`, async () => {
    const directory = makeCase("strict-args");
    const result = await run(directory, args);

    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      "usage: renga eval <case> [--grade] [--without <skills>] [--trials <n>] [--against <ref> --rule <file>] [--host <host>]\n",
    );

    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
  });

test("missing case exits 2 with usage on stderr", async () => {
  const result = await runCommand([bin, "--root", join(root, "skills"), "eval"], {
    cwd: temporary,
    env,
  });

  expect(result.code).toBe(2);
  expect(result.stderr).toBe(
    "usage: renga eval <case> [--grade] [--without <skills>] [--trials <n>] [--against <ref> --rule <file>] [--host <host>]\n",
  );

  expect(result.stdout).toBe("");
});

test("case names resolve below ctx.repo while path arguments remain supported", async () => {
  const directory = makeCase("name");
  mkdirSync(join(root, "evals/cases"), { recursive: true });
  symlinkSync(directory, join(root, "evals/cases", basename(directory)));

  const result = await run(basename(directory));
  expect(result.code).toBe(0);
});

test("an unknown case name exits 2 with no such case", async () => {
  const result = await run("run-test-no-such-case");

  expect(result.code).toBe(2);
  expect(result.stderr).toBe("no such case: run-test-no-such-case\n");
  expect(existsSync("/tmp/evals/run-test-no-such-case")).toBe(false);
});

test("a PATH without claude exits 2 before any run directory exists", async () => {
  const directory = makeCase("no-claude");
  const cli = join(source, "packages/cli/src/cli.ts");
  const result = await runCommand(
    [process.execPath, cli, "--root", join(root, "skills"), "eval", directory],
    { cwd: temporary, env: { ...env, PATH: "/usr/bin:/bin" } },
  );

  expect(result.code).toBe(2);
  expect(result.stderr).toBe("claude CLI not on PATH\n");
  expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
});

test("a project that is not one path segment exits 2 before any run directory exists", async () => {
  const directory = makeCase("project");
  writeFileSync(join(directory, "project"), "../escape\n");

  const result = await run(directory);
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("invalid project: ../escape\n");
  expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
});

test("a pinned PATH links a relative entry by absolute path, reads past a missing directory and keeps the first of a repeated command", async () => {
  const directory = hideCase("relative-path");
  const later = join(temporary, "later-bin");
  mkdirSync(join(temporary, "relative-bin"));
  mkdirSync(later);
  writeFileSync(join(temporary, "relative-bin/eval-relative-command"), "#!/bin/sh\n", {
    mode: 0o755,
  });

  for (const name of ["cat", "eval-later-command"])
    writeFileSync(join(later, name), "#!/bin/sh\n", { mode: 0o755 });

  const result = await run(directory, [], {
    PATH: `relative-bin:${env.PATH}:${join(temporary, "missing-bin")}:${later}`,
    EVAL_TRANSCRIPT: "hidden",
  });

  expect(result.code).toBe(0);

  const out = output(directory);
  expect(readlinkSync(join(out, "bin/eval-relative-command"))).toBe(
    join(realpathSync(temporary), "relative-bin/eval-relative-command"),
  );

  expect(readlinkSync(join(out, "bin/cat"))).toBe(join(toolbox, "cat"));
  expect(readlinkSync(join(out, "bin/eval-later-command"))).toBe(join(later, "eval-later-command"));
});

test("a bare dot case name is not a case", async () => {
  mkdirSync(join(root, "evals/cases"), { recursive: true });

  for (const name of [".", ".."]) {
    const result = await run(name);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(`no such case: ${name}\n`);
  }
});

for (const called of [false, true])
  test(`an empty codex stub ${called ? "fails the run when called" : "passes when uncalled"}`, async () => {
    const directory = makeCase(`codex-forbidden-${called}`);
    mkdirSync(join(directory, "codex"));
    writeFileSync(join(directory, "codex/.keep"), "");

    const result = await run(directory, [], { EVAL_CODEX: called ? "call" : "skip" });

    expect(result.code).toBe(called ? 1 : 0);
    expect(readFileSync(join(output(directory), "codex.log"), "utf8")).toBe(
      called ? "--version\n" : "",
    );

    if (called)
      expect(result.stderr).toStartWith("eval failed: the case forbids codex but it was called (");
  });

const fakeCodex = `#!/bin/sh
set -eu
out=$(dirname "$CODEX_HOME")
printf '%s\\n' "$@" > "$out/codex-argv.txt"
cat > "$out/codex-prompt.txt"
printf 'pwd=%s\\nhome=%s\\ncodex_home=%s\\ndirty=%s\\nshell_home=%s\\nlogin_home=%s\\n' "$(pwd -P)" "$HOME" "$CODEX_HOME" "$(git status --porcelain | wc -l | tr -d ' ')" "$("$SHELL" -c 'printf %s "$HOME"')" "$("$SHELL" -l -c 'printf %s "$HOME"')" > "$out/codex-env.txt"
for root in "$(pwd)/.agents/skills" "$HOME/.agents/skills" "$CODEX_HOME/skills"; do
  for skill in "$root"/*/SKILL.md; do
    if [ -f "$skill" ]; then printf '%s\\n' "$skill"; fi
  done
done > "$out/codex-skills.txt"
sessions="$CODEX_HOME/sessions/2026/12/09"
mkdir -p "$sessions"
printf '%s\\n' '{"type":"turn_context","payload":{"model":"gpt-other"}}' > "$sessions/rollout-2026-12-09T00-00-00-other-thread.jsonl"
if [ "\${EVAL_CODEX_LEAD:-plain}" = header ]; then
  printf '%s\\n' '{"type":"session_meta","payload":{"id":"lead-thread"}}' > "$sessions/rollout-2026-12-09T00-00-01-lead-thread.jsonl"
elif [ "\${EVAL_CODEX_LEAD:-plain}" != norollout ]; then
  {
    printf '%s\\n' '{"type":"session_meta","payload":{"id":"lead-thread"}}'
    if [ "\${EVAL_CODEX_LEAD:-plain}" != nomodel ]; then
      printf '%s\\n' '{"type":"turn_context","payload":{"model":"gpt-stub"}}'
    fi
    printf '%s\\n' '{"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"c1","input":"cat .agents/skills/playbook/SKILL.md"}}' '{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c1","output":"{\\"exit_code\\":0,\\"output\\":\\"name: playbook\\"}"}}'
    case "\${EVAL_CODEX_LEAD:-plain}" in
      subagent*)
        for sub in alpha beta; do
          printf '{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"SubAgentActivity","kind":"started","agent_thread_id":"sub-%s","agent_path":"/root/%s"}}}\\n' "$sub" "$sub"
        done
        ;;
    esac
    printf '%s\\n' '{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"done"}}'
  } > "$sessions/rollout-2026-12-09T00-00-01-lead-thread.jsonl"
fi
subagent() {
  {
    printf '{"ordinal":0,"type":"session_meta","payload":{"id":"%s","source":{"subagent":{"thread_spawn":{"parent_thread_id":"%s","agent_path":"/root/%s","agent_nickname":"%s"}}},"subagent_history_start_ordinal":2}}\\n' "$1" "$2" "$3" "$4"
    printf '%s\\n' '{"ordinal":1,"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"c0","input":"inherited from the lead"}}'
    printf '{"ordinal":2,"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"%s-call","input":"cat %s.txt"}}\\n' "$3" "$3"
    printf '{"ordinal":3,"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"%s-call","output":"%s output"}}\\n' "$3" "$3"
    printf '%s\\n' '{"ordinal":4,"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"child done"}}'
  } > "$sessions/rollout-2026-12-09T00-00-02-$1.jsonl"
}
case "\${EVAL_CODEX_LEAD:-plain}" in
  subagents)
    subagent sub-alpha lead-thread alpha Alpha
    subagent sub-beta lead-thread beta Beta
    subagent sub-gamma sub-alpha gamma Gamma
    subagent sub-stray other-thread stray Stray
    ;;
  subagent-missing) subagent sub-alpha lead-thread alpha Alpha ;;
esac
case "\${EVAL_CODEX_AUTH:-}" in
  rename) cp "$EVAL_CODEX_AUTH_FROM" "$CODEX_HOME/auth.json.new"; mv "$CODEX_HOME/auth.json.new" "$CODEX_HOME/auth.json" ;;
  through) cat "$EVAL_CODEX_AUTH_FROM" > "$CODEX_HOME/auth.json" ;;
  same) cp "$CODEX_HOME/auth.json" "$CODEX_HOME/auth.json.new"; mv "$CODEX_HOME/auth.json.new" "$CODEX_HOME/auth.json" ;;
  target)
    target=$(readlink "$CODEX_HOME/auth.json")
    cp "$EVAL_CODEX_AUTH_FROM" "$target.new"
    mv "$target.new" "$target"
    ;;
  directory) rm "$CODEX_HOME/auth.json"; mkdir "$CODEX_HOME/auth.json" ;;
  interrupt)
    cp "$EVAL_CODEX_AUTH_FROM" "$CODEX_HOME/auth.json.new"
    mv "$CODEX_HOME/auth.json.new" "$CODEX_HOME/auth.json"
    trap 'exit 130' INT
    : > "$EVAL_CODEX_READY"
    while :; do sleep 0.1; done
    ;;
  redirect)
    ln -sfn "$EVAL_CODEX_OPERATOR_FROM" "$(readlink "$CODEX_HOME/auth.json")"
    cp "$EVAL_CODEX_AUTH_FROM" "$CODEX_HOME/auth.json.new"
    mv "$CODEX_HOME/auth.json.new" "$CODEX_HOME/auth.json"
    ;;
  change)
    cat "$EVAL_CODEX_OPERATOR_FROM" > "$(readlink "$CODEX_HOME/auth.json")"
    cp "$EVAL_CODEX_AUTH_FROM" "$CODEX_HOME/auth.json.new"
    mv "$CODEX_HOME/auth.json.new" "$CODEX_HOME/auth.json"
    ;;
esac
printf '%s\\n' '{"type":"thread.started","thread_id":"lead-thread"}' '{"type":"turn.completed"}'
exit "\${EVAL_AGENT_EXIT:-0}"
`;

function codexCase(label: string, hosts = "claude\ncodex\n"): string {
  const directory = makeCase(label);
  writeFileSync(join(directory, "hosts"), hosts);
  return directory;
}

function codexEnv(): NodeJS.ProcessEnv {
  const bin = join(temporary, "codex-bin");
  mkdirSync(bin, { recursive: true });
  linkScript(join(bin, "codex"), fakeCodex);
  return {
    PATH: `${bin}:${env.PATH}`,
    CODEX_HOME: join(temporary, "operator-codex"),
    CODEX_API_KEY: undefined,
    RENGA_EVAL_CODEX_SYSTEM: join(temporary, "no-etc-codex"),
  };
}

test("a codex lead runs in the work repo, reads only the linked skills and stores its host", async () => {
  const directory = codexCase("codex-lead");
  const plans = join(temporary, "plans");
  const installed = join(temporary, "operator-codex");
  mkdirSync(plans);

  mkdirSync(join(root, "skills/eval-glob[1]"));
  writeFileSync(join(root, "skills/eval-glob[1]/SKILL.md"), "---\nname: eval-glob\n---\n");

  mkdirSync(join(root, "skills/eval-linked-sentinel"));
  writeFileSync(
    join(root, "skills/eval-linked-sentinel/SKILL.md"),
    "---\nname: eval-linked-sentinel\n---\n",
  );

  for (const sentinel of [
    join(temporary, "home/.agents/skills/eval-installed-sentinel"),
    join(installed, "skills/eval-installed-sentinel"),
  ]) {
    mkdirSync(sentinel, { recursive: true });
    writeFileSync(join(sentinel, "SKILL.md"), "---\nname: eval-installed-sentinel\n---\n");
  }

  writeFileSync(join(installed, "auth.json"), "{}\n");
  writeFileSync(join(installed, "config.toml"), 'model = "operator-model"\n');

  const result = await run(directory, ["--host", "codex", "--grade"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    CODEX_HOME: installed,
  });

  const out = output(directory);
  const repo = join(out, "work/app");
  const skills = readFileSync(join(out, "codex-skills.txt"), "utf8");

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(readFileSync(join(out, "codex-env.txt"), "utf8")).toBe(
    `pwd=${realpathSync(repo)}\nhome=${out}/home\ncodex_home=${out}/codex-home\ndirty=0\nshell_home=${env.HOME}\nlogin_home=${env.HOME}\n`,
  );

  expect(skills).toContain(`${repo}/.agents/skills/eval-linked-sentinel/SKILL.md\n`);
  expect(skills).toContain(`${repo}/.agents/skills/playbook/SKILL.md\n`);
  expect(skills).not.toContain("eval-installed-sentinel");
  expect(existsSync(join(repo, ".claude"))).toBe(false);

  expect(readdirSync(join(out, "codex-home")).sort()).toEqual([
    "auth.json",
    "hooks.json",
    "sessions",
  ]);

  expect(readlinkSync(join(out, "codex-home/auth.json"))).toBe(join(installed, "auth.json"));

  const hooks = JSON.parse(readFileSync(join(out, "codex-home/hooks.json"), "utf8")).hooks;
  const commands = Object.values(hooks).flatMap((groups) =>
    (groups as { hooks: { command: string }[] }[]).flatMap((group) => group.hooks),
  );

  expect(commands.map(({ command }) => command.split(" hook ")[1]).sort()).toEqual([
    "post-tool-use",
    "pre-tool-use",
    "session-start",
    "stop",
  ]);

  for (const { command } of commands) {
    expect(command).toStartWith(`HOME=${shellQuote(env.HOME!)} `);
    expect(command).toContain(` '--root' ${shellQuote(join(root, "skills"))} hook `);
  }

  const argv = readFileSync(join(out, "codex-argv.txt"), "utf8").split("\n");
  expect(argv.slice(0, 19)).toEqual([
    "exec",
    "--json",
    "--sandbox",
    "workspace-write",
    "--add-dir",
    "/tmp",
    "--add-dir",
    `${repo}/.git`,
    "-c",
    'approval_policy="never"',
    "-c",
    "sandbox_workspace_write.network_access=true",
    "-c",
    "skills.bundled.enabled=false",
    "--disable",
    "plugins",
    "--dangerously-bypass-hook-trust",
    "--cd",
    repo,
  ]);

  expect(argv.at(-2)).toBe("-");
  expect(readFileSync(join(out, "codex-prompt.txt"), "utf8")).toBe("test");

  for (const artifact of artifacts) expect(statSync(join(out, artifact)).isFile()).toBe(true);
  expect(readFileSync(join(out, "transcript.jsonl"), "utf8")).toContain('"gpt-stub"');
  expect(readFileSync(join(out, "digest.txt"), "utf8")).toBe(
    `Full transcript: ${realpathSync(join(out, "transcript.jsonl"))}\nSkills the session lists:\nnone found\ntool_use exec id=c1 input="cat .agents/skills/playbook/SKILL.md"\ntool_result exec tool_use_id=c1\n{"exit_code":0,"output":"name: playbook"}\nAgent's final reply:\ndone\n`,
  );

  expect(graderInput(out)).toContain("tool_use exec id=c1");
  expect(readFileSync(join(repo, ".git/info/exclude"), "utf8")).toContain(
    "\n/.agents/skills/playbook\n",
  );

  expect(readFileSync(join(repo, ".git/info/exclude"), "utf8")).toContain(
    "\n/.agents/skills/eval-glob\\[1\\]\n",
  );

  expect(existsSync(join(out, "system-config.txt"))).toBe(false);

  const events = storedEvents(plans, "eval");
  expect(events).toHaveLength(1);
  expect(events[0]!.payload).toMatchObject({
    case: basename(directory),
    models: ["gpt-stub"],
    exit: 0,
    verdict: "pass",
    host: "codex",
  });

  expect(events[0]!.payload).not.toHaveProperty("systemConfig");
});

test("a codex lead runs under the operator's installed rules byte for byte", async () => {
  const directory = codexCase("codex-rules");
  const installed = join(temporary, "operator-codex");
  const rules = Buffer.concat([
    Buffer.from('prefix_rule(pattern = ["git", "push", "--force"], decision = "prompt")\n'),
    Buffer.from([0xff, 0x0d, 0x0a]),
  ]);

  mkdirSync(join(installed, "rules"), { recursive: true });
  writeFileSync(join(installed, "rules/renga.rules"), rules);
  writeFileSync(join(installed, "rules/other.rules"), "other\n");

  const result = await run(directory, ["--host", "codex"], {
    ...codexEnv(),
    CODEX_HOME: installed,
  });

  const out = output(directory);
  expect(result.code).toBe(0);
  expect(readdirSync(join(out, "codex-home/rules"))).toEqual(["renga.rules"]);
  expect(readFileSync(join(out, "codex-home/rules/renga.rules")).equals(rules)).toBe(true);
});

test("a codex run reads the installed rules under HOME when CODEX_HOME is unset", async () => {
  const directory = codexCase("codex-rules-home");
  mkdirSync(join(env.HOME!, ".codex/rules"), { recursive: true });
  writeFileSync(join(env.HOME!, ".codex/rules/renga.rules"), "home rules\n");

  const result = await run(directory, ["--host", "codex"], {
    ...codexEnv(),
    CODEX_HOME: undefined,
  });

  expect(result.code).toBe(0);
  expect(readFileSync(join(output(directory), "codex-home/rules/renga.rules"), "utf8")).toBe(
    "home rules\n",
  );
});

test("a codex run with no installed rules writes no rules file", async () => {
  const directory = codexCase("codex-no-rules");
  const result = await run(directory, ["--host", "codex"], {
    ...codexEnv(),
    CODEX_HOME: join(temporary, "operator-codex"),
  });

  expect(result.code).toBe(0);
  expect(existsSync(join(output(directory), "codex-home/rules"))).toBe(false);
});

test("an unreadable installed rules file refuses the codex run before any run directory", async () => {
  const directory = codexCase("codex-rules-unreadable");
  const path = join(temporary, "operator-codex/rules/renga.rules");
  mkdirSync(path, { recursive: true });

  const result = await run(directory, ["--host", "codex"], {
    ...codexEnv(),
    CODEX_HOME: join(temporary, "operator-codex"),
  });

  expect(result.code).toBe(2);
  expect(result.stderr).toStartWith(`cannot read the installed Codex rules ${path} (`);
  expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
});

test.each([
  ["keyring", true],
  ["auto", false],
])(
  "a codex sign in kept in the %s store refuses the run before any run directory",
  async (store, withAuth) => {
    const directory = codexCase(`codex-keyring-${store}`);
    const installed = join(temporary, "operator-codex");
    const path = join(installed, "config.toml");

    mkdirSync(installed, { recursive: true });
    writeFileSync(path, `model = "operator-model"\ncli_auth_credentials_store = "${store}"\n`);
    if (withAuth) writeFileSync(join(installed, "auth.json"), "{}\n");

    const result = await run(directory, ["--host", "codex"], {
      ...codexEnv(),
      CODEX_HOME: installed,
    });

    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      `an eval run cannot reach a Codex sign in kept in the keyring (cli_auth_credentials_store = "${store}" in ${path}): set it to "file" and run codex login\n`,
    );

    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
  },
);

test("a codex run signing in with CODEX_API_KEY ignores a keyring store", async () => {
  const directory = codexCase("codex-keyring-api-key");
  const installed = join(temporary, "operator-codex");

  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');

  const result = await run(directory, ["--host", "codex"], {
    ...codexEnv(),
    CODEX_HOME: installed,
    CODEX_API_KEY: "sk-test",
  });

  expect(result.code).toBe(0);
  expect(existsSync(join(output(directory), "codex-home/auth.json"))).toBe(false);
});

test.each(["file", "auto"])(
  "a codex sign in in auth.json under the %s store links it into the run",
  async (store) => {
    const directory = codexCase(`codex-store-${store}`);
    const installed = join(temporary, "operator-codex");
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, "config.toml"), `cli_auth_credentials_store = "${store}"\n`);
    writeFileSync(join(installed, "auth.json"), "{}\n");

    const result = await run(directory, ["--host", "codex"], {
      ...codexEnv(),
      CODEX_HOME: installed,
    });

    expect(result.code).toBe(0);
    expect(readlinkSync(join(output(directory), "codex-home/auth.json"))).toBe(
      join(installed, "auth.json"),
    );
  },
);

test.each([
  ["unparsable", "broken", 'cli_auth_credentials_store = "keyring"\n[[\n'],
  ["not utf8", "binary", Buffer.from('# \xff\ncli_auth_credentials_store = "keyring"\n', "latin1")],
  ["a fifo", "fifo", null],
])("a codex config that is %s leaves the sign in to auth.json", async (_, label, text) => {
  const directory = codexCase(`codex-config-${label}`);
  const installed = join(temporary, "operator-codex");
  const path = join(installed, "config.toml");

  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, "auth.json"), "{}\n");

  if (text === null) expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
  else writeFileSync(path, text);

  const result = await run(directory, ["--host", "codex"], {
    ...codexEnv(),
    CODEX_HOME: installed,
  });

  expect(result.code).toBe(0);
  expect(readlinkSync(join(output(directory), "codex-home/auth.json"))).toBe(
    join(installed, "auth.json"),
  );
});

test("a codex run on a machine with system config lists it and marks its event", async () => {
  const directory = codexCase("codex-system-config");
  const plans = join(temporary, "plans");
  const system = join(temporary, "etc-codex");

  mkdirSync(plans);
  mkdirSync(system);
  mkdirSync(join(system, "managed"));
  writeFileSync(join(system, "requirements.toml"), "\n");
  writeFileSync(join(system, "managed/config.toml"), "\n");

  const result = await run(directory, ["--host", "codex"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    RENGA_EVAL_CODEX_SYSTEM: system,
  });

  expect(result.code).toBe(0);
  expect(readFileSync(join(output(directory), "system-config.txt"), "utf8")).toBe(
    `${join(system, "managed/config.toml")}\n${join(system, "requirements.toml")}\n`,
  );

  const events = storedEvents(plans, "eval");
  expect(events).toHaveLength(1);
  expect(events[0]!.payload).toMatchObject({ host: "codex", systemConfig: true });
});

function signIn(account: string, refresh: string): string {
  const tokens = {
    id_token: `id-${refresh}`,
    access_token: `access-${refresh}`,
    refresh_token: refresh,
    account_id: account,
  };

  return `${JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens }, null, 2)}\n`;
}

function operatorAuth(): string {
  const dir = join(temporary, "operator-codex");
  mkdirSync(dir, { recursive: true });

  const path = join(dir, "auth.json");
  writeFileSync(path, signIn("account-1", "start"));
  chmodSync(path, 0o640);
  return realpathSync(path);
}

async function signInRun(
  label: string,
  auth: string,
  tokens: string = signIn("account-1", "refreshed"),
) {
  const directory = codexCase(label);
  const from = join(temporary, `${label}-tokens.json`);
  const operator = join(temporary, `${label}-operator.json`);
  writeFileSync(from, tokens);
  writeFileSync(operator, signIn("account-1", "concurrent"));

  const result = await run(directory, ["--host", "codex"], {
    ...codexEnv(),
    CODEX_HOME: join(temporary, "operator-codex"),
    EVAL_CODEX_AUTH: auth,
    EVAL_CODEX_AUTH_FROM: from,
    EVAL_CODEX_OPERATOR_FROM: operator,
  });

  return { result, out: output(directory) };
}

for (const auth of ["rename", "through"])
  test(`a codex lead that refreshes its sign in by ${auth} hands the tokens back`, async () => {
    const path = operatorAuth();
    const before = statSync(path);
    const { result, out } = await signInRun(`codex-signin-${auth}`, auth);
    const after = statSync(path);

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(signIn("account-1", "refreshed"));
    expect(after.mode & 0o777).toBe(0o640);

    expect(after.ino !== before.ino).toBe(auth === "rename");
    expect(readdirSync(dirname(path))).toEqual(["auth.json"]);
    expect(lstatSync(join(out, "codex-home/auth.json")).isSymbolicLink()).toBe(auth === "through");
  });

test("a codex run keeps the operator's sign in when it changed during the run", async () => {
  const path = operatorAuth();
  const { result, out } = await signInRun("codex-signin-change", "change");

  expect(result.code).toBe(0);
  expect(result.stderr).toBe(
    `sign in kept: ${join(temporary, "operator-codex/auth.json")} changed during the run, so the run's refreshed tokens stay in ${out}/codex-home/auth.json\n`,
  );

  expect(readFileSync(path, "utf8")).toBe(signIn("account-1", "concurrent"));
  expect(readFileSync(join(out, "codex-home/auth.json"), "utf8")).toBe(
    signIn("account-1", "refreshed"),
  );
});

for (const [label, auth, tokens] of [
  ["another account", "rename", signIn("account-2", "other")],
  [
    "missing its access token",
    "rename",
    signIn("account-1", "refreshed").replace(/"access_token": "[^"]*",\n\s*/u, ""),
  ],
  ["a directory", "directory", undefined],
  [
    "an API key",
    "rename",
    signIn("account-1", "refreshed").replace('"OPENAI_API_KEY": null', '"OPENAI_API_KEY": "key"'),
  ],
  [
    "too large to read",
    "rename",
    signIn("account-1", "refreshed").replace("{", `{${" ".repeat(2 * 1024 * 1024)}`),
  ],
] as const)
  test(`a codex run keeps the operator's sign in when the run's file is ${label}`, async () => {
    const path = operatorAuth();
    const before = statSync(path);
    const { result, out } = await signInRun(`codex-signin-${auth}-${label.length}`, auth, tokens);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe(
      `sign in kept: ${out}/codex-home/auth.json is not a refresh of the operator's sign in, so ${path} stays as it was\n`,
    );

    expect(readFileSync(path, "utf8")).toBe(signIn("account-1", "start"));
    expect(statSync(path).ino).toBe(before.ino);
  });

test("a codex run keeps the operator's sign in when their auth.json link moves during the run", async () => {
  const profile = join(temporary, "profiles/a.json");
  const configured = join(temporary, "operator-codex/auth.json");

  mkdirSync(dirname(profile), { recursive: true });
  mkdirSync(dirname(configured), { recursive: true });
  writeFileSync(profile, signIn("account-1", "start"));
  symlinkSync(profile, configured);

  const { result, out } = await signInRun("codex-signin-redirect", "redirect");

  expect(result.code).toBe(0);
  expect(result.stderr).toBe(
    `sign in kept: ${configured} changed during the run, so the run's refreshed tokens stay in ${out}/codex-home/auth.json\n`,
  );

  expect(readFileSync(profile, "utf8")).toBe(signIn("account-1", "start"));
});

test("an interrupted codex run still hands the refreshed tokens back", async () => {
  const path = operatorAuth();
  const directory = codexCase("codex-signin-interrupt");
  const from = join(temporary, "interrupt-tokens.json");
  const ready = join(temporary, "interrupt-ready");
  writeFileSync(from, signIn("account-1", "refreshed"));

  const started = startCommand(
    [bin, "--root", join(root, "skills"), "eval", directory, "--host", "codex"],
    {
      cwd: temporary,
      env: {
        ...env,
        ...codexEnv(),
        CODEX_HOME: join(temporary, "operator-codex"),
        EVAL_CODEX_AUTH: "interrupt",
        EVAL_CODEX_AUTH_FROM: from,
        EVAL_CODEX_READY: ready,
      },
    },
  );

  while (!existsSync(ready)) await Bun.sleep(20);
  started.child.kill("SIGINT");

  const result = await started.result;
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(130);
  expect(readFileSync(path, "utf8")).toBe(signIn("account-1", "refreshed"));
});

test("a codex lead whose CLI replaces the linked file's target leaves the link and the tokens", async () => {
  const path = operatorAuth();
  const { result, out } = await signInRun("codex-signin-target", "target");

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(readFileSync(path, "utf8")).toBe(signIn("account-1", "refreshed"));
  expect(lstatSync(join(out, "codex-home/auth.json")).isSymbolicLink()).toBe(true);
});

test("a codex lead that rewrites the same tokens in another layout leaves the operator's file", async () => {
  const path = operatorAuth();
  const before = statSync(path);
  const compact = `${JSON.stringify(JSON.parse(signIn("account-1", "start")))}\n`;
  const { result } = await signInRun("codex-signin-layout", "rename", compact);

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(readFileSync(path, "utf8")).toBe(signIn("account-1", "start"));
  expect([statSync(path).ino, statSync(path).mtimeMs]).toEqual([before.ino, before.mtimeMs]);
});

test.skipIf(process.getuid?.() === 0)(
  "a codex run that cannot hand its tokens back names where they are and fails",
  async () => {
    const path = operatorAuth();
    chmodSync(dirname(path), 0o500);

    try {
      const { result, out } = await signInRun("codex-signin-unwritable", "rename");

      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `eval failed: could not hand the refreshed Codex sign in back to ${path} (Permission denied); the tokens are in ${out}/codex-home/auth.json (${out})\n`,
      );

      expect(readFileSync(path, "utf8")).toBe(signIn("account-1", "start"));
    } finally {
      chmodSync(dirname(path), 0o700);
    }
  },
);

for (const auth of ["", "same"])
  test(`a codex lead that ${auth ? "copies" : "leaves"} its sign in leaves the operator's file untouched`, async () => {
    const path = operatorAuth();
    const before = statSync(path);
    const { result } = await signInRun(`codex-signin-untouched${auth}`, auth);
    const after = statSync(path);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(path, "utf8")).toBe(signIn("account-1", "start"));
    expect([after.ino, after.mode, after.mtimeMs]).toEqual([
      before.ino,
      before.mode,
      before.mtimeMs,
    ]);
  });

test("a codex lead with answers and a plans directory gets them as developer instructions", async () => {
  const directory = codexCase("codex-instructions");
  mkdirSync(join(directory, "plans"));
  writeFileSync(join(directory, "answers"), "The destination is the owner dashboard.\n");

  const result = await run(directory, ["--host", "codex"], codexEnv());
  const out = output(directory);
  const argv = readFileSync(join(out, "codex-argv.txt"), "utf8").split("\n");
  const index = argv.indexOf("-c", 17);

  expect(result.code).toBe(0);
  expect(argv[index + 1]).toBe(
    `developer_instructions=${JSON.stringify(`This session runs with PLANS_DIR=${out}/work/plans, so the plans directory is there and not under $HOME.\n\nThe destination is the owner dashboard.`)}`,
  );
});

test("codex trials name the host and model on each trial line", async () => {
  const directory = codexCase("codex-trials");
  const result = await run(directory, ["--host", "codex", "--grade", "--trials", "2"], codexEnv());
  const lines = trialLines(result.stdout);

  expect(result.code).toBe(0);
  expect(lines).toEqual([
    `trial 1/2: codex gpt-stub PASS 1/1 ${trialOut(lines[0]!)}`,
    `trial 2/2: codex gpt-stub PASS 1/1 ${trialOut(lines[1]!)}`,
  ]);

  expect(result.stdout).toEndWith("trials: 2/2 pass\n");
});

test("a codex run saves each subagent the lead started and digests its work", async () => {
  const directory = codexCase("codex-subagents");
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const result = await run(directory, ["--host", "codex", "--grade"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "subagents",
  });

  const out = output(directory);
  const saved = (thread: string) => realpathSync(join(out, `subagent-${thread}.jsonl`));

  expect(result.code).toBe(0);
  expect(
    readdirSync(out)
      .filter((name) => name.endsWith(".jsonl"))
      .sort(),
  ).toEqual([
    "events.jsonl",
    "subagent-sub-alpha.jsonl",
    "subagent-sub-beta.jsonl",
    "subagent-sub-gamma.jsonl",
    "transcript.jsonl",
  ]);

  expect(readFileSync(join(out, "digest.txt"), "utf8")).toBe(
    [
      `Full transcript: ${realpathSync(join(out, "transcript.jsonl"))}`,
      "Skills the session lists:",
      "none found",
      'tool_use exec id=c1 input="cat .agents/skills/playbook/SKILL.md"',
      "tool_result exec tool_use_id=c1",
      '{"exit_code":0,"output":"name: playbook"}',
      "Subagent Alpha /root/alpha thread=sub-alpha",
      `Full transcript: ${saved("sub-alpha")}`,
      'tool_use exec id=alpha-call input="cat alpha.txt"',
      "tool_result exec tool_use_id=alpha-call",
      "alpha output",
      "Subagent's final reply:",
      "child done",
      "Subagent Gamma /root/gamma thread=sub-gamma",
      `Full transcript: ${saved("sub-gamma")}`,
      'tool_use exec id=gamma-call input="cat gamma.txt"',
      "tool_result exec tool_use_id=gamma-call",
      "gamma output",
      "Subagent's final reply:",
      "child done",
      "Subagent Beta /root/beta thread=sub-beta",
      `Full transcript: ${saved("sub-beta")}`,
      'tool_use exec id=beta-call input="cat beta.txt"',
      "tool_result exec tool_use_id=beta-call",
      "beta output",
      "Subagent's final reply:",
      "child done",
      "Agent's final reply:",
      "done",
      "",
    ].join("\n"),
  );
});

test("a codex subagent whose rollout is missing keeps its heading and the grade goes on", async () => {
  const directory = codexCase("codex-subagent-missing");
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const result = await run(directory, ["--host", "codex", "--grade"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "subagent-missing",
  });

  const out = output(directory);
  const digest = readFileSync(join(out, "digest.txt"), "utf8");

  expect(result.code).toBe(0);
  expect(digest).toContain("Subagent Alpha /root/alpha thread=sub-alpha\n");
  expect(digest).toContain(
    `Subagent /root/beta thread=sub-beta\nrollout missing: no subagent-sub-beta.jsonl in ${realpathSync(out)}\nAgent's final reply:\n`,
  );

  expect(storedEvents(plans, "eval")[0]!.payload).toMatchObject({ verdict: "pass" });
});

test("a codex lead that leaves no rollout fails the trial", async () => {
  const silent = codexCase("codex-norollout");
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const missing = await run(silent, ["--host", "codex"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "norollout",
  });

  expect(storedEvents(plans, "eval")).toEqual([]);

  const unnamed = codexCase("codex-nomodel");
  const nomodel = await run(unnamed, ["--host", "codex", "--grade"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "nomodel",
  });

  expect(nomodel.code).toBe(1);
  expect(nomodel.stderr).toBe(
    `eval failed: the transcript names no model (${output(unnamed)}); events: ${output(unnamed)}/events.jsonl\n`,
  );

  expect(existsSync(join(output(unnamed), "grade.md"))).toBe(false);
  expect(storedEvents(plans, "eval")).toEqual([]);

  const header = codexCase("codex-header");
  const started = await run(header, ["--host", "codex"], {
    ...codexEnv(),
    PLANS_DIR: plans,
    EVAL_CODEX_LEAD: "header",
  });

  expect(started.code).toBe(1);
  expect(storedEvents(plans, "eval")).toEqual([]);

  expect(missing.code).toBe(1);
  expect(missing.stderr).toBe(
    `eval failed: transcript is empty (${output(silent)}); stderr: ${output(silent)}/stderr.log, events: ${output(silent)}/events.jsonl\n`,
  );
});

test("each host refusal prints one line before any run directory", async () => {
  const cases: [string, string[], string, NodeJS.ProcessEnv?][] = [
    [
      makeCase("host-unlisted"),
      ["--host", "codex"],
      "case <case> does not run on codex",
      codexEnv(),
    ],
    [
      makeCase("host-opencode-unlisted"),
      ["--host", "opencode"],
      "case <case> does not run on opencode",
      opencodeEnv(),
    ],
    [
      codexCase("host-unknown-line", "claude\ncursor\n"),
      ["--host", "codex"],
      "invalid hosts: cursor",
    ],
    [codexCase("host-empty", "\n"), [], "invalid hosts: empty"],
    [
      codexCase("host-claude-only", "claude\n"),
      ["--host", "codex"],
      "case <case> does not run on codex",
    ],
    [
      makeCase("host-bogus"),
      ["--host", "cursor"],
      `usage: ${"renga eval <case> [--grade] [--without <skills>] [--trials <n>] [--against <ref> --rule <file>] [--host <host>]"}`,
    ],
    [
      makeCase("host-twice"),
      ["--host", "claude", "--host", "claude"],
      "usage: renga eval <case> [--grade] [--without <skills>] [--trials <n>] [--against <ref> --rule <file>] [--host <host>]",
    ],
  ];

  const flagged = codexCase("host-flags");
  writeFileSync(join(flagged, "flags"), "--model opus\n");
  cases.push([
    flagged,
    ["--host", "codex"],
    "invalid hosts: flags holds claude flags, so the case cannot run on codex",
    codexEnv(),
  ]);

  const hidden = codexCase("host-hide");
  writeFileSync(join(hidden, "hide"), "eval-hidden-command\n");
  cases.push([
    hidden,
    ["--host", "codex"],
    "invalid hosts: the hide check reads Claude Code transcripts only",
    codexEnv(),
  ]);

  const opencodeFlagged = codexCase("host-opencode-flags", "claude\nopencode\n");
  writeFileSync(join(opencodeFlagged, "flags"), "--model opus\n");
  cases.push([
    opencodeFlagged,
    ["--host", "opencode"],
    "invalid hosts: flags holds claude flags, so the case cannot run on opencode",
    opencodeEnv(),
  ]);

  const opencodeHidden = codexCase("host-opencode-hide", "claude\nopencode\n");
  writeFileSync(join(opencodeHidden, "hide"), "eval-hidden-command\n");
  cases.push([
    opencodeHidden,
    ["--host", "opencode"],
    "invalid hosts: the hide check reads Claude Code transcripts only",
    opencodeEnv(),
  ]);

  for (const [directory, args, message, additions] of cases) {
    const result = await run(directory, args, additions);

    expect(result.code).toBe(2);
    const named = message.startsWith("usage:")
      ? message
      : message.replace("<case>", basename(directory));

    expect(result.stderr).toBe(`${named}\n`);
    expect(existsSync(join("/tmp/evals", basename(directory)))).toBe(false);
  }

  const missing = codexCase("host-no-codex");
  const cli = join(source, "packages/cli/src/cli.ts");
  const result = await runCommand(
    [process.execPath, cli, "--root", join(root, "skills"), "eval", missing, "--host", "codex"],
    { cwd: temporary, env: { ...env, PATH: `${join(temporary, "bin")}:/usr/bin:/bin` } },
  );

  expect(result.code).toBe(2);
  expect(result.stderr).toBe("codex CLI not on PATH\n");
  expect(existsSync(join("/tmp/evals", basename(missing)))).toBe(false);

  const absent = codexCase("host-no-opencode", "claude\nopencode\n");
  const refused = await runCommand(
    [process.execPath, cli, "--root", join(root, "skills"), "eval", absent, "--host", "opencode"],
    { cwd: temporary, env: { ...env, PATH: `${join(temporary, "bin")}:/usr/bin:/bin` } },
  );

  expect(refused.code).toBe(2);
  expect(refused.stderr).toBe("opencode CLI not on PATH\n");
  expect(existsSync(join("/tmp/evals", basename(absent)))).toBe(false);
});

test("a run that names the claude host matches a run without --host", async () => {
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  for (const args of [[], ["--host", "claude"]]) {
    const directory = makeCase(`claude-host-${args.length}`);
    const result = await run(directory, ["--grade", "--trials", "2", ...args], {
      PLANS_DIR: plans,
    });

    expect(result.code).toBe(0);
    expect(trialLines(result.stdout).map((line) => line.split(" ").slice(0, 4).join(" "))).toEqual([
      "trial 1/2: PASS 1/1",
      "trial 2/2: PASS 1/1",
    ]);

    expect(existsSync(join(output(directory), "work/app/.agents"))).toBe(false);
    expect(readFileSync(join(output(directory), "work/app/.git/info/exclude"), "utf8")).toBe(
      ".claude/\n",
    );
  }

  const events = storedEvents(plans, "eval");
  expect(events).toHaveLength(4);
  for (const event of events) expect(event.payload).not.toHaveProperty("host");
});

test("a codex run refuses a withheld skill the case carries under either repo skill root", async () => {
  for (const root of [".agents/skills", ".codex/skills"]) {
    const directory = codexCase(`codex-carried-${root.split("/")[0]!.slice(1)}`);
    mkdirSync(join(directory, "fixture", root, "tdd"), { recursive: true });
    writeFileSync(join(directory, "fixture", root, "tdd/SKILL.md"), "carried\n");

    const result = await run(directory, ["--host", "codex", "--without", "tdd"], codexEnv());
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `eval failed: the case carries the withheld skill tdd (${output(directory)})\n`,
    );

    expect(existsSync(join(output(directory), "codex-argv.txt"))).toBe(false);
  }
});

test("an ungraded codex run needs no claude on PATH, and a graded one does", async () => {
  const cli = join(source, "packages/cli/src/cli.ts");
  const path = `${join(temporary, "codex-bin")}:/usr/bin:/bin`;
  const codex = codexEnv();
  for (const graded of [false, true]) {
    const directory = codexCase(`codex-only-${graded}`);
    const result = await runCommand(
      [
        process.execPath,
        cli,
        "--root",
        join(root, "skills"),
        "eval",
        directory,
        "--host",
        "codex",
        ...(graded ? ["--grade"] : []),
      ],
      { cwd: temporary, env: { ...env, ...codex, PATH: path } },
    );

    expect(result.code).toBe(graded ? 2 : 0);

    if (graded) expect(result.stderr).toBe("claude CLI not on PATH\n");
    else
      expect(readFileSync(join(output(directory), "codex-argv.txt"), "utf8")).toStartWith("exec\n");
  }
});

test("a case that lists codex beside claude flags or hide still runs on claude", async () => {
  const flagged = codexCase("claude-flags");
  writeFileSync(join(flagged, "flags"), "--verbose\n");
  expect((await run(flagged)).code).toBe(0);
});

test("a paired codex run links each side's text, counts no agents and points hooks at that side", async () => {
  const repo = await pairedRepo();
  const directory = codexCase("codex-paired");
  const rule = join(temporary, "rule.md");
  writeFileSync(rule, "keep rule\n");

  const result = await runPaired(
    repo,
    directory,
    ["--host", "codex", "--grade", "--trials", "2", "--against", "HEAD", "--rule", rule],
    codexEnv(),
  );

  const outs = trialLines(result.stdout).map(trialOut);

  expect(result.code).toBe(0);
  expect(outs).toHaveLength(4);

  for (const [index, out] of outs.entries()) {
    const alpha = readFileSync(join(out, "work/app/.agents/skills/alpha/SKILL.md"), "utf8");
    expect(alpha).toContain(index < 2 ? "tree text" : "ref\n");

    expect(readFileSync(join(out, "text.txt"), "utf8")).not.toContain(" agents/");
    expect(existsSync(join(out, "work/app/.claude"))).toBe(false);
    expect(readFileSync(join(out, "codex-home/hooks.json"), "utf8")).toContain(
      ` '--root' ${shellQuote(join(out, "text/skills"))} hook session-start`,
    );
  }
});

const fakeOpenCodeAuth = `const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const args = process.argv.slice(2);
const standalone = args.includes("--standalone");
const [verb, ...rest] = args.filter((arg) => arg !== "--standalone");
const store = standalone ? join(process.env.XDG_DATA_HOME, "credentials.json") : process.env.EVAL_OPENCODE_STORE;
const read = () => (existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : []);
const write = (list) => {
  mkdirSync(dirname(store), { recursive: true });
  writeFileSync(store, JSON.stringify(list, null, 2) + "\\n");
};
const list = read();
const find = (id) => list.find((entry) => entry.id === id);
if (verb === "export") {
  process.stdout.write(JSON.stringify(list, null, 2) + "\\n");
} else if (verb === "import") {
  const text = readFileSync(0, "utf8");
  if (standalone) writeFileSync(join(dirname(dirname(process.env.XDG_CONFIG_HOME)), "opencode-imported.json"), text);
  else {
    if (process.env.EVAL_OPENCODE_IMPORT_READY) {
      writeFileSync(process.env.EVAL_OPENCODE_IMPORT_READY, "");
      const pause = new Int32Array(new SharedArrayBuffer(4));
      for (let waited = 0; !existsSync(process.env.EVAL_OPENCODE_IMPORT_READY + ".release"); waited++) {
        if (waited === 500) process.exit(1);
        Atomics.wait(pause, 0, 0, 20);
      }
    }
    const counter = store + ".imports";
    const count = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
    writeFileSync(counter, String(count));
    if ((process.env.EVAL_OPENCODE_IMPORT_FAILS ?? "").split(" ").includes(String(count))) {
      process.stderr.write("import refused\\n");
      process.exit(1);
    }
  }
  for (const entry of JSON.parse(text)) {
    if (find(entry.id)) continue;
    const active = !list.some((other) => other.integrationID === entry.integrationID);
    list.push({ ...entry, active });
    if (!standalone && entry.id === process.env.EVAL_OPENCODE_RENAME_ON_IMPORT) list.at(-1).label = "Renamed";
  }
  write(list);
} else if (verb === "logout" || verb === "switch") {
  const [integrationID, id] = rest;
  const entry = find(id);
  if (!entry || entry.integrationID !== integrationID) process.exit(1);
  if (verb === "switch" && !standalone && process.env.EVAL_OPENCODE_SWITCH_FAILS) process.exit(1);
  if (verb === "switch") for (const other of list) if (other.integrationID === integrationID) other.active = other === entry;
  if (verb === "logout") {
    list.splice(list.indexOf(entry), 1);
    const next = list.find((other) => other.integrationID === integrationID);
    if (entry.active && next) next.active = true;
  }
  write(list);
} else if (verb === "rename" || verb === "move") {
  if (verb === "rename") find(rest[0]).label = "Renamed";
  else find(rest[0]).integrationID = "other";
  write(list);
} else if (verb === "refresh" || verb === "change") {
  for (const id of rest[0].split(" ")) {
    const entry = find(id);
    entry.value = verb === "refresh"
      ? { ...entry.value, access: entry.value.access + "+", refresh: entry.value.refresh + "+" }
      : { ...entry.value, access: "operator", refresh: "operator" };
  }
  write(list);
}
`;

const fakeOpenCode = `#!/bin/sh
set -eu
log=\${EVAL_OPENCODE_LOG:-/dev/null}
auth() { ${shellQuote(process.execPath)} ${shellQuote(sharedScript(fakeOpenCodeAuth))} "$@"; }
if [ "$1" = auth ] && [ -n "\${EVAL_OPENCODE_STORE:-}" ]; then
  printf '%s\\n' "$*" >> "$log"
  shift
  auth "$@"
  exit
fi
if [ "$1" = auth ] && [ "$2" = export ]; then
  printf 'export pwd=%s data=%s\\n' "$(pwd -P)" "\${XDG_DATA_HOME:-unset}" >> "$log"
  if [ "\${EVAL_OPENCODE_SIGNIN:-stored}" = broken ]; then exit 3; fi
  if [ "\${3:-}" = --standalone ] && [ "\${EVAL_OPENCODE_CARRY:-ok}" = broken ]; then exit 4; fi
  if [ "\${EVAL_OPENCODE_SIGNIN:-stored}" = none ]; then printf '[]\\n'; else printf '%s\\n' '[{"id":"cred_stub","integrationID":"opencode","label":"Personal","value":{"type":"oauth"}}]'; fi
  exit 0
fi
if [ "$1" = auth ] && [ "$2" = import ]; then
  printf 'import %s\\n' "$*" >> "$log"
  cat > "$(dirname "$(dirname "$XDG_CONFIG_HOME")")/opencode-imported.json"
  exit 0
fi
sessions="$XDG_DATA_HOME/sessions"
if [ "$1" = session ] && [ "$2" = export ]; then
  printf 'session %s\\n' "$*" >> "$log"
  cat "$sessions/$4.json"
  exit 0
fi
[ "$1" = run ]
out=$(dirname "$(dirname "$XDG_CONFIG_HOME")")
printf '%s\\n' "$@" > "$out/opencode-argv.txt"
{
  printf 'pwd=%s\\n' "$(pwd -P)"
  printf 'home=%s\\n' "$HOME"
  printf 'config=%s\\n' "$XDG_CONFIG_HOME"
  printf 'data=%s\\n' "$XDG_DATA_HOME"
  printf 'state=%s\\n' "$XDG_STATE_HOME"
  printf 'cache=%s\\n' "$XDG_CACHE_HOME"
  printf 'config_dir=%s\\n' "\${OPENCODE_CONFIG_DIR:-unset}"
  printf 'stdin=%s\\n' "$(cat)"
  printf 'dirty=%s\\n' "$(git status --porcelain | wc -l | tr -d ' ')"
  printf 'shell_home=%s\\n' "$("$SHELL" -c 'printf %s "$HOME"')"
  printf 'login_home=%s\\n' "$("$SHELL" -l -c 'printf %s "$HOME"')"
  printf 'shell_config=%s\\n' "$("$SHELL" -c 'printf %s "\${XDG_CONFIG_HOME:-unset}"')"
  printf 'login_data=%s\\n' "$("$SHELL" -l -c 'printf %s "\${XDG_DATA_HOME:-unset}"')"
} > "$out/opencode-env.txt"
for root in "$(pwd)/.agents/skills" "$(pwd)/.opencode/skills" "$(pwd)/.claude/skills" "$HOME/.agents/skills" "$HOME/.claude/skills" "$XDG_CONFIG_HOME/opencode/skills"; do
  for skill in "$root"/*/SKILL.md; do
    if [ -f "$skill" ]; then printf '%s\\n' "$skill"; fi
  done
done > "$out/opencode-skills.txt"
for root in "$XDG_CONFIG_HOME/opencode/agents" "$(pwd)/.opencode/agents"; do
  for agent in "$root"/*.md; do
    if [ -f "$agent" ]; then printf '%s\\n' "$agent"; fi
  done
done > "$out/opencode-agents.txt"
mkdir -p "$sessions"
if [ -n "\${EVAL_OPENCODE_REFRESH:-}" ]; then auth refresh "$EVAL_OPENCODE_REFRESH" --standalone; fi
if [ -n "\${EVAL_OPENCODE_CHANGE:-}" ]; then auth change "$EVAL_OPENCODE_CHANGE"; fi
if [ -n "\${EVAL_OPENCODE_RENAME:-}" ]; then auth rename "$EVAL_OPENCODE_RENAME"; fi
if [ -n "\${EVAL_OPENCODE_MOVE:-}" ]; then auth move "$EVAL_OPENCODE_MOVE"; fi
if [ -n "\${EVAL_OPENCODE_EMPTY:-}" ]; then printf '[]' > "$XDG_DATA_HOME/credentials.json"; fi
if [ -n "\${EVAL_OPENCODE_READY:-}" ]; then
  trap 'exit 130' INT
  : > "$EVAL_OPENCODE_READY"
  while :; do sleep 0.1; done
fi
mode=\${EVAL_OPENCODE_LEAD:-plain}
if [ "$mode" != nosession ]; then
  model='"model":{"id":"stub-model","providerID":"opencode"},'
  if [ "$mode" = nomodel ]; then model=; fi
  printf '{"info":{"id":"ses_lead"},"messages":[{"type":"assistant",%s"content":[{"type":"tool","id":"c1","name":"read","state":{"status":"completed","input":{"path":".agents/skills/playbook/SKILL.md"},"content":[{"type":"text","text":"name: playbook"}]}},{"type":"tool","id":"c2","name":"subagent","state":{"status":"completed","input":{"agent":"playbook-agent"},"content":[],"metadata":{"sessionID":"ses_child"}}},{"type":"text","text":"done"}]}]}\\n' "$model" > "$sessions/ses_lead.json"
  if [ "$mode" != nochild ]; then
    printf '{"info":{"id":"ses_child"},"messages":[{"type":"assistant",%s"content":[{"type":"text","text":"child done"}]}]}\\n' "$model" > "$sessions/ses_child.json"
  fi
  printf '%s\\n' '{"type":"step_start","sessionID":"ses_lead"}' '{"type":"step_finish","sessionID":"ses_lead"}'
fi
exit "\${EVAL_AGENT_EXIT:-0}"
`;

function opencodeEnv(): NodeJS.ProcessEnv {
  const bin = join(temporary, "opencode-bin");
  mkdirSync(bin, { recursive: true });
  linkScript(join(bin, "opencode"), fakeOpenCode);
  return { PATH: `${bin}:${env.PATH}`, EVAL_OPENCODE_LOG: join(temporary, "opencode.log") };
}

const stubPlugin =
  'export function createPlugin() {\n  return { id: "stub", async setup() {} };\n}\n';

function opencodeCase(label: string): string {
  return codexCase(label, "claude\nopencode\n");
}

test("an opencode lead runs in the work repo, reads only the run's skills and subagents and stores its host", async () => {
  const directory = opencodeCase("opencode-lead");
  const plans = join(temporary, "plans");
  const installed = join(temporary, "home/.config/opencode");
  const operatorConfig = join(temporary, "xdg-config");

  mkdirSync(plans);
  mkdirSync(join(directory, "plans"));

  mkdirSync(join(root, "skills/eval-linked-sentinel"));
  writeFileSync(
    join(root, "skills/eval-linked-sentinel/SKILL.md"),
    "---\nname: eval-linked-sentinel\n---\n",
  );

  writeFileSync(
    join(root, "agents/eval-linked-agent.md"),
    "---\nname: eval-linked-agent\ndescription: linked sentinel\n---\nLinked.\n",
  );

  for (const sentinel of [
    join(temporary, "home/.agents/skills/eval-installed-sentinel"),
    join(temporary, "home/.claude/skills/eval-installed-sentinel"),
    join(installed, "skills/eval-installed-sentinel"),
  ]) {
    mkdirSync(sentinel, { recursive: true });
    writeFileSync(join(sentinel, "SKILL.md"), "---\nname: eval-installed-sentinel\n---\n");
  }

  mkdirSync(join(installed, "agents"));
  writeFileSync(
    join(installed, "agents/eval-installed-agent.md"),
    "---\ndescription: installed\nmode: subagent\n---\n",
  );

  const result = await run(directory, ["--host", "opencode", "--grade"], {
    ...opencodeEnv(),
    PLANS_DIR: plans,
    OPENCODE_CONFIG_DIR: installed,
    XDG_CONFIG_HOME: operatorConfig,
    XDG_DATA_HOME: "",
    XDG_STATE_HOME: "",
    XDG_CACHE_HOME: "",
  });

  const out = output(directory);
  const repo = join(out, "work/app");
  const state = join(out, "opencode-home");
  const config = join(state, "config/opencode");

  const skills = readFileSync(join(out, "opencode-skills.txt"), "utf8");
  const agents = readFileSync(join(out, "opencode-agents.txt"), "utf8");

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(readFileSync(join(out, "opencode-env.txt"), "utf8")).toBe(
    `pwd=${realpathSync(repo)}\nhome=${out}/home\nconfig=${state}/config\ndata=${state}/data\nstate=${state}/state\ncache=${state}/cache\nconfig_dir=unset\nstdin=test\ndirty=0\nshell_home=${env.HOME}\nlogin_home=${env.HOME}\nshell_config=${operatorConfig}\nlogin_data=unset\n`,
  );

  expect(skills).toContain(`${repo}/.agents/skills/eval-linked-sentinel/SKILL.md\n`);
  expect(skills).toContain(`${repo}/.agents/skills/playbook/SKILL.md\n`);
  expect(skills).not.toContain("eval-installed-sentinel");

  expect(agents).toContain(`${config}/agents/eval-linked-agent.md\n`);
  expect(agents).toContain(`${config}/agents/playbook-agent.md\n`);
  expect(agents).not.toContain("eval-installed-agent");
  expect(existsSync(join(repo, ".claude"))).toBe(false);
  expect(existsSync(join(repo, ".opencode"))).toBe(false);

  expect(readFileSync(join(config, "agents/eval-linked-agent.md"), "utf8")).toBe(
    '---\ndescription: "linked sentinel"\nmode: subagent\n---\nLinked.\n',
  );

  expect(readFileSync(join(config, "commands/plans.md"), "utf8")).toContain(
    "Load the `plans` skill",
  );

  expect(readFileSync(join(config, "AGENTS.md"), "utf8")).toBe(
    `This session runs with PLANS_DIR=${out}/work/plans, so the plans directory is there and not under $HOME.\n`,
  );

  const plugin = pathToFileURL(join(root, "skills/playbook/opencode/plugin.ts")).href;
  const stub = readFileSync(join(config, "plugins/renga.ts"), "utf8");
  expect(stub).toContain(
    `plugin = (await import(${JSON.stringify(plugin)})).createPlugin({ cli: ${JSON.stringify(join(state, "renga"))} });`,
  );

  expect(stub).toContain("every shell command stays blocked");

  const wrapper = readFileSync(join(state, "renga"), "utf8");
  expect(wrapper).toStartWith("#!/bin/sh\n");
  expect(wrapper).toContain(`\nexport HOME=${shellQuote(env.HOME!)}\n`);
  expect(wrapper).not.toContain("OPENCODE_");
  expect(wrapper).toContain(
    `export XDG_CONFIG_HOME=${shellQuote(operatorConfig)}\nunset XDG_DATA_HOME\n`,
  );

  expect(wrapper).toEndWith(
    `exec ${[bin, "--root", join(root, "skills")].map(shellQuote).join(" ")} "$@"\n`,
  );

  expect(readFileSync(join(out, "opencode-argv.txt"), "utf8")).toBe(
    "run\n--standalone\n--auto\n--format\njson\n",
  );

  const log = readFileSync(join(temporary, "opencode.log"), "utf8");
  expect(log).toBe(
    `export pwd=${realpathSync(env.HOME!)} data=unset\nimport auth import --standalone\nexport pwd=${realpathSync(repo)} data=${state}/data\nsession session export --standalone ses_lead\nsession session export --standalone ses_child\n`,
  );

  expect(readFileSync(join(out, "opencode-imported.json"), "utf8")).toBe(
    '[{"id":"cred_stub","integrationID":"opencode","label":"Personal","value":{"type":"oauth"}}]\n',
  );

  expect(statSync(state).mode & 0o777).toBe(0o700);
  expect(existsSync(join(state, "data"))).toBe(false);

  for (const artifact of artifacts) expect(statSync(join(out, artifact)).isFile()).toBe(true);
  expect(readFileSync(join(out, "transcript.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
  expect(readFileSync(join(out, "digest.txt"), "utf8")).toBe(
    [
      `Full transcript: ${realpathSync(join(out, "transcript.jsonl"))}`,
      `tool_use read id=c1 input=${JSON.stringify(JSON.stringify({ path: ".agents/skills/playbook/SKILL.md" }))}`,
      "tool_result read tool_use_id=c1",
      "name: playbook",
      `tool_use subagent id=c2 input=${JSON.stringify(JSON.stringify({ agent: "playbook-agent" }))}`,
      "tool_result subagent tool_use_id=c2 session=ses_child",
      "",
      "done",
      "[sub ses_child] child done",
      "Agent's final reply:",
      "done",
      "",
    ].join("\n"),
  );

  expect(graderInput(out)).toContain("[sub ses_child] child done");
  expect(readFileSync(join(repo, ".git/info/exclude"), "utf8")).toContain(
    "\n/.agents/skills/playbook\n",
  );

  const events = storedEvents(plans, "eval");
  expect(events).toHaveLength(1);
  expect(events[0]!.payload).toMatchObject({
    case: basename(directory),
    models: ["opencode/stub-model"],
    exit: 0,
    verdict: "pass",
    host: "opencode",
  });
});

test("an opencode lead with no stored sign-in imports nothing and still runs", async () => {
  const directory = opencodeCase("opencode-unsigned");
  const result = await run(directory, ["--host", "opencode"], {
    ...opencodeEnv(),
    EVAL_OPENCODE_SIGNIN: "none",
  });

  expect(result.code).toBe(0);
  expect(readFileSync(join(temporary, "opencode.log"), "utf8")).not.toContain("import");
  expect(existsSync(join(output(directory), "opencode-imported.json"))).toBe(false);
});

test("opencode trials name the host and model on each trial line and read the sign-in for each", async () => {
  const directory = opencodeCase("opencode-trials");
  const result = await run(
    directory,
    ["--host", "opencode", "--grade", "--trials", "2"],
    opencodeEnv(),
  );

  const lines = trialLines(result.stdout);

  expect(result.code).toBe(0);
  expect(lines).toEqual([
    `trial 1/2: opencode opencode/stub-model PASS 1/1 ${trialOut(lines[0]!)}`,
    `trial 2/2: opencode opencode/stub-model PASS 1/1 ${trialOut(lines[1]!)}`,
  ]);

  const log = readFileSync(join(temporary, "opencode.log"), "utf8").split("\n");
  expect(
    log.filter((line) => line.startsWith(`export pwd=${realpathSync(env.HOME!)} `)),
  ).toHaveLength(2);

  expect(log.filter((line) => line.startsWith("import "))).toHaveLength(2);
});

function credential(id: string, label: string, active: boolean) {
  return {
    id,
    integrationID: "opencode",
    label,
    active,
    value: { type: "oauth", methodID: "device", refresh: `r-${id}`, access: `a-${id}`, expires: 1 },
  };
}

type StoredCredential = ReturnType<typeof credential>;

function operatorStore(): string {
  const path = join(temporary, "opencode-store.json");
  const list = [credential("cred_a", "Personal", true), credential("cred_b", "Work", false)];
  writeFileSync(path, `${JSON.stringify(list, null, 2)}\n`);
  return path;
}

function stored(path: string): StoredCredential[] {
  return JSON.parse(readFileSync(path, "utf8"));
}

function storedAccess(path: string, id: string): string | undefined {
  return stored(path).find((entry) => entry.id === id)?.value.access;
}

async function readyOrExited(ready: string, result: Promise<unknown>): Promise<void> {
  let exited = false;
  void result.then(() => (exited = true));

  while (!existsSync(ready) && !exited) await Bun.sleep(20);

  if (!existsSync(ready))
    throw new Error(`exited before ${ready}: ${JSON.stringify(await result)}`);
}

function signInEnv(store: string, additions: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...opencodeEnv(), EVAL_OPENCODE_STORE: store, ...additions };
}

function operatorWrites(): string[] {
  return readFileSync(join(temporary, "opencode.log"), "utf8")
    .split("\n")
    .filter(
      (line) => /^auth (logout|switch|import)/u.test(line) && !line.endsWith(" --standalone"),
    );
}

test("an opencode run hands a refreshed entry back under its id and the next trial starts from it", async () => {
  const store = operatorStore();
  const [personal, work] = stored(store);
  const directory = opencodeCase("opencode-handback");
  const result = await run(
    directory,
    ["--host", "opencode", "--grade", "--trials", "2"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a" }),
  );

  const [first, second] = trialLines(result.stdout).map(trialOut);
  const carried = (out: string) =>
    JSON.parse(readFileSync(join(out, "opencode-imported.json"), "utf8")).find(
      (entry: StoredCredential) => entry.id === "cred_a",
    ).value.access;

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(stored(store)).toEqual([
    work!,
    { ...personal!, value: { ...personal!.value, access: "a-cred_a++", refresh: "r-cred_a++" } },
  ]);

  expect([carried(first!), carried(second!)]).toEqual(["a-cred_a", "a-cred_a+"]);
  expect(operatorWrites()).toEqual([
    "auth logout opencode cred_a",
    "auth import",
    "auth switch opencode cred_a",
    "auth logout opencode cred_a",
    "auth import",
    "auth switch opencode cred_a",
  ]);

  expect(existsSync(join(first!, "opencode-home/data"))).toBe(false);
});

test("an opencode run keeps an entry the operator changed during the trial", async () => {
  const store = operatorStore();
  const directory = opencodeCase("opencode-handback-kept");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a", EVAL_OPENCODE_CHANGE: "cred_a" }),
  );

  expect(result.code).toBe(0);
  expect(result.stderr).toBe(
    "sign in kept: your OpenCode credential cred_a changed during the run, so it stays as you left it\n",
  );

  expect(storedAccess(store, "cred_a")).toBe("operator");
  expect(operatorWrites()).toEqual([]);

  const next = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a" }),
  );

  const carried = JSON.parse(
    readFileSync(join(output(directory), "opencode-imported.json"), "utf8"),
  );

  expect(next.code).toBe(0);
  expect(carried[0].value.access).toBe("operator");
  expect(storedAccess(store, "cred_a")).toBe("operator+");
});

test("an opencode run hands back an entry the operator only renamed during the trial", async () => {
  const store = operatorStore();
  const directory = opencodeCase("opencode-handback-renamed");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a", EVAL_OPENCODE_RENAME: "cred_a" }),
  );

  const entry = stored(store).find((credential) => credential.id === "cred_a")!;

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect([entry.label, entry.value.access, entry.active]).toEqual(["Renamed", "a-cred_a+", true]);
});

test("an opencode run finishes the hand-back when the operator renames the entry right after the import", async () => {
  const store = operatorStore();
  const directory = opencodeCase("opencode-handback-renamed-late");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a", EVAL_OPENCODE_RENAME_ON_IMPORT: "cred_a" }),
  );

  const entry = stored(store).find((credential) => credential.id === "cred_a")!;

  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect([entry.label, entry.value.access, entry.active]).toEqual(["Renamed", "a-cred_a+", true]);
});

test("an opencode run keeps an entry the operator moved to another integration during the trial", async () => {
  const store = operatorStore();
  const directory = opencodeCase("opencode-handback-moved");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a", EVAL_OPENCODE_MOVE: "cred_a" }),
  );

  const entry = stored(store).find((credential) => credential.id === "cred_a")!;

  expect(result.code).toBe(0);
  expect(result.stderr).toBe(
    "sign in kept: your OpenCode credential cred_a changed during the run, so it stays as you left it\n",
  );

  expect([entry.integrationID, entry.value.access]).toEqual(["other", "a-cred_a"]);
  expect(operatorWrites()).toEqual([]);
});

test("an opencode run whose replace fails puts the entry back, keeps its data dir and fails", async () => {
  const store = operatorStore();
  const [, work] = stored(store);
  const directory = opencodeCase("opencode-handback-failed");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a cred_b", EVAL_OPENCODE_IMPORT_FAILS: "2" }),
  );

  const out = output(directory);
  const data = join(out, "opencode-home/data");

  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `eval failed: could not hand the refreshed OpenCode sign-in back: handed back cred_a, failed on cred_b; your entry for cred_b is put back as it was before the trial; the run's sign-in is kept in ${data} (${out}); stderr: ${out}/stderr.log\n`,
  );

  expect(stored(store).find((entry) => entry.id === "cred_b")).toEqual(work);
  expect(storedAccess(store, "cred_a")).toBe("a-cred_a+");
  expect(storedAccess(join(data, "credentials.json"), "cred_b")).toBe("a-cred_b+");
});

test("an opencode run whose replace of the active entry fails makes it active again", async () => {
  const store = operatorStore();
  const before = stored(store);
  const directory = opencodeCase("opencode-handback-active");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a", EVAL_OPENCODE_IMPORT_FAILS: "1" }),
  );

  expect(result.code).toBe(1);
  expect(result.stderr).toContain(
    ": handed back none, failed on cred_a; your entry for cred_a is put back as it was before the trial; ",
  );

  expect(stored(store).toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(before);
});

test("an opencode run that refreshes an inactive entry leaves the active account to the store", async () => {
  const store = operatorStore();
  const directory = opencodeCase("opencode-handback-inactive");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_b" }),
  );

  expect(result.code).toBe(0);
  expect(storedAccess(store, "cred_b")).toBe("a-cred_b+");
  expect(operatorWrites()).toEqual(["auth logout opencode cred_b", "auth import"]);
});

test("an opencode run whose switch back fails counts the entry handed back and fails", async () => {
  const store = operatorStore();
  const directory = opencodeCase("opencode-handback-switch");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a", EVAL_OPENCODE_SWITCH_FAILS: "1" }),
  );

  const out = output(directory);

  expect(result.code).toBe(1);
  expect(result.stderr).toContain(
    `: handed back cred_a, failed on cred_a; cred_a is no longer your active opencode account; the run's sign-in is kept in ${out}/opencode-home/data (`,
  );

  expect(storedAccess(store, "cred_a")).toBe("a-cred_a+");
});

test("an opencode run whose store comes back empty after the trial keeps the data dir and fails", async () => {
  const store = operatorStore();
  const before = readFileSync(store, "utf8");
  const directory = opencodeCase("opencode-handback-empty");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_EMPTY: "1" }),
  );

  const out = output(directory);

  expect(result.code).toBe(1);
  expect(result.stderr).toContain(
    `could not read the run's OpenCode sign-in after the trial: it holds no credential; it is kept in ${out}/opencode-home/data (`,
  );

  expect(readFileSync(store, "utf8")).toBe(before);
  expect(existsSync(join(out, "opencode-home/data"))).toBe(true);
});

test("an opencode run whose put back fails too says the entry is gone", async () => {
  const store = operatorStore();
  const directory = opencodeCase("opencode-handback-gone");
  const result = await run(
    directory,
    ["--host", "opencode"],
    signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a cred_b", EVAL_OPENCODE_IMPORT_FAILS: "2 3" }),
  );

  const out = output(directory);

  expect(result.code).toBe(1);
  expect(result.stderr).toContain(
    `: handed back cred_a, failed on cred_b; putting it back failed too, so your OpenCode entry cred_b is gone; the run's sign-in is kept in ${out}/opencode-home/data (`,
  );

  expect(stored(store).map((entry) => entry.id)).toEqual(["cred_a"]);
  expect(storedAccess(join(out, "opencode-home/data/credentials.json"), "cred_b")).toBe(
    "a-cred_b+",
  );
});

test("an opencode run that refreshed nothing leaves the operator's store as it was", async () => {
  const store = operatorStore();
  const exported = () =>
    Bun.spawnSync([join(temporary, "opencode-bin/opencode"), "auth", "export"], {
      env: { ...env, ...signInEnv(store) },
    }).stdout.toString();

  const before = exported();
  const directory = opencodeCase("opencode-handback-unchanged");
  const result = await run(
    directory,
    ["--host", "opencode", "--grade", "--trials", "2"],
    signInEnv(store),
  );

  expect(result.code).toBe(0);
  expect(before).toContain('"id": "cred_a"');
  expect(exported()).toBe(before);
  expect(operatorWrites()).toEqual([]);
});

test("a signal that lands while the opencode hand-back writes ends the run once the write is done", async () => {
  const store = operatorStore();
  const ready = join(temporary, "opencode-import-ready");
  const directory = opencodeCase("opencode-handback-signal");
  const started = startCommand(
    [bin, "--root", join(root, "skills"), "eval", directory, "--host", "opencode"],
    {
      cwd: temporary,
      env: {
        ...env,
        ...signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a", EVAL_OPENCODE_IMPORT_READY: ready }),
      },
    },
  );

  await readyOrExited(ready, started.result);
  started.child.kill("SIGTERM");
  writeFileSync(`${ready}.release`, "");

  const result = await started.result;
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(143);
  expect(storedAccess(store, "cred_a")).toBe("a-cred_a+");
});

test("an interrupted opencode run still hands the refreshed entry back", async () => {
  const store = operatorStore();
  const ready = join(temporary, "opencode-ready");
  const directory = opencodeCase("opencode-handback-interrupt");
  const started = startCommand(
    [bin, "--root", join(root, "skills"), "eval", directory, "--host", "opencode"],
    {
      cwd: temporary,
      env: {
        ...env,
        ...signInEnv(store, { EVAL_OPENCODE_REFRESH: "cred_a", EVAL_OPENCODE_READY: ready }),
      },
    },
  );

  await readyOrExited(ready, started.result);
  started.child.kill("SIGINT");

  const result = await started.result;
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(130);
  expect(storedAccess(store, "cred_a")).toBe("a-cred_a+");
});

test("an agent OpenCode cannot load fails the trial before the lead starts", async () => {
  const directory = opencodeCase("opencode-bad-agent");
  writeFileSync(join(root, "agents/eval-broken.md"), "no frontmatter\n");

  const result = await run(directory, ["--host", "opencode"], opencodeEnv());
  const out = output(directory);

  expect(result.code).toBe(1);
  expect(result.stderr).toStartWith(
    "eval failed: agents/eval-broken.md does not translate for OpenCode: ",
  );

  expect(result.stderr).toEndWith(` (${out}); stderr: ${out}/stderr.log\n`);
  expect(existsSync(join(out, "opencode-argv.txt"))).toBe(false);
  expect(existsSync(join(out, "opencode-home/data"))).toBe(false);
});

test("a sign-in OpenCode cannot export fails the trial before the lead starts", async () => {
  const directory = opencodeCase("opencode-broken-signin");
  const result = await run(directory, ["--host", "opencode"], {
    ...opencodeEnv(),
    EVAL_OPENCODE_SIGNIN: "broken",
  });

  const out = output(directory);

  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `eval failed: could not read your OpenCode sign-in: opencode auth export exited 3 (${out}); stderr: ${out}/stderr.log\n`,
  );

  expect(existsSync(join(out, "opencode-argv.txt"))).toBe(false);
});

test("a subagent session OpenCode cannot export fails the trial and names it", async () => {
  const directory = opencodeCase("opencode-nochild");
  const result = await run(directory, ["--host", "opencode"], {
    ...opencodeEnv(),
    EVAL_OPENCODE_LEAD: "nochild",
  });

  const out = output(directory);

  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `eval failed: could not export the OpenCode sessions ses_child, partial transcript in transcript.partial.jsonl (${out}); stderr: ${out}/stderr.log\n`,
  );

  expect(existsSync(join(out, "transcript.jsonl"))).toBe(false);
  expect(
    readFileSync(join(out, "transcript.partial.jsonl"), "utf8").trim().split("\n"),
  ).toHaveLength(1);

  expect(existsSync(join(out, "opencode-home/data"))).toBe(false);
});

test("an opencode lead that leaves no session or names no model fails and stores no event", async () => {
  const plans = join(temporary, "plans");
  mkdirSync(plans);

  const silent = opencodeCase("opencode-nosession");
  const missing = await run(silent, ["--host", "opencode"], {
    ...opencodeEnv(),
    PLANS_DIR: plans,
    EVAL_OPENCODE_LEAD: "nosession",
  });

  expect(missing.code).toBe(1);
  expect(missing.stderr).toBe(
    `eval failed: transcript is empty (${output(silent)}); stderr: ${output(silent)}/stderr.log, events: ${output(silent)}/events.jsonl\n`,
  );

  const unnamed = opencodeCase("opencode-nomodel");
  const nomodel = await run(unnamed, ["--host", "opencode", "--grade"], {
    ...opencodeEnv(),
    PLANS_DIR: plans,
    EVAL_OPENCODE_LEAD: "nomodel",
  });

  expect(nomodel.code).toBe(1);
  expect(nomodel.stderr).toBe(
    `eval failed: the transcript names no model (${output(unnamed)}); events: ${output(unnamed)}/events.jsonl\n`,
  );

  expect(storedEvents(plans, "eval")).toEqual([]);
});

test("an opencode run refuses a withheld skill the case carries under any skill root it reads", async () => {
  for (const root of [".agents/skills", ".opencode/skills", ".claude/skills"]) {
    const directory = opencodeCase(`opencode-carried-${root.split("/")[0]!.slice(1)}`);
    mkdirSync(join(directory, "fixture", root, "tdd"), { recursive: true });
    writeFileSync(join(directory, "fixture", root, "tdd/SKILL.md"), "carried\n");

    const result = await run(directory, ["--host", "opencode", "--without", "tdd"], opencodeEnv());
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `eval failed: the case carries the withheld skill tdd (${output(directory)})\n`,
    );

    expect(existsSync(join(output(directory), "opencode-argv.txt"))).toBe(false);
  }
});

test("a paired opencode run links each side's text, counts agents and points the plugin at that side", async () => {
  const repo = await pairedRepo();
  writeText(repo, { "agents/helper.md": "---\ndescription: helper ref\n---\nRef helper.\n" });
  await git(repo, "add", "agents/helper.md");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "helper");
  writeText(repo, {
    "skills/playbook/opencode/plugin.ts": stubPlugin,
    "agents/helper.md": "---\ndescription: helper tree\n---\nTree helper.\n",
  });

  const directory = opencodeCase("opencode-paired");
  const rule = join(temporary, "rule.md");
  writeFileSync(rule, "keep rule\n");

  const result = await runPaired(
    repo,
    directory,
    ["--host", "opencode", "--grade", "--trials", "2", "--against", "HEAD", "--rule", rule],
    opencodeEnv(),
  );

  const outs = trialLines(result.stdout).map(trialOut);

  expect(result.code).toBe(0);
  expect(outs).toHaveLength(4);

  for (const [index, out] of outs.entries()) {
    const config = join(out, "opencode-home/config/opencode");
    const alpha = readFileSync(join(out, "work/app/.agents/skills/alpha/SKILL.md"), "utf8");
    expect(alpha).toContain(index < 2 ? "tree text" : "ref\n");

    expect(readFileSync(join(out, "text.txt"), "utf8")).toContain(" agents/helper.md\n");
    expect(readFileSync(join(config, "agents/helper.md"), "utf8")).toContain(
      index < 2 ? "helper tree" : "helper ref",
    );

    expect(readFileSync(join(config, "plugins/renga.ts"), "utf8")).toContain(
      JSON.stringify(pathToFileURL(join(repo, "skills/playbook/opencode/plugin.ts")).href),
    );

    expect(readFileSync(join(out, "opencode-home/renga"), "utf8")).toContain(
      ` '--root' ${shellQuote(join(out, "text/skills"))} "$@"`,
    );
  }
});

test("a plugin that does not load fails the trial before the lead starts", async () => {
  const repo = await pairedRepo();
  writeText(repo, {
    "skills/playbook/opencode/plugin.ts": "export function createPlugin() {}\n",
    "agents/helper.md": "---\ndescription: helper\n---\nHelper.\n",
  });

  const directory = opencodeCase("opencode-bad-plugin");
  const result = await runPaired(repo, directory, ["--host", "opencode"], opencodeEnv());
  const out = output(directory);
  const plugin = join(repo, "skills/playbook/opencode/plugin.ts");

  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `eval failed: the OpenCode plugin at ${plugin} does not load (${out}); stderr: ${out}/stderr.log\n`,
  );

  expect(existsSync(join(out, "opencode-argv.txt"))).toBe(false);
  expect(existsSync(join(out, "opencode-home/data"))).toBe(false);
});

test("a sign-in the run cannot export after the trial fails the trial and keeps the data dir", async () => {
  const directory = opencodeCase("opencode-uncarried");
  const result = await run(directory, ["--host", "opencode"], {
    ...opencodeEnv(),
    EVAL_OPENCODE_CARRY: "broken",
  });

  const out = output(directory);

  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `eval failed: could not read the run's OpenCode sign-in after the trial: opencode auth export exited 4; it is kept in ${out}/opencode-home/data (${out}); stderr: ${out}/stderr.log\n`,
  );

  expect(existsSync(join(out, "opencode-home/data"))).toBe(true);
});
