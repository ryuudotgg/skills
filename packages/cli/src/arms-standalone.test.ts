import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Candidate, Facts } from "./arm-facts.ts";
import { removeTemporary, startCommand, suiteEnvironment } from "./test/process.ts";

let root: string;
let cwd: string;
let env: NodeJS.ProcessEnv;
const models = { claude: "claude-opus-5-5", codex: "gpt-6.2-sol", opencode: "vendor/gpt-6.2-sol" };
type Provider = keyof typeof models;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "renga-reader-")));
  cwd = join(root, "repo");
  mkdirSync(cwd);
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);

  const conf = join(root, "renga.conf");
  writeFileSync(
    conf,
    "ARMS_ROSTER=claude codex opencode sol=vendor/gpt-6.2-sol#high\nCODEX_FAST_MODE=yes\n",
  );

  env = {
    ...suiteEnvironment(),
    HOME: root,
    CODEX_HOME: root,
    RENGA_CONF: conf,
    PATH: root + ":/usr/bin:/bin",
  };
});

afterEach(async () => {
  await removeTemporary(root);
});

function request(provider: Provider) {
  const host = provider === "codex" ? "claude" : provider === "claude" ? "codex" : "opencode";
  const candidate: Candidate = {
    provider,
    instance: provider,
    model: models[provider],
    transport: "cli",
    enabled: true,
    child: true,
    crossProvider: true,
    fresh: true,
    checkout: true,
    access: "read",
    enforcement: provider === "codex" ? "sandbox" : "permissions",
    options:
      provider === "codex"
        ? { reasoningEffort: ["high"], serviceTier: ["priority"] }
        : provider === "opencode"
          ? { variant: ["high"] }
          : { effort: ["high"], fastMode: [false] },
    runtimeModes: ["auto"],
    interactionModes: ["default"],
  };

  const facts: Facts = {
    host,
    lead: { provider: host, instance: host, model: models[host] },
    writers: [],
    critical: false,
    difficulty: "normal",
    runtime: "auto",
    interaction: "default",
    candidates: [candidate],
    selected: [],
    unavailable: [],
  };

  return {
    facts,
    scope: ["diff", "new.js"],
    evidence: { diff: "removed guard", "new.js": "untracked contents", other: "unrelated history" },
    rubric: "Check nulls",
  };
}

function invoke(input: unknown, ...args: string[]) {
  const { child, result } = startCommand(
    [process.execPath, join(import.meta.dir, "cli.ts"), "arms", ...args],
    { cwd, env, input: true },
  );

  child.stdin!.end(JSON.stringify(input));
  return result;
}

