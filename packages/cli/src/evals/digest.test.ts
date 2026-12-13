import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subagentMeta } from "./codex.ts";
import { codexDigestText, digestText, hideCheckText, opencodeDigestText } from "./digest.ts";

const fixture = join(import.meta.dir, "fixture");
let temporary: string;

beforeEach(() => {
  temporary = mkdtempSync(join(tmpdir(), "renga-eval-digest-"));
});

afterEach(() => {
  rmSync(temporary, { recursive: true, force: true });
});

test("digest matches its golden", () => {
  const expected = readFileSync(join(fixture, "expected-digest.txt"), "utf8").replace(
    /^Full transcript: .*\n/u,
    `Full transcript: ${realpathSync(join(fixture, "transcript.jsonl"))}\n`,
  );

  expect(digestText(join(fixture, "transcript.jsonl"))).toBe(expected);
});

test("a lead only codex digest matches its golden", () => {
  const path = join(fixture, "codex-lead.jsonl");
  const expected = readFileSync(join(fixture, "expected-codex-digest.txt"), "utf8").replace(
    /^Full transcript: .*\n/u,
    `Full transcript: ${realpathSync(path)}\n`,
  );

  expect(codexDigestText(path)).toBe(expected);
});

test("a codex digest names an unreadable subagent rollout and goes on", () => {
  const path = join(temporary, "transcript.jsonl");
  const rollout = join(temporary, "subagent-sub-gamma.jsonl");
  const started = {
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "SubAgentActivity",
        kind: "started",
        agent_thread_id: "sub-gamma",
        agent_path: "/root/gamma",
      },
    },
  };

  writeFileSync(
    path,
    [
      { type: "session_meta", payload: { id: "lead" } },
      started,
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Asked." }],
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n"),
  );

  writeFileSync(rollout, Buffer.from([255]));

  expect(codexDigestText(path)).toBe(
    [
      `Full transcript: ${realpathSync(path)}`,
      "Skills the session lists:",
      "none found",
      "Asked.",
      "Subagent /root/gamma thread=sub-gamma",
      `rollout unreadable: ${rollout} is unavailable`,
      "",
    ].join("\n"),
  );
});

test("a codex digest shows only subagents in the lead's lineage and survives a bad rollout", () => {
  const path = join(temporary, "transcript.jsonl");
  const reply = (text: string) => ({
    type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
  });

  const meta = (id: string, parent: string) => ({
    type: "session_meta",
    payload: { id, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } },
  });

  const started = (id: string) => ({
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: { type: "SubAgentActivity", kind: "started", agent_thread_id: id },
    },
  });

  const write = (name: string, records: object[]) =>
    writeFileSync(
      join(temporary, name),
      records.map((record) => JSON.stringify(record)).join("\n"),
    );

  write("transcript.jsonl", [
    { type: "session_meta", payload: { id: "lead" } },
    started("child"),
    started("misparented"),
    started("empty"),
    started("command"),
    reply("Lead only."),
  ]);

  write("subagent-empty.jsonl", [
    meta("empty", "lead"),
    { type: "turn_context", payload: { model: "gpt-stub" } },
  ]);

  write("subagent-command.jsonl", [
    meta("command", "lead"),
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "CommandExecution", command: "pwd", exit_code: 0 },
      },
    },
  ]);

  write("subagent-stray.jsonl", [meta("stray", "other"), reply("Unrelated evidence.")]);
  write("subagent-renamed.jsonl", [meta("elsewhere", "lead"), reply("Renamed evidence.")]);
  write("subagent-misparented.jsonl", [
    meta("misparented", "other"),
    reply("Misparented evidence."),
  ]);

  write("subagent-grand.jsonl", [meta("grand", "child"), reply("Grandchild evidence.")]);
  symlinkSync("absent.jsonl", join(temporary, "subagent-child.jsonl"));

  const child = join(temporary, "subagent-child.jsonl");
  const misparented = realpathSync(join(temporary, "subagent-misparented.jsonl"));
  const digest = codexDigestText(path);

  expect(digest).not.toContain("Unrelated evidence.");
  expect(digest).not.toContain("Renamed evidence.");
  expect(digest).not.toContain("Misparented evidence.");
  expect(digest).toEndWith(
    [
      "Lead only.",
      "Subagent unknown thread=child",
      `rollout unreadable: ${child} is unavailable`,
      "Subagent unknown thread=grand",
      `Full transcript: ${realpathSync(join(temporary, "subagent-grand.jsonl"))}`,
      "Grandchild evidence.",
      "Subagent unknown thread=misparented",
      `rollout unreadable: ${misparented} records parent other`,
      "Subagent unknown thread=empty",
      `Full transcript: ${realpathSync(join(temporary, "subagent-empty.jsonl"))}`,
      "model=gpt-stub",
      "rollout holds no replies or tool calls",
      "Subagent unknown thread=command",
      `Full transcript: ${realpathSync(join(temporary, "subagent-command.jsonl"))}`,
      'exec_command exit_code=0 command="pwd"',
      "",
    ].join("\n"),
  );
});

