import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fixtureGit } from "../test/fixtures.ts";
import { linkOpenCode, silentPlugin } from "../test/opencode-fake.ts";
import { suiteEnvironment } from "../test/process.ts";
import { guardLimit, guardStep, runOpenCode, type OpenCodeLead } from "./opencode.ts";

setDefaultTimeout(60_000);

const root = resolve(import.meta.dir, "../../../..");
const dashed = "Done \u2014 the counter works.";
const clean = "Done. The counter works.";

let temporary: string;
let session: string;

beforeEach(() => {
  temporary = mkdtempSync(join(tmpdir(), "renga-opencode-run-"));
  session = `ses_test_${randomUUID()}`;
});

afterEach(() => {
  rmSync(temporary, { recursive: true, force: true });

  for (const state of ["reply-guard", "heartbeat"])
    rmSync(`/tmp/${state}-${session}.json`, { force: true });
});

function fakeClock(advancing: boolean) {
  const clock = {
    time: 0,
    sleeps: 0,
    now: () => clock.time,
    async sleep(ms: number) {
      clock.sleeps++;
      if (advancing) clock.time += ms;
      await Bun.sleep(5);
    },
  };

  return clock;
}

async function lead(fake: NodeJS.ProcessEnv, plugin?: string): Promise<OpenCodeLead> {
  const repo = join(temporary, "repo");
  mkdirSync(repo);
  await fixtureGit(repo, ["init", "-q", "-b", "main"]);

  const out = join(temporary, "out");
  mkdirSync(out);

  const bin = join(temporary, "bin/opencode");
  mkdirSync(join(temporary, "bin"));
  linkOpenCode(bin);

  const conf = join(temporary, "renga.conf");
  writeFileSync(conf, "DELIVERY=prs\n");

  const env: NodeJS.ProcessEnv = {
    ...suiteEnvironment(),
    HOME: temporary,
    RENGA_CONF: conf,
    AGENT_HOOKS: "1",
    EVAL_OPENCODE_SIGNIN: "none",
    EVAL_OPENCODE_SESSION: session,
    ...fake,
  };

  delete env.AGENT_HOOKS_SKIP;
  delete env.AGENTS_DIR;

  let path = join(root, "skills/playbook/opencode/plugin.ts");
  if (plugin !== undefined) {
    path = join(temporary, "plugin.ts");
    writeFileSync(path, plugin);
  }

  return {
    bin,
    repo,
    out,
    cli: [join(root, "skills/playbook/bin/renga")],
    plugin: path,
    skills: join(root, "skills"),
    agents: join(temporary, "agents"),
    names: [],
    instructions: "",
    prompt: "test",
    env,
    operator: env,
    interrupts: [],
  };
}

type Message = { type: string; text?: string; content?: { type: string; text?: string }[] };

function saved(): Message[] {
  const [line] = readFileSync(join(temporary, "out/transcript.jsonl"), "utf8").split("\n");
  return JSON.parse(line!).messages;
}

function replies(messages: Message[]): string[] {
  return messages
    .filter((message) => message.type === "assistant")
    .map((message) => message.content!.at(-1)!.text!);
}

function prompts(messages: Message[]): string[] {
  return messages.filter((message) => message.type === "user").map((message) => message.text!);
}

test("a session that goes idle while the guard still checks a blocked reply gets the reason and saves the rewrite", async () => {
  const clock = fakeClock(false);
  const code = await runOpenCode(
    await lead({
      EVAL_OPENCODE_GUARD: "slow",
      EVAL_OPENCODE_REPLIES: JSON.stringify([dashed, clean]),
    }),
    clock,
  );

  const messages = saved();

  expect(code).toBe(0);
  expect(clock.sleeps).toBeGreaterThan(0);

  expect(prompts(messages)).toHaveLength(2);
  expect(prompts(messages)[1]).toContain("a dash used as punctuation");
  expect(replies(messages)).toEqual([dashed, clean]);
  expect(messages.at(-1)!.type).toBe("idle");
});

test("a session blocked every time ends after two rewrites", async () => {
  const code = await runOpenCode(
    await lead({ EVAL_OPENCODE_GUARD: "slow", EVAL_OPENCODE_REPLIES: JSON.stringify([dashed]) }),
    fakeClock(false),
  );

  const messages = saved();

  expect(code).toBe(0);
  expect(replies(messages)).toEqual([dashed, dashed, dashed]);
  expect(prompts(messages).slice(1)).toEqual([
    expect.stringContaining("a dash used as punctuation"),
    expect.stringContaining("a dash used as punctuation"),
  ]);
});

test("a rewrite turn that fails fails the trial and still saves the transcript", async () => {
  const code = await runOpenCode(
    await lead({
      EVAL_OPENCODE_GUARD: "slow",
      EVAL_OPENCODE_REPLIES: JSON.stringify([dashed, null]),
    }),
    fakeClock(false),
  );

  expect(code).toBe("the lead's rewrite turn ended failed");
  expect(prompts(saved())).toHaveLength(2);
});

test("a session whose guard never settles fails at the limit with the line", async () => {
  const clock = fakeClock(true);
  const code = await runOpenCode(await lead({}, silentPlugin), clock);

  expect(code).toBe(
    "the reply guard had not settled 120 seconds after the lead's session went idle",
  );

  expect(clock.time).toBe(guardLimit);
  expect(clock.sleeps).toBe(guardLimit / guardStep);
  expect(replies(saved())).toEqual(["done"]);
});

test("a session whose last reply the guard passes ends at the first check after it goes idle", async () => {
  const clock = fakeClock(false);
  const code = await runOpenCode(
    await lead({ EVAL_OPENCODE_REPLIES: JSON.stringify([clean]) }),
    clock,
  );

  expect(code).toBe(0);
  expect(clock.sleeps).toBe(0);
  expect(replies(saved())).toEqual([clean]);
});
