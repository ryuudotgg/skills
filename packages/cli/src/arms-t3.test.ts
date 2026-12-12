import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Facts } from "./arm-facts.ts";
import {
  t3Session,
  type T3Assignment,
  type T3Launch,
  type T3Provider,
  type T3Tool,
} from "./arms-t3.ts";
import { removeTemporary, startCommand, suiteEnvironment } from "./test/process.ts";

const astra = "gpt-6.3-astra";
const sol = "gpt-6.2-sol";
const opus = "claude-opus-5-5";
const gemini = "gemini-3.1-pro";
const assignment: T3Assignment = {
  writers: [],
  critical: false,
  difficulty: "normal",
  selected: [],
  unavailable: [],
};
const claude: T3Provider = {
  providerInstanceId: "office",
  driverKind: "claudeAgent",
  canRunChildTask: true,
  canRunCrossProviderChildTask: true,
  constraints: [],
  models: [
    {
      id: opus,
      options: [
        { id: "effort", values: ["high"] },
        { id: "fastMode", values: [false, true] },
      ],
    },
  ],
};
const codex: T3Provider = {
  ...claude,
  providerInstanceId: "work",
  driverKind: "codex",
  models: [
    { id: astra },
    {
      id: sol,
      options: [
        { id: "reasoningEffort", values: ["medium", "high"] },
        { id: "serviceTier", values: ["default", "priority"] },
      ],
    },
  ],
};
const gravity: T3Provider = {
  ...claude,
  providerInstanceId: "research",
  driverKind: "antigravity",
  models: [{ id: gemini, options: [{ id: "thinkingLevel", values: ["high"] }] }],
};

const thread = {
  modelSelection: { instanceId: "work", model: astra },
  runtimeMode: "auto",
  interactionMode: "default",
};
const reader: T3Tool = {
  transport: "delegate_task",
  instance: "office",
  model: opus,
  fresh: true,
  checkout: true,
  access: "read",
  enforcement: "prompt",
  runtimeModes: ["auto"],
  interactionModes: ["default"],
};
const gpt = { ...reader, instance: "work", model: sol };
const google = { ...reader, instance: "research", model: gemini };

let cwd: string;
let conf: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "renga-t3-"));
  conf = join(cwd, "renga.conf");
});

afterEach(() => removeTemporary(cwd));

async function review(facts: Facts) {
  const { child, result } = startCommand(
    [process.execPath, join(import.meta.dir, "cli.ts"), "arms", "resolve", "review", "--facts"],
    { cwd, env: { ...suiteEnvironment(), HOME: cwd, RENGA_CONF: conf }, input: true },
  );

  child.stdin!.end(JSON.stringify(facts));

  const response = await result;
  expect(response.code).toBe(0);
  expect(response.stderr).toBe("");
  const decision: { launch: T3Launch | null; reason: string; independence: string } = JSON.parse(
    response.stdout,
  );

  const calls: unknown[] = [];
  const launch = decision.launch;
  if (launch) {
    const args = Object.entries(launch.args).map(([key, value]) => [
      key,
      value === "<task-id>" ? "audit" : value === "<brief>" ? "Read diff" : value,
    ]);

    calls.push({ tool: launch.tool, args: Object.fromEntries(args) });
  }

  return { decision, calls };
}

function delegate(
  providerInstanceId: string,
  model: string,
  options: Record<string, string | boolean>,
) {
  return {
    tool: "delegate_task",
    args: {
      title: "audit",
      clientRequestId: "audit",
      task: "Read diff",
      runtimeMode: "auto",
      interactionMode: "default",
      target: { providerInstanceId, model, options },
    },
  };
}

test("a switch on one instance follows the active run against one catalog", async () => {
  const session = t3Session({
    providers: [claude, { ...codex, models: [...codex.models, ...claude.models] }],
  });

  const tools = [reader, gpt];
  const before = await review(session(thread, tools, assignment));
  expect(before.calls).toEqual([delegate("office", opus, { effort: "high", fastMode: false })]);

  const after = await review(
    session(thread, tools, assignment, { instanceId: "work", model: opus }),
  );

  expect(after.calls).toEqual([
    delegate("work", sol, { reasoningEffort: "high", serviceTier: "default" }),
  ]);

  expect(after.decision.independence).toBe("other-family");
});

test("multiple instances and a partial catalog give the same call in either order", async () => {
  const providers = [
    codex,
    claude,
    { ...claude, providerInstanceId: "backup" },
    { ...claude, providerInstanceId: "absent", models: [] },
  ];

  const tools = [reader, gpt, { ...reader, instance: "backup" }, { ...reader, instance: "absent" }];
  const first = await review(t3Session({ providers })(thread, tools, assignment));
  expect(first.calls).toEqual([delegate("backup", opus, { effort: "high", fastMode: false })]);
  expect(first.decision).toMatchObject({
    excluded: [{ route: { instance: "absent", model: null }, reason: "unverified model" }],
  });

  expect(
    await review(
      t3Session({ providers: providers.toReversed() })(thread, tools.toReversed(), assignment),
    ),
  ).toEqual(first);
});

test("only a fresh native tool with matching settings takes the delegate's place", async () => {
  const session = t3Session({ providers: [codex] });
  const native: T3Tool = {
    ...gpt,
    transport: "native",
    child: true,
    options: { reasoningEffort: ["high"], serviceTier: ["default"] },
  };

  expect((await review(session(thread, [gpt, native], assignment))).calls).toEqual([
    {
      tool: "spawn_agent",
      args: {
        task_name: "audit",
        message: "Read diff",
        model: sol,
        reasoning_effort: "high",
        fork_turns: "none",
      },
    },
  ]);

  writeFileSync(conf, "CODEX_FAST_MODE=yes\n");
  expect((await review(session(thread, [native, gpt], assignment))).calls).toEqual([
    delegate("work", sol, { reasoningEffort: "high", serviceTier: "priority" }),
  ]);
});