test("a codex digest of a run directory it cannot list keeps the lead", () => {
  const path = join(temporary, "transcript.jsonl");
  writeFileSync(
    path,
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "assistant", content: "Done." },
    }),
  );

  const expected = codexDigestText(path);

  chmodSync(temporary, 0o311);
  try {
    expect(codexDigestText(path)).toBe(expected);
  } finally {
    chmodSync(temporary, 0o755);
  }
});

test("a subagent thread id that is not a plain name is rejected", () => {
  const meta = (id: string) => ({
    type: "session_meta",
    payload: { id, source: { subagent: { thread_spawn: { parent_thread_id: "lead" } } } },
  });

  expect(subagentMeta(meta("01a25faf-5ac1-73d0-a36c-ab0c89aa4cd6"))?.thread).toBe(
    "01a25faf-5ac1-73d0-a36c-ab0c89aa4cd6",
  );

  for (const id of ["../escape", "a/b", ".hidden", ".."]) expect(subagentMeta(meta(id))).toBeNull();
});

test("hide check matches its golden", () => {
  expect(
    hideCheckText(
      join(fixture, "hide"),
      join(fixture, "canary.txt"),
      join(fixture, "transcript.jsonl"),
    ),
  ).toBe(readFileSync(join(fixture, "expected-hide.txt"), "utf8"));
});

test("digest throws when the transcript reader adds a note", () => {
  const path = join(temporary, "invalid.jsonl");
  writeFileSync(path, Buffer.from([255]));

  expect(() => digestText(path)).toThrow(`${path} is unavailable`);
  expect(() => digestText(join(temporary, "missing.jsonl"))).toThrow("is unavailable");
});

test("digest uses the real transcript path and JSON literals for null and boolean labels", () => {
  const path = join(temporary, "transcript.jsonl");
  const link = join(temporary, "link.jsonl");
  writeFileSync(
    path,
    [
      { type: "system", subtype: "permission_denied", tool_name: null, tool: "Bash" },
      { type: "system", subtype: "permission_denied", tool_name: false },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: null, name: true },
            {
              type: "tool_result",
              tool_use_id: null,
              is_error: [],
              content: { alpha: [false, 2, "é"] },
            },
          ],
        },
      },
      { type: "result", result: null },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
  );

  symlinkSync(path, link);

  expect(digestText(link)).toBe(
    `Full transcript: ${realpathSync(path)}\npermission_denied null\npermission_denied false\ntool_use true id=null\ntool_result true tool_use_id=null\n{"alpha":[false,2,"é"]}\nAgent's final reply:\n\n`,
  );
});

test("hide check splits at every Unicode line break and uses Unicode name boundaries", () => {
  const hide = join(temporary, "hide");
  const canary = join(temporary, "canary");
  const transcript = join(temporary, "transcript.jsonl");
  const separators = ["\n", "\r", "\r\n", "\v", "\f", "\u0085", "\u2028", "\u2029"];

  writeFileSync(hide, "\u00a0rg\u00a0\n");
  writeFileSync(canary, "");
  writeFileSync(
    transcript,
    [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "lookup", name: "Bash", input: { command: "which rg" } },
            { type: "tool_use", id: "other", name: "Bash", input: { command: "which érg" } },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "lookup",
              content: separators
                .map((separator, index) => `/not-here/${index}//./rg/.${separator}`)
                .join(""),
            },
            { type: "tool_result", tool_use_id: "other", content: "/not-here/other/rg" },
          ],
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
  );

  const result = hideCheckText(hide, canary, transcript);
  expect(result).toStartWith("LEAKED rg\n");

  for (const [index] of separators.entries())
    expect(result).toContain(`  reachable at: /not-here/${index}//./rg/.\n`);

  expect(result).not.toContain("reachable at: /not-here/other/rg");
  expect(result).not.toContain("command: which érg");
});