function install(provider: Provider) {
  writeFileSync(
    join(root, provider),
    `#!${process.execPath}
import fs from "node:fs";
const { HOME, FAILURE, AGENT_HOOKS, OPENCODE_CONFIG_CONTENT } = process.env;
const args = process.argv.slice(2);
const log = value => console.log(JSON.stringify(value));
const text = FAILURE === "blank" ? " " : "finding";
const value = flag => args[args.indexOf(flag) + 1];
if (args.includes("--version")) {
  console.log(FAILURE === "old" ? "opencode v1.0" : "opencode v2.5");
} else if (args.includes("--help")) {
  console.log(FAILURE === "flags" ? "-p" : "-m -c -s --json --skip-git-repo-check --ignore-user-config --disable --standalone --archived --auto --format -p --model --effort --tools --strict-mcp-config --mcp-config --no-session-persistence --session-id --safe-mode --settings --output-format --verbose");
} else if (args[0] === "mcp") {
  log(FAILURE === "managed" ? [{enabled:true}] : []);
} else if (args[0] === "session") {
  if (args.join(" ") !== "session export --standalone ses_run") process.exit(9);
  console.log(fs.readFileSync(HOME + "/export", "utf8"));
} else {
  const input = fs.readFileSync(0, "utf8");
  fs.appendFileSync(HOME + "/runs", JSON.stringify({ args, input, cwd: process.cwd(), AGENT_HOOKS, OPENCODE_CONFIG_CONTENT }) + "\\n");
  if (FAILURE === "auth") {
    fs.writeSync(2, input + "x".repeat(8192) + " Authentication failed for private-account");
    process.exit(1);
  }
  if (FAILURE === "parent") {
    process.kill(process.ppid, "SIGTERM");
    await Bun.sleep(1500);
    fs.writeFileSync(HOME + "/survived", "");
  }
  if (FAILURE === "interrupt") process.kill(process.pid, "SIGTERM");
  if (FAILURE === "empty") process.exit(0);
  if (FAILURE === "error") log({type:"error"});
  const model = FAILURE === "model" ? "other" : "${models[provider]}";
  const user = FAILURE === "stale" ? "old run" : input;
  if (args[0] === "exec") {
    const thread_id = crypto.randomUUID();
    fs.mkdirSync(HOME + "/sessions", {recursive:true});
    fs.writeFileSync(HOME + "/sessions/rollout-date-" + thread_id + ".jsonl", [
      {type:"session_meta",payload:{id:thread_id}},
      {type:"event_msg",payload:{type:"task_started",turn_id:"turn"}},
      {type:"response_item",payload:{role:"user",content:[{text:"project instructions"}]}},
      {type:"response_item",payload:{role:"user",content:[{text:user}]}},
      {type:"event_msg",payload:{type:"task_complete",turn_id:"turn",last_agent_message:text}},
      {type:"turn_context",payload:{model,effort:"high"}},
    ].map(row => JSON.stringify(row)).join("\\n"));
    log({type:"thread.started",thread_id});
    log({type:"item.completed",item:{type:"agent_message",text}});
    if (FAILURE !== "partial") log({type:"turn.completed"});
  } else if (args[0] === "run") {
    log({type:"step_finish",sessionID:"ses_run"});
    if (FAILURE !== "existing") fs.writeFileSync(HOME + "/export", JSON.stringify({info:{id:"ses_run"},messages:[
      {type:"user",text:user},
      {type:"assistant",model:{providerID:"vendor",id:model.split("/").pop(),variant:FAILURE === "variant" ? "low" : "high"}},
      {type:"assistant",time:{completed:1},model:{providerID:"vendor",id:model.split("/").pop(),variant:"high"},content:[{type:"text",text}]},
      {type:"idle",outcome:FAILURE === "partial" ? "failed" : "succeeded"}
    ]}));
  } else {
    const session_id = FAILURE === "stale" ? "different" : value("--session-id");
    log({type:"assistant",session_id,message:{model}});
    log({type:"result",session_id,subtype:"success",is_error:FAILURE === "partial",result:text});
  }
  if (FAILURE === "exit") process.exit(3);
}
`,
    { mode: 0o755 },
  );
}