test("native support and inherited speed are independent of delegate controls", async () => {
  const session = t3Session({
    providers: [
      {
        ...codex,
        canRunChildTask: false,
        runtimeModes: [],
        models: [
          { id: astra },
          { id: sol, options: [{ id: "reasoningEffort", values: ["high"] }] },
        ],
      },
    ],
  });

  const native: T3Tool = {
    ...gpt,
    transport: "native",
    child: true,
    options: { reasoningEffort: ["high"], serviceTier: ["priority"] },
  };

  expect((await review(session(thread, [native], assignment))).calls).toEqual([]);

  writeFileSync(conf, "CODEX_FAST_MODE=yes\n");
  expect((await review(session(thread, [native], assignment))).decision.launch?.tool).toBe(
    "spawn_agent",
  );
});

test("OpenCode delegates cannot apply the required permission set", async () => {
  writeFileSync(conf, "ARMS_ROSTER=opencode:gpt\n");
  const session = t3Session({
    providers: [codex, { ...codex, driverKind: "opencode", providerInstanceId: "gateway" }],
  });

  const result = await review(
    session(thread, [{ ...gpt, instance: "gateway", enforcement: "permissions" }], assignment),
  );

  expect(result.calls).toEqual([]);
  expect(result.decision.reason).toContain("permissions");
});

test("a native Claude Agent inherits the verified lead model", async () => {
  const session = t3Session({ providers: [claude] });
  const native: T3Tool = {
    ...reader,
    transport: "native",
    child: true,
    options: { effort: ["high"], fastMode: [false] },
  };

  expect(
    (await review(session(thread, [native], assignment, { instanceId: "office", model: opus })))
      .calls,
  ).toEqual([
    {
      tool: "Agent",
      args: {
        description: "audit",
        prompt: "Read diff",
        subagent_type: "playbook-agent",
        run_in_background: false,
      },
    },
  ]);
});

test("Gemini can lead without a grant and review with a grant", async () => {
  const session = t3Session({ providers: [gravity, codex, claude] });
  const lead = await review(
    session(thread, [reader, gpt], assignment, { instanceId: "research", model: gemini }),
  );

  expect(lead.calls).toEqual([delegate("office", opus, { effort: "high", fastMode: false })]);
  expect(lead.decision.independence).toBe("other-family");

  const facts = session(thread, [google, gpt], assignment);
  expect((await review(facts)).calls).toEqual([
    delegate("work", sol, { reasoningEffort: "high", serviceTier: "default" }),
  ]);

  writeFileSync(conf, "ARMS_ROSTER=codex antigravity:gemini\n");
  expect((await review(facts)).calls).toEqual([
    delegate("research", gemini, { thinkingLevel: "high" }),
  ]);
});

test("a full-access parent can use a listed Antigravity mode without widening an auto parent", async () => {
  writeFileSync(conf, "ARMS_ROSTER=antigravity:gemini\n");
  const session = t3Session({
    providers: [
      codex,
      { ...gravity, runtimeModes: ["approval-required", "auto-accept-edits", "full-access"] },
    ],
  });

  const tools = [{ ...google, runtimeModes: ["auto", "full-access"] }];
  expect((await review(session(thread, tools, assignment))).calls).toEqual([]);

  const parent = { ...thread, runtimeMode: "full-access" };
  const unknown = t3Session({ providers: [codex, gravity] });
  expect(
    (await review(unknown(parent, [{ ...google, runtimeModes: ["full-access"] }], assignment)))
      .calls,
  ).toEqual([]);

  const full = await review(session(parent, tools, assignment));
  expect(full.calls).toMatchObject([
    { tool: "delegate_task", args: { runtimeMode: "full-access", target: { model: gemini } } },
  ]);
});

test("an ineligible Gemini route never reaches dispatch", async () => {
  writeFileSync(conf, "ARMS_ROSTER=antigravity:gemini\n");
  const cases: [Partial<T3Provider>, Partial<typeof reader>, Partial<typeof thread>, string][] = [
    [{ enabled: false }, {}, {}, "disabled"],
    [{ constraints: ["Provider instance is disabled."] }, {}, {}, "disabled"],
    [{ canRunChildTask: false }, {}, {}, "child"],
    [{ canRunCrossProviderChildTask: false }, {}, {}, "across providers"],
    [
      { models: [{ id: gemini, options: [{ id: "thinkingLevel", values: ["low"] }] }] },
      {},
      {},
      "effort",
    ],
    [{ runtimeModes: ["full-access"] }, {}, {}, "runtime"],
    [{}, { interactionModes: [] }, {}, "interaction"],
    [{}, {}, { runtimeMode: "approval-required" }, "unattended"],
    [{}, {}, { interactionMode: "plan" }, "unattended"],
    [{}, { access: "none" }, {}, "access"],
    [{}, { fresh: false }, {}, "fresh"],
    [{}, { checkout: false }, {}, "checkout"],
    [{ models: [] }, {}, {}, "unverified model"],
  ];

  for (const [provider, tool, parent, reason] of cases) {
    const session = t3Session({ providers: [codex, { ...gravity, ...provider }] });
    const result = await review(
      session({ ...thread, ...parent }, [{ ...google, ...tool }], assignment),
    );

    expect(result.calls).toEqual([]);
    expect(result.decision.launch).toBeNull();
    expect(result.decision.reason).toContain(reason);
  }
});