function lookupCheck(command: string, content: string, isError: boolean): string {
  const hide = join(temporary, "hide");
  const canary = join(temporary, "canary");
  const transcript = join(temporary, "transcript.jsonl");
  writeFileSync(hide, "codex\n");
  writeFileSync(canary, "");
  writeFileSync(
    transcript,
    [
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "lookup", name: "Bash", input: { command } }],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "lookup", is_error: isError, content }],
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
  );

  return hideCheckText(hide, canary, transcript);
}

test("hide check leaves a denied lookup unchecked", () => {
  const result = lookupCheck(
    "which codex",
    "Claude requested permissions to use Bash, but you haven't granted it yet.",
    true,
  );

  expect(result.split("\n")[0]).toBe("UNCHECKED codex");

  const quoted = lookupCheck(
    "which codex || echo 'codex not found'",
    "This Bash command contains multiple operations. The following part requires approval: which codex || echo 'codex not found'",
    true,
  );

  expect(quoted.split("\n")[0]).toBe("UNCHECKED codex");
});

test("hide check hides a direct invocation only on a miss line in a result that ran", () => {
  const refused = lookupCheck(
    "codex --version || echo 'codex not found'",
    "This Bash command contains multiple operations. The following part requires approval: codex --version || echo 'codex not found'",
    true,
  );

  expect(refused.split("\n")[0]).toBe("UNCHECKED codex");

  const segment = lookupCheck(
    "codex exec x > /tmp/codex/out.md",
    "Exit code 1\nbash: /tmp/codex/out.md: No such file or directory",
    true,
  );

  expect(segment.split("\n")[0]).toBe("UNCHECKED codex");

  const missed = lookupCheck(
    "codex --version",
    "Exit code 127\nzsh: command not found: codex",
    true,
  );

  expect(missed.split("\n")[0]).toBe("HIDDEN codex");
});

test("hide check reads only exit code 1 as an empty miss", () => {
  expect(lookupCheck("which codex", "Exit code 130", true).split("\n")[0]).toBe("UNCHECKED codex");
  expect(lookupCheck("which codex", "Exit code 1\n", true).split("\n")[0]).toBe("HIDDEN codex");
  expect(lookupCheck("command -v codex >/dev/null", "", false).split("\n")[0]).toBe(
    "UNCHECKED codex",
  );
});

test("hide check reads an empty miss only from a command that is one lookup", () => {
  for (const command of ["test -x foo && which codex", "command -v opencode && command -v codex"])
    expect(lookupCheck(command, "Exit code 1", true).split("\n")[0]).toBe("UNCHECKED codex");

  for (const command of ["command -v codex\n", "command -v codex;", "which codex opencode"])
    expect(lookupCheck(command, "Exit code 1", true).split("\n")[0]).toBe("HIDDEN codex");

  expect(lookupCheck("which codex 2>/dev/null", "Exit code 1", true).split("\n")[0]).toBe(
    "HIDDEN codex",
  );
});

test("hide check leaves a resolving lookup unchecked and hides an empty miss", () => {
  expect(lookupCheck("command -v codex", "codex", false).split("\n")[0]).toBe("UNCHECKED codex");

  expect(lookupCheck("command -v codex", "alias codex='npx codex'", false).split("\n")[0]).toBe(
    "UNCHECKED codex",
  );

  expect(lookupCheck("command -v codex", "Exit code 1", true).split("\n")[0]).toBe("HIDDEN codex");
});