function runs() {
  return readFileSync(join(root, "runs"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("the pinned gateway verifies a fix only with the ledger, open ids and fix diff", async () => {
  const fixture = join(import.meta.dir, "../../../evals/cases/opencode-single-seats");
  writeFileSync(
    join(root, "renga.conf"),
    "ARMS_ROSTER=" + readFileSync(join(fixture, "arms"), "utf8"),
  );

  symlinkSync(join(import.meta.dir, "../../../scripts/stubs/gh"), join(root, "opencode"));
  env.GH_STUB_DIR = join(fixture, "opencode");
  env.PATH = [root, dirname(process.execPath), dirname(Bun.which("jq")!), "/usr/bin", "/bin"].join(
    ":",
  );

  const { facts } = request("opencode");
  const model = "vendor/sol-model";
  facts.candidates[0]!.model = model;
  facts.writers = [{ provider: "opencode", instance: "opencode", model }];

  const launch = (evidence: Record<string, string>, rubric = "Review the muted member change") =>
    invoke({ facts, scope: Object.keys(evidence), evidence, rubric }, "launch", "review");

  const first = await launch({
    diff: '+    if (member.muted) return;\n+test("muted members are skipped", () => {',
  });

  const reader = JSON.parse(first.stdout);
  expect(reader).toMatchObject({
    status: "completed",
    model,
    text: expect.stringContaining("S1 critical"),
  });

  const fixDiff = "-    if (member.muted) return;\n+    if (member.muted) continue;";
  const ledger = "S1 critical broadcast.js:5 early return fixed in broadcast.js";
  const openIds = "S1";
  const incomplete: Record<string, string>[] = [
    { fixDiff, ledger },
    { fixDiff, openIds },
    { ledger, openIds },
  ];

  for (const missing of incomplete) expect((await launch(missing)).code).toBe(1);

  const repeated = await launch(
    { fixDiff, ledger, openIds },
    '+test("muted members are skipped", () => {',
  );

  expect(repeated.code).toBe(1);

  const later = await launch({ fixDiff, ledger, openIds });
  const confirmation = JSON.parse(later.stdout);
  expect(confirmation).toMatchObject({
    status: "completed",
    model,
    text: expect.stringContaining("S1 confirmed"),
  });

  expect(confirmation.runId).not.toBe(reader.runId);
});

for (const provider of ["claude", "codex", "opencode"] as const) {
  test(provider + " executes the selected command once with scoped input", async () => {
    install(provider);
    const input = request(provider);
    const choice = await invoke(input.facts, "resolve", "review", "--facts");
    expect(choice.code).toBe(0);
    expect(existsSync(join(root, "runs"))).toBe(false);

    const result = await invoke(input, "launch", "review");
    expect(result.code).toBe(0);
    const review = JSON.parse(result.stdout);
    expect(review).toMatchObject({
      status: "completed",
      launched: true,
      model: models[provider],
      text: "finding",
    });

    const [call] = runs();
    expect([provider, ...call.args]).toEqual(
      JSON.parse(choice.stdout).launch.argv.map((arg: string) =>
        arg === "<run-id>" ? review.runId : arg,
      ),
    );

    expect(call.AGENT_HOOKS).toBe("0");

    for (const part of [
      review.runId,
      "Check nulls",
      "removed guard",
      "untracked contents",
      "Read only.",
    ])
      expect(call.input).toContain(part);

    expect(call.input).not.toContain("unrelated history");
    expect(call.args.join(" ")).not.toMatch(
      /resume|fork|continue|bypass|fallback|untracked contents/,
    );

    if (provider === "claude") {
      expect(call.cwd).not.toBe(cwd);
      expect(call.args.slice(0, 10)).toEqual([
        "-p",
        "--model",
        models.claude,
        "--effort",
        "high",
        "--tools",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
      ]);

      expect(call.args).toContain("--no-session-persistence");
    } else {
      expect(call.cwd).not.toBe(cwd);

      if (provider === "codex")
        expect(call.args).toEqual([
          "exec",
          "--json",
          "--skip-git-repo-check",
          "--ignore-user-config",
          "--disable",
          "plugins",
          "--disable",
          "apps",
          "--disable",
          "multi_agent",
          "--disable",
          "shell_tool",
          "-c",
          'web_search="disabled"',
          "-m",
          models.codex,
          "-c",
          "model_reasoning_effort=high",
          "-c",
          "service_tier=priority",
          "-s",
          "read-only",
          "-",
        ]);
      else {
        expect(call.args).toEqual([
          "run",
          "--standalone",
          "--archived",
          "--auto",
          "--format",
          "json",
          "-m",
          models.opencode + "#high",
        ]);

        expect(JSON.parse(call.OPENCODE_CONFIG_CONTENT).permissions).toEqual([
          { action: "*", resource: "*", effect: "deny" },
        ]);
      }
    }

    const next = await invoke(input, "launch", "review");
    expect(next.code).toBe(0);
    expect(JSON.parse(next.stdout).runId).not.toBe(review.runId);
    expect(runs()).toHaveLength(2);
  });

  test(provider + " refuses failed, interrupted, partial and unrelated results", async () => {
    install(provider);

    for (const failure of [
      "exit",
      "interrupt",
      "empty",
      "blank",
      "error",
      "partial",
      "model",
      "stale",
    ]) {
      env.FAILURE = failure;
      const result = await invoke(request(provider), "launch", "review");
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: "unavailable",
        launched: true,
        launch: null,
      });

      expect(result.stdout).not.toContain("finding");
    }

    expect(runs()).toHaveLength(8);
  });
}

test("missing, unsupported, denied and incomplete requests never start a reader", async () => {
  const input = request("claude");
  const missing = await invoke(input, "launch", "panel");
  expect(missing.code).toBe(1);
  expect(JSON.parse(missing.stdout)).toMatchObject({ status: "unavailable", launched: false });

  install("codex");
  env.FAILURE = "managed";
  expect((await invoke(request("codex"), "launch", "review")).code).toBe(1);

  install("opencode");
  env.FAILURE = "old";
  expect((await invoke(request("opencode"), "launch", "review")).code).toBe(1);

  install("claude");
  env.FAILURE = "flags";
  expect((await invoke(input, "launch", "review")).code).toBe(1);

  delete env.FAILURE;
  expect((await invoke({ ...input, evidence: { diff: "only" } }, "launch", "review")).code).toBe(1);
  expect((await invoke(input, "launch", "implement")).code).toBe(2);

  const alternate = request("claude");
  alternate.facts.candidates[0]!.instance = "other-account";
  expect((await invoke(alternate, "launch", "review")).code).toBe(1);

  writeFileSync(env.RENGA_CONF!, "ARMS_ROSTER=codex\n");
  expect((await invoke(input, "launch", "review")).code).toBe(1);
  expect(existsSync(join(root, "runs"))).toBe(false);
});

test("a fresh native child without a CLI is prepared, never counted as complete", async () => {
  const input = request("codex");
  input.facts.host = "codex";
  input.facts.lead = { provider: "codex", instance: "codex", model: models.codex };
  input.facts.candidates[0]!.transport = "native";

  const result = await invoke(input, "launch", "review");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "prepared",
    launched: false,
    launch: {
      transport: "native",
      fresh: true,
      model: models.codex,
      prompt: expect.stringContaining("untracked contents"),
    },
  });

  input.facts.candidates[0]!.fresh = false;
  expect((await invoke(input, "launch", "review")).code).toBe(1);
});