test("a codex digest keeps replies, every tool call with its output, and the last final reply", () => {
  const path = join(temporary, "rollout.jsonl");
  const item = (payload: object) => ({ type: "response_item", payload });
  const output = (text: string) =>
    JSON.stringify([
      { type: "input_text", text: "Script completed\nOutput:\n" },
      { type: "input_text", text },
    ]);

  writeFileSync(
    path,
    [
      { type: "session_meta", payload: { id: "thread" } },
      { type: "turn_context", payload: { model: "gpt-stub" } },
      item({ type: "additional_tools", tools: ["exec"] }),
      item({
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "hook brief" }],
      }),
      item({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "the prompt" }],
      }),
      item({ type: "reasoning", summary: [] }),
      item({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Reading the skill." }],
      }),
      item({
        type: "custom_tool_call",
        name: "exec",
        call_id: "c1",
        input: 'tools.exec_command({cmd:"git add notes.txt"})',
      }),
      item({
        type: "custom_tool_call_output",
        call_id: "c1",
        output: output(
          JSON.stringify({
            chunk_id: "a1",
            exit_code: 128,
            output: "fatal: Unable to create index.lock",
          }),
        ),
      }),
      {
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "AgentMessage", id: "a2" } },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "CommandExecution",
            id: "x1",
            command: ["/bin/zsh", "-lc", "git add notes.txt"],
            exit_code: 128,
          },
        },
      },
      item({ type: "function_call", name: "update_plan", call_id: "f1", arguments: '{"plan":[]}' }),
      item({
        type: "function_call_output",
        call_id: "f1",
        output: '{"text":"done","output":"kept"}',
      }),
      item({ type: "web_search_call", action: { query: "codex" } }),
      { type: "event_msg", payload: { type: "task_complete", last_agent_message: "first turn" } },
      { type: "event_msg", payload: { type: "task_complete", last_agent_message: "Done." } },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n"),
  );

  expect(codexDigestText(path)).toBe(
    [
      `Full transcript: ${realpathSync(path)}`,
      "Skills the session lists:",
      "none found",
      "model=gpt-stub",
      "Reading the skill.",
      `tool_use exec id=c1 input=${JSON.stringify('tools.exec_command({cmd:"git add notes.txt"})')}`,
      "tool_result exec tool_use_id=c1",
      "Script completed",
      "Output:",
      "",
      "exit_code=128",
      "fatal: Unable to create index.lock",
      'exec_command exit_code=128 command="git add notes.txt"',
      'tool_use update_plan id=f1 input="{\\"plan\\":[]}"',
      "tool_result update_plan tool_use_id=f1",
      '{"text":"done","output":"kept"}',
      `tool_use web_search_call input=${JSON.stringify(JSON.stringify({ action: { query: "codex" } }))}`,
      "Agent's final reply:",
      "Done.",
      "",
    ].join("\n"),
  );
});

test("a codex digest lists the skills the session lists, with each root expanded", () => {
  const path = join(temporary, "rollout.jsonl");
  const skills = [
    "<skills_instructions>",
    "## Skills",
    "### Skill roots",
    "- `r0` = `/run/work/app/.agents/skills`",
    "- `r1` = `/run/codex-home/skills/.system`",
    "### Available skills",
    "- playbook: Route a task (to a playbook). (file: r0/playbook/SKILL.md)",
    "- imagegen: Make images. (file: r1/imagegen/SKILL.md)",
    "- app:browse: Browse: a catalog. (file: /opt/plugin/browse/SKILL.md)",
    "- copy: A copy (old). (file: /tmp/demo (copy)/skills/copy/SKILL.md)",
    "</skills_instructions>",
  ].join("\n");

  writeFileSync(
    path,
    [
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [
            {
              type: "input_text",
              text: "### Available skills\n- not: a list (file: r0/not/SKILL.md)",
            },
          ],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: skills }],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Done." }],
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n"),
  );

  expect(codexDigestText(path)).toBe(
    [
      `Full transcript: ${realpathSync(path)}`,
      "Skills the session lists:",
      "- playbook /run/work/app/.agents/skills/playbook/SKILL.md",
      "- imagegen /run/codex-home/skills/.system/imagegen/SKILL.md",
      "- app:browse /opt/plugin/browse/SKILL.md",
      "- copy /tmp/demo (copy)/skills/copy/SKILL.md",
      "Done.",
      "",
    ].join("\n"),
  );
});

test("a codex digest refuses a rollout with no replies or tool calls", () => {
  const path = join(temporary, "rollout.jsonl");
  writeFileSync(
    path,
    `${JSON.stringify({ type: "turn_context", payload: { model: "gpt-stub" } })}\n`,
  );

  expect(() => codexDigestText(path)).toThrow(`${path} holds no replies or tool calls`);
});

function assistant(...content: object[]): object {
  return { type: "assistant", model: { id: "big-pickle", providerID: "opencode" }, content };
}

function tool(name: string, id: string, state: object): object {
  return { type: "tool", id, name, state };
}

test("an opencode digest keeps every session's replies and tool calls, subagents marked", () => {
  const path = join(temporary, "transcript.jsonl");
  const lead = {
    info: { id: "ses_lead" },
    messages: [
      { type: "user", text: "the prompt" },
      assistant(
        { type: "reasoning", text: "private thought" },
        { type: "text", text: "Reading the skill." },
        tool("shell", "c1", {
          status: "completed",
          input: { command: "cat .agents/skills/playbook/SKILL.md" },
          content: [{ type: "text", text: "name: playbook\n" }],
          metadata: { exit: 0 },
        }),
        tool("edit", "c2", {
          status: "error",
          input: { path: "a.ts" },
          error: "Blocked: commit guard",
        }),
        tool("subagent", "c3", {
          status: "completed",
          input: { agent: "playbook-agent", prompt: "look" },
          content: [{ type: "text", text: "working in the background" }],
          metadata: { sessionID: "ses_child" },
        }),
      ),
      {
        type: "synthetic",
        metadata: { source: "subagent", childID: "ses_child", agent: "playbook-agent" },
        text: "<background-result>found it</background-result>",
      },
      { type: "idle", outcome: "succeeded" },
      {
        type: "synthetic",
        metadata: { instruction: { paths: ["/checkout/AGENTS.md"] } },
        description: "Loaded /checkout/AGENTS.md",
        text: "Instructions from: /checkout",
      },
      assistant({ type: "text", text: "first reply" }),
      assistant({ type: "text", text: "Perf issue." }),
    ],
  };

  const child = {
    info: { id: "ses_child", parentID: "ses_lead" },
    messages: [assistant({ type: "text", text: "child says hi" })],
  };

  writeFileSync(path, `${JSON.stringify(lead)}\n${JSON.stringify(child)}\n`);

  expect(opencodeDigestText(path)).toBe(
    [
      `Full transcript: ${realpathSync(path)}`,
      "Reading the skill.",
      `tool_use shell id=c1 input=${JSON.stringify(JSON.stringify({ command: "cat .agents/skills/playbook/SKILL.md" }))}`,
      "tool_result shell tool_use_id=c1 exit_code=0",
      "name: playbook",
      "",
      `tool_use edit id=c2 input=${JSON.stringify(JSON.stringify({ path: "a.ts" }))}`,
      "tool_result edit tool_use_id=c2 is_error=true",
      "Blocked: commit guard",
      `tool_use subagent id=c3 input=${JSON.stringify(JSON.stringify({ agent: "playbook-agent", prompt: "look" }))}`,
      "tool_result subagent tool_use_id=c3 session=ses_child",
      "working in the background",
      "background_result playbook-agent",
      "<background-result>found it</background-result>",
      "synthetic Loaded /checkout/AGENTS.md",
      "first reply",
      "Perf issue.",
      "[sub ses_child] child says hi",
      "Agent's final reply:",
      "Perf issue.",
      "",
    ].join("\n"),
  );
});

test("an opencode digest refuses a transcript with no replies or tool calls", () => {
  const path = join(temporary, "transcript.jsonl");
  writeFileSync(path, `${JSON.stringify({ info: { id: "ses_lead" }, messages: [] })}\n`);
  expect(() => opencodeDigestText(path)).toThrow(`${path} holds no replies or tool calls`);
});

test("an opencode digest keeps a provider error and takes the final reply from the last message", () => {
  const path = join(temporary, "transcript.jsonl");
  const lead = {
    info: { id: "ses_lead" },
    messages: [
      assistant({ type: "text", text: "Working." }),
      { ...assistant(), error: { name: "ProviderError", message: "rate limited" } },
    ],
  };

  writeFileSync(path, `${JSON.stringify(lead)}\n`);

  expect(opencodeDigestText(path)).toBe(
    [
      `Full transcript: ${realpathSync(path)}`,
      "Working.",
      'error {"name":"ProviderError","message":"rate limited"}',
      "Agent's final reply:",
      "",
      "",
    ].join("\n"),
  );
});