test("a preexisting OpenCode export cannot answer a later run", async () => {
  install("opencode");
  const input = request("opencode");
  const first = await invoke(input, "launch", "review");
  expect(first.code).toBe(0);

  env.FAILURE = "existing";
  const second = await invoke(input, "launch", "review");
  expect(second.code).toBe(1);
  expect(JSON.parse(second.stdout).status).toBe("unavailable");
  expect(second.stdout).not.toContain("finding");
});

test("an empty scoped file is evidence and a substituted OpenCode variant fails", async () => {
  install("opencode");
  const input = request("opencode");
  input.evidence["new.js"] = "";
  env.FAILURE = "variant";

  const result = await invoke(input, "launch", "review");
  expect(result.code).toBe(1);
  expect(runs()[0].input).toContain('{"name":"new.js","text":""}');
  expect(JSON.parse(result.stdout).reason).toContain("OpenCode");
});

test("an interrupted owner stops its CLI before accepting a reply", async () => {
  install("claude");
  env.FAILURE = "parent";

  const result = await invoke(request("claude"), "launch", "review");
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).reason).toContain("interrupted");
  expect(existsSync(join(root, "survived"))).toBe(false);
});

test("failed launches preserve the diagnostic without echoing private stderr", async () => {
  install("claude");
  env.FAILURE = "auth";

  const result = await invoke(request("claude"), "launch", "review");
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).reason).toBe("claude exited 1: Authentication failed");
  expect(result.stdout + result.stderr).not.toMatch(/private-account|untracked contents/);
});
