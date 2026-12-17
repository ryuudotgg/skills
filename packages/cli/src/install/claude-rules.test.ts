import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expandEntry, readRuleGroups, type RuleGroup } from "../deny-set.ts";
import { readDeliveryConfig } from "../delivery.ts";
import { shellQuote } from "../shell.ts";
import { removeTemporary } from "../test/process.ts";
import {
  applyClaudeRules,
  commitGuardWired,
  declinedLevel,
  driftCategory,
  fallbackSet,
  groupSummaries,
  managedRulesOnly,
  parseLevels,
  planClaudeRules,
  terminalFailures,
  type ClaudeRulesInput,
} from "./claude-rules.ts";
import { object, parseJson, type Json, type JsonObject } from "./json.ts";
import { type Change, type RulesInput } from "./rules.ts";
import { MetadataCopyError } from "./settings-file.ts";
import { claudeBlock } from "./hook-table.ts";

const root = resolve(import.meta.dir, "../../../../skills");
const groups = readRuleGroups(root);
const cli = join(root, "playbook/bin/renga");
const directories: string[] = [];
const allow: RuleGroup = {
  kind: "allow",
  id: "cli",
  label: "CLI",
  entries: ["Bash(skills *)"],
  cells: { "hands-off": "allow", prs: "allow" },
};

function fixture(content = "DELIVERY=prs\nAGENT_RULES=deny\n"): ClaudeRulesInput {
  const home = mkdtempSync(join(tmpdir(), "claude-rules-"));
  directories.push(home);

  const current = {
    claude: join(home, ".claude"),
    agents: join(home, ".agents/skills"),
    conf: join(home, ".agents/renga.conf"),
    codex: join(home, ".codex"),
    checkout: dirname(root),
  };

  mkdirSync(current.claude);
  mkdirSync(dirname(current.conf));
  writeFileSync(current.conf, content);

  return {
    root,
    home,
    current,
    config: readDeliveryConfig({ RENGA_CONF: current.conf }),
    mode: "prs",
    path: join(current.claude, "settings.json"),
    env: {},
    stdin: {},
    stdout: {},
    managedPaths: [],
  };
}

function guard(
  command = `${cli} hook pre-tool-use`,
  matcher: Json | undefined = "Bash",
): JsonObject {
  return {
    hooks: {
      PreToolUse: [
        { ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: "command", command }] },
      ],
    },
  };
}

function rules(input: ClaudeRulesInput, overrides: Partial<RulesInput> = {}): RulesInput {
  return {
    groups,
    mode: input.mode,
    levels: { global: "deny", groups: {} },
    settings: {},
    guard: false,
    home: input.home,
    current: input.current,
    defaults: input.current,
    ...overrides,
  };
}

function change(group: string, from: Change["from"], to: Change["to"]): Change {
  return {
    group,
    from,
    to,
    text: "Bash(example *)",
    class: "neutral",
    spellings: ["Bash(example *)"],
  };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(removeTemporary));
});

describe("level parsing", () => {
  test.each([
    [
      "AGENT_RULES_PUBLISHING=allow",
      "AGENT_RULES_PUBLISHING=allow is not deny, ask or off, skipped",
    ],
    ["AGENT_RULES_CLI=deny", "AGENT_RULES_CLI=deny is not allow or off, skipped"],
    ["AGENT_RULES_CLI=ask", "AGENT_RULES_CLI=ask is not allow or off, skipped"],
    ["AGENT_RULES_UNKNOWN=deny", "AGENT_RULES_UNKNOWN names an unknown group, skipped"],
    [
      "AGENT_RULES_SKILLS_CONF_WRITE=off",
      "AGENT_RULES_SKILLS_CONF_WRITE names a retired group, skipped",
    ],
  ])("rejects %s", (entry, note) => {
    expect(parseLevels(`AGENT_RULES=deny\n${entry}\n`, [...groups, allow])).toEqual({
      levels: { global: "deny", groups: {} },
      notes: [note],
    });
  });

  test.each(["allow", "invalid", ""])("rejects global %s as unmanaged", (global) => {
    expect(parseLevels(`AGENT_RULES=${global}\n`, groups)).toEqual({
      notes: [`AGENT_RULES=${global} is not deny, ask or off, skipped`],
    });
  });

  test.each(["deny", "ask", "off"] as const)("accepts global and deny override %s", (level) => {
    expect(
      parseLevels(`AGENT_RULES=${level}\r\nAGENT_RULES_PR_COMMENT=${level}\r\n`, groups),
    ).toEqual({ levels: { global: level, groups: { "pr-comment": level } }, notes: [] });
  });

  test.each(["allow", "off"] as const)("accepts allow override %s", (level) => {
    expect(parseLevels(`AGENT_RULES=ask\nAGENT_RULES_CLI=${level}\n`, [allow])).toEqual({
      levels: { global: "ask", groups: { cli: level } },
      notes: [],
    });
  });

  test("keeps the first repeated group key", () => {
    expect(
      parseLevels("AGENT_RULES=deny\nAGENT_RULES_MERGE=ask\nAGENT_RULES_MERGE=off\n", groups),
    ).toEqual({
      levels: { global: "deny", groups: { merge: "ask" } },
      notes: ["AGENT_RULES_MERGE is set more than once, later values skipped"],
    });
  });

  test("keeps the first repeated global key", () => {
    expect(parseLevels("AGENT_RULES=deny\nAGENT_RULES=allow\n", groups)).toEqual({
      levels: { global: "deny", groups: {} },
      notes: ["AGENT_RULES is set more than once, later values skipped"],
    });
  });

  test("an invalid first duplicate stays unmanaged", () => {
    expect(parseLevels("AGENT_RULES=allow\nAGENT_RULES=deny\n", groups).levels).toBeUndefined();
  });

  test("overrides without a global level give one note", () => {
    expect(parseLevels("AGENT_RULES_MERGE=ask\nAGENT_RULES_PUBLISHING=off\n", groups)).toEqual({
      notes: ["AGENT_RULES is unset, group overrides skipped"],
    });
  });

  test("ignores unrelated keys and comments", () => {
    expect(parseLevels("# AGENT_RULES=deny\nDELIVERY=prs\nCLAUDE_FAST_MODE=yes\n", groups)).toEqual(
      { notes: [] },
    );
  });
});

describe("commit guard wiring", () => {
  test.each([
    [undefined, true],
    [null, true],
    ["", true],
    ["*", true],
    ["Bash", true],
    ["Bash|Edit", true],
    ["Edit|Bash", true],
    ["NotBash", false],
    ["ash", false],
    ["BashExtra", false],
    ["Edit", false],
    ["^Bash$", true],
    ["^(Bash|Edit)$", true],
    ["ash$", true],
    ["[", false],
    [true, false],
    [[], false],
    [{}, false],
  ] as const)("matcher %j reaches Bash: %s", (matcher, expected) => {
    expect(
      commitGuardWired(guard(undefined, matcher as Json | undefined), "/home/user", cli, []),
    ).toBe(expected);
  });

  test("resolves a home path and a symlink to this CLI", () => {
    const input = fixture();
    const link = join(input.home, "skills");
    symlinkSync(cli, link);

    expect(commitGuardWired(guard("~/skills hook pre-tool-use"), input.home, cli, [])).toBe(true);
  });

  test("a hook on the store CLI counts while the store still links another checkout", () => {
    const input = fixture();
    const elsewhere = join(input.home, "other/skills");
    mkdirSync(dirname(elsewhere), { recursive: true });
    writeFileSync(elsewhere, "");

    const store = join(input.home, ".agents/skills/playbook/bin/renga");
    mkdirSync(dirname(store), { recursive: true });
    symlinkSync(elsewhere, store);

    const settings = guard(`${store} hook pre-tool-use`);

    expect(commitGuardWired(settings, input.home, cli, [])).toBe(false);
    expect(commitGuardWired(settings, input.home, cli, [], store)).toBe(true);
  });

  test("unquotes the shellQuote form including spaces and apostrophes", () => {
    const input = fixture();
    const link = join(input.home, "skill's CLI");
    symlinkSync(cli, link);

    expect(
      commitGuardWired(guard(`${shellQuote(link)} hook pre-tool-use`), input.home, cli, []),
    ).toBe(true);
  });

  test.each([
    "/missing hook pre-tool-use",
    `${cli} hook stop`,
    `sh ${cli} hook pre-tool-use`,
    `${cli} hook pre-tool-use && true`,
    `'${cli}'x hook pre-tool-use`,
  ])("rejects command %s", (command) => {
    expect(commitGuardWired(guard(command), "/home/user", cli, [])).toBe(false);
  });

  test("a quoted tilde or a relative path is not wired", () => {
    const input = fixture();
    symlinkSync(cli, join(input.home, "skills"));

    for (const command of ["'~/skills' hook pre-tool-use", "renga hook pre-tool-use"])
      expect(commitGuardWired(guard(command), input.home, cli, [])).toBe(false);
  });

  test("an entry filtered by if is not wired", () => {
    const command = `${cli} hook pre-tool-use`;
    const hook = { type: "command", command, if: "Bash(git commit *)" };
    const settings: JsonObject = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [hook] }] } };

    expect(commitGuardWired(settings, "/home/user", cli, [])).toBe(false);
  });

  test("a different checkout CLI is not wired", () => {
    const input = fixture();
    const other = join(input.home, "other-skills");
    writeFileSync(other, "#!/bin/sh\n");

    expect(commitGuardWired(guard(`${other} hook pre-tool-use`), input.home, cli, [])).toBe(false);
  });

  test("a failed realpath on the expected CLI is unwired", () => {
    expect(commitGuardWired(guard(), "/home/user", "/missing", [])).toBe(false);
  });

  test.each([
    {},
    { hooks: null },
    { hooks: [] },
    { hooks: { PreToolUse: {} } },
    { hooks: { PreToolUse: [null, true, "text", {}] } },
    { hooks: { PreToolUse: [{ hooks: {} }] } },
    {
      hooks: { PreToolUse: [{ hooks: [null, true, {}, { command: `${cli} hook pre-tool-use` }] }] },
    },
    {
      hooks: { PreToolUse: [{ hooks: [{ type: "prompt", command: `${cli} hook pre-tool-use` }] }] },
    },
    {
      hooks: {
        PreToolUse: [
          { hooks: [{ type: "command", command: `${cli} hook pre-tool-use`, async: true }] },
        ],
      },
    },
    { hooks: { Stop: [{ hooks: [{ type: "command", command: `${cli} hook pre-tool-use` }] }] } },
  ])("wrong shape or hook %j is unwired without throwing", (data) => {
    expect(commitGuardWired(data as JsonObject, "/home/user", cli, [])).toBe(false);
  });

  test("disableAllHooks true overrides a wired entry", () => {
    expect(commitGuardWired({ ...guard(), disableAllHooks: true }, "/home/user", cli, [])).toBe(
      false,
    );

    expect(commitGuardWired({ ...guard(), disableAllHooks: false }, "/home/user", cli, [])).toBe(
      true,
    );
  });

  test.each(["allowManagedHooksOnly", "disableAllHooks"])(
    "managed %s disables the user guard",
    (flag) => {
      const input = fixture();
      const path = join(input.home, "managed.json");
      writeFileSync(path, JSON.stringify({ [flag]: true }));

      expect(commitGuardWired(guard(), input.home, cli, [path])).toBe(false);
    },
  );
});

describe("warnings and summaries", () => {
  test("only managed files with the permission flag true warn", () => {
    const input = fixture();
    const paths = [true, false, "true", null].map((value, index) => {
      const path = join(input.home, `managed-${index}.json`);
      writeFileSync(path, JSON.stringify({ allowManagedPermissionRulesOnly: value }));
      return path;
    });

    const invalid = join(input.home, "invalid.json");
    writeFileSync(invalid, "{invalid");

    expect(managedRulesOnly([...paths, invalid, join(input.home, "missing.json")])).toEqual([
      paths[0]!,
    ]);
  });

  test.each([
    [true, true, undefined, []],
    [false, true, undefined, ["stdin is not a terminal"]],
    [true, false, undefined, ["stdout is not a terminal"]],
    [true, true, "", ["CI is set"]],
    [false, false, "true", ["stdin is not a terminal", "stdout is not a terminal", "CI is set"]],
  ] as const)("terminal failures for stdin %s stdout %s CI %s", (stdin, stdout, ci, expected) => {
    expect(
      terminalFailures(ci === undefined ? {} : { CI: ci }, { isTTY: stdin }, { isTTY: stdout }),
    ).toEqual([...expected]);
  });

  test("groups counts and verbs in first seen order", () => {
    expect(
      groupSummaries([
        change("first", [], "deny"),
        change("second", ["deny"], "absent"),
        change("first", [], "deny"),
        change("first", ["deny"], "deny"),
        change("first", ["deny", "ask"], "ask"),
        change("first", ["deny", "ask"], "allow"),
        change("first", ["deny", "ask"], "absent"),
      ]),
    ).toEqual([
      {
        group: "first",
        summary:
          "add 2 to deny, rewrite 1 in deny, move 1 from deny to ask, move 1 from deny/ask to allow, remove 1 from deny/ask",
      },
      { group: "second", summary: "remove 1 from deny" },
    ]);
  });
});

describe("fallback set", () => {
  test("renders all nonempty lists with expanded placeholders", () => {
    const input = fixture();
    const custom: RuleGroup[] = [
      {
        kind: "deny",
        id: "deny",
        label: "deny",
        entries: ["Edit({conf})"],
        cells: { "hands-off": "deny", prs: "deny" },
      },
      {
        kind: "deny",
        id: "ask",
        label: "ask",
        entries: ["Bash(ask *)"],
        cells: { "hands-off": "ask", prs: "ask" },
      },
      allow,
    ];

    expect(fallbackSet(rules(input, { groups: custom }), input.path, "reason")).toEqual([
      `Rule set for prs mode, not written (reason). Add it to permissions in ${input.path} yourself:`,
      '"deny": [\n  "Edit(~/.agents/renga.conf)"\n],\n"ask": [\n  "Bash(ask *)"\n],\n"allow": [\n  "Bash(skills *)"\n]',
    ]);
  });

  test("placeholder collision still prints expanded deny cells", () => {
    const input = fixture();
    const custom: RuleGroup[] = ["agents", "codex"].map((placeholder) => ({
      kind: "deny",
      id: placeholder,
      label: placeholder,
      entries: [`Edit({${placeholder}})`],
      cells: { "hands-off": "deny", prs: "deny" },
    }));

    const output = fallbackSet(
      rules(input, {
        groups: custom,
        current: { ...input.current, agents: "/same", codex: "/same" },
      }),
      input.path,
      "collision",
    );

    expect(output[1]).toBe('"deny": [\n  "Edit(//same)",\n  "Edit(//same)"\n]');
  });

  test("placeholder collision keeps the configured ask level", () => {
    const input = fixture();
    const custom: RuleGroup[] = ["agents", "codex"].map((placeholder) => ({
      kind: "deny",
      id: placeholder,
      label: placeholder,
      entries: [`Edit({${placeholder}})`],
      cells: { "hands-off": "deny", prs: "deny" },
    }));

    const output = fallbackSet(
      rules(input, {
        groups: custom,
        levels: { global: "ask", groups: { codex: "off" } },
        current: { ...input.current, agents: "/same", codex: "/same" },
      }),
      input.path,
      "collision",
    );

    expect(output[1]).toBe('"ask": [\n  "Edit(//same)"\n]');
  });

  test("off with nothing to print has no header", () => {
    const input = fixture();

    expect(
      fallbackSet(rules(input, { levels: { global: "off", groups: {} } }), input.path, "reason"),
    ).toEqual([]);
  });
});

describe("applying rules", () => {
  test("planning a synthetic level reads without writing settings or config", () => {
    const input = fixture("DELIVERY=prs\n");
    const result = planClaudeRules({ ...input, levels: { global: "ask", groups: {} } });

    expect(result.kind).toBe("plan");
    expect(existsSync(input.path)).toBe(false);
    expect(readFileSync(input.current.conf, "utf8")).toBe("DELIVERY=prs\n");
    if (result.kind !== "plan") throw new Error("expected a rules plan");

    expect(
      result.changes.every(
        (change) => change.to === (change.group === "renga-cli" ? "allow" : "ask"),
      ),
    ).toBe(true);
  });

  test("an equal confirmed list applies weakening at a terminal", () => {
    const input = fixture("DELIVERY=prs\nAGENT_RULES=ask\n");
    input.stdin.isTTY = true;
    input.stdout.isTTY = true;
    writeFileSync(input.path, '{"permissions":{"deny":["Bash(gh pr merge:*)"]}}');

    const preview = planClaudeRules(input);
    if (preview.kind !== "plan") throw new Error("expected a rules plan");

    const output = applyClaudeRules({ ...input, confirmed: structuredClone(preview.changes) });

    expect(output).toContain("rules  merge move 1 from deny to ask, add 1 to ask");
    expect(output.some((line) => line.startsWith("left   "))).toBe(false);
    const permissions = JSON.parse(readFileSync(input.path, "utf8")).permissions;

    expect(permissions.deny).toEqual([]);
    expect(permissions.ask).toContain("Bash(gh pr merge:*)");
  });

  test("a weakening that changed after the preview is left", () => {
    const input = fixture("DELIVERY=prs\nAGENT_RULES=ask\n");
    input.stdin.isTTY = true;
    input.stdout.isTTY = true;
    writeFileSync(input.path, '{"permissions":{"deny":["Bash(gh pr merge:*)"]}}');

    const preview = planClaudeRules(input);
    if (preview.kind !== "plan") throw new Error("expected a rules plan");

    writeFileSync(
      input.path,
      '{"permissions":{"deny":["Bash(gh pr merge:*)"],"ask":["Bash(gh pr merge:*)"]}}',
    );

    const output = applyClaudeRules({ ...input, confirmed: preview.changes });

    expect(output).toContain(
      `left   merge move 1 from deny to ask (weakening, the rule plan changed after the preview; edit ${input.path} by hand to apply it)`,
    );

    expect(JSON.parse(readFileSync(input.path, "utf8")).permissions.deny).toEqual([
      "Bash(gh pr merge:*)",
    ]);
  });

  test.each(["stdin", "stdout", "CI"])("a confirmation does not bypass %s", (failure) => {
    const input = fixture("DELIVERY=prs\nAGENT_RULES=ask\n");
    input.stdin.isTTY = failure !== "stdin";
    input.stdout.isTTY = failure !== "stdout";
    if (failure === "CI") input.env.CI = "";

    writeFileSync(input.path, '{"permissions":{"deny":["Bash(gh pr merge:*)"]}}');
    const preview = planClaudeRules(input);
    if (preview.kind !== "plan") throw new Error("expected a rules plan");

    const output = applyClaudeRules({ ...input, confirmed: preview.changes });

    expect(output.some((line) => line.startsWith("left   merge"))).toBe(true);
    expect(JSON.parse(readFileSync(input.path, "utf8")).permissions.deny).toEqual([
      "Bash(gh pr merge:*)",
    ]);
  });

  test("confirmed release removes owned denies at off and leaves personal entries", () => {
    const input = fixture("AGENT_RULES=off\n");
    input.stdin.isTTY = true;
    input.stdout.isTTY = true;
    writeFileSync(
      input.path,
      '{"permissions":{"deny":["Bash(gh pr merge:*)","Bash(personal *)"]}}',
    );

    const preview = planClaudeRules({ ...input, release: true });
    if (preview.kind !== "plan") throw new Error("expected a rules plan");

    expect(applyClaudeRules({ ...input, release: true, confirmed: preview.changes })).toContain(
      "rules  merge remove 1 from deny",
    );

    expect(JSON.parse(readFileSync(input.path, "utf8")).permissions.deny).toEqual([
      "Bash(personal *)",
    ]);
  });

  test.each(["outside", "home"])("renga-conf follows a configured path %s HOME", (location) => {
    const input = fixture();
    const directory = location === "home" ? input.home : mkdtempSync(join(tmpdir(), "conf-"));
    if (location === "outside") directories.push(directory);

    input.current.conf = join(directory, "custom.conf");
    writeFileSync(input.current.conf, "AGENT_RULES=deny\n");
    input.config = readDeliveryConfig({ RENGA_CONF: input.current.conf });

    applyClaudeRules(input);

    const expected = location === "home" ? "Edit(~/custom.conf)" : `Edit(/${input.current.conf})`;
    const permissions = JSON.parse(readFileSync(input.path, "utf8")).permissions;
    expect(permissions.deny).toContain(expected);
    expect(permissions.deny).not.toContain("Edit(~/.agents/renga.conf)");
  });

  test("adopts the default renga-conf spelling without duplicates", () => {
    const input = fixture();
    writeFileSync(input.path, '{"permissions":{"deny":["Edit(~/.agents/renga.conf)"]}}');

    applyClaudeRules(input);

    const permissions = JSON.parse(readFileSync(input.path, "utf8")).permissions;
    expect(
      permissions.deny.filter((entry: string) => entry === "Edit(~/.agents/renga.conf)"),
    ).toEqual(["Edit(~/.agents/renga.conf)"]);

    expect(applyClaudeRules(input).some((line) => line.startsWith("rules  "))).toBe(false);
  });

  test("managed warnings do not stop a write and print on fallback", () => {
    const input = fixture();
    const managed = join(input.home, "managed.json");
    writeFileSync(managed, '{"allowManagedPermissionRulesOnly":true}');
    input.managedPaths = [managed];
    const warning = `warn   ${managed} (allowManagedPermissionRulesOnly is true, user permission rules do not apply)`;

    expect(applyClaudeRules(input)).toContain(warning);
    expect(existsSync(input.path)).toBe(true);

    writeFileSync(input.path, "{invalid");
    const fallback = applyClaudeRules(input);

    expect(fallback).toContain(warning);
    expect(fallback.some((line) => line.includes("not written"))).toBe(true);
    expect(fallback.some((line) => line.startsWith("rules  "))).toBe(false);
  });

  test.each(["allowManagedHooksOnly", "disableAllHooks"])(
    "managed %s warns once after writing hooks and keeps the comment deny",
    (flag) => {
      const input = fixture();
      const managed = join(input.home, "managed.json");
      writeFileSync(managed, JSON.stringify({ [flag]: true }));
      input.managedPaths = [managed];
      input.hooks = {
        home: input.home,
        agents: input.current.agents,
        hooksDir: join(input.current.claude, "hooks"),
      };

      mkdirSync(input.current.agents);
      symlinkSync(join(root, "playbook"), join(input.current.agents, "playbook"));

      const output = applyClaudeRules(input);
      const settings = JSON.parse(readFileSync(input.path, "utf8"));

      expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(
        "~/.agents/skills/playbook/bin/renga hook pre-tool-use",
      );

      expect(settings.permissions.deny).toContain("Bash(gh pr comment:*)");
      expect(output.filter((line) => line.includes("settings disable user hooks"))).toEqual([
        "note   Claude hooks were written but do not run because settings disable user hooks",
      ]);

      expect(applyClaudeRules(input).some((line) => line.startsWith("claude "))).toBe(false);
    },
  );

  test("in-memory hook declines apply without a saved config key", () => {
    const input = fixture();
    input.hooks = {
      home: input.home,
      agents: input.current.agents,
      hooksDir: join(input.current.claude, "hooks"),
    };

    applyClaudeRules({ ...input, hooksDeclined: ["hook pre-tool-use"] });
    const settings = JSON.parse(readFileSync(input.path, "utf8"));

    expect(settings.hooks.PreToolUse).toBeUndefined();
    expect(settings.permissions.deny).toContain("Bash(gh pr comment:*)");
    expect(readFileSync(input.current.conf, "utf8")).not.toContain("CLAUDE_HOOK_");
  });

  test("Claude write refusal prints only hooks still missing", () => {
    const input = fixture("DELIVERY=prs\nAGENT_RULES=deny\nCLAUDE_HOOK_STOP=off\n");
    input.hooks = {
      home: input.home,
      agents: input.current.agents,
      hooksDir: join(input.current.claude, "hooks"),
      personal: ["commit-guard.sh"],
    };

    writeFileSync(
      input.path,
      JSON.stringify({
        hooks: {
          SessionStart: [
            { hooks: [{ command: "~/.agents/skills/playbook/bin/renga hook session-start" }] },
          ],
          PreToolUse: [
            { matcher: "Bash", hooks: [{ command: "~/.claude/hooks/commit-guard.sh" }] },
          ],
        },
      }),
    );

    chmodSync(input.path, 0o444);

    const output = applyClaudeRules(input);
    const block = output.find((line) => line.startsWith('{\n  "hooks"'))!;

    expect(Object.keys(JSON.parse(block).hooks)).toEqual(["PostToolUse"]);
    expect(output).toContain(`skip   ${input.path} (is not writable)`);
    expect(output.some((line) => line.startsWith("claude add"))).toBe(false);
  });

  test("Claude hook shape and write refusals keep both reasons", () => {
    const input = fixture();
    input.hooks = {
      home: input.home,
      agents: input.current.agents,
      hooksDir: join(input.current.claude, "hooks"),
    };

    writeFileSync(input.path, '{"hooks":null}\n');
    chmodSync(input.path, 0o444);

    const output = applyClaudeRules(input);

    expect(output).toContain(`skip   ${input.path} (hooks is not an object)`);
    expect(output).toContain(`skip   ${input.path} (is not writable)`);
    expect(output.filter((line) => line.includes("Paste the Claude"))).toHaveLength(1);
  });

  test("Claude write refusal with every hook present prints no paste block", () => {
    const input = fixture();
    input.hooks = {
      home: input.home,
      agents: input.current.agents,
      hooksDir: join(input.current.claude, "hooks"),
    };

    const original = claudeBlock("~/.agents/skills");
    writeFileSync(input.path, original);
    chmodSync(input.path, 0o444);

    const output = applyClaudeRules(input);

    expect(output).toContain(`skip   ${input.path} (is not writable)`);
    expect(output.some((line) => line.includes("Paste the Claude"))).toBe(false);
    expect(output.some((line) => line.startsWith('{\n  "hooks"'))).toBe(false);
    expect(readFileSync(input.path, "utf8")).toBe(original);
  });

  test.each([
    [{ noCli: true }, []],
    [{ noBun: true }, ["PreToolUse"]],
    [{ noBun: true, declined: ["hook pre-tool-use"] as const }, []],
  ] as const)("Claude read refusal paste excludes unwired targets %j", (options, wanted) => {
    const input = fixture();
    input.hooks = {
      home: input.home,
      agents: input.current.agents,
      hooksDir: join(input.current.claude, "hooks"),
      ...options,
    };

    writeFileSync(input.path, "{invalid");

    const output = applyClaudeRules(input);
    const block = output.find((line) => line.startsWith('{\n  "hooks"'));

    expect(block ? Object.keys(JSON.parse(block).hooks) : []).toEqual([...wanted]);
    expect(output.some((line) => line.includes("Paste the Claude"))).toBe(Boolean(wanted.length));
    expect(output.some((line) => line.includes("invalid JSON"))).toBe(true);
    expect(readFileSync(input.path, "utf8")).toBe("{invalid");
  });

  test("Claude malformed hook decline keys are noted once in step output", () => {
    const input = fixture(
      [
        "DELIVERY=prs",
        "AGENT_RULES=deny",
        "CLAUDE_HOOK_UNKNOWN=off",
        "CLAUDE_HOOK_STOP=on",
        "CLAUDE_HOOK_STOP=off",
        "CLAUDE_HOOK_PRE_TOOL_USE=off",
      ].join("\n"),
    );

    input.hooks = {
      home: input.home,
      agents: input.current.agents,
      hooksDir: join(input.current.claude, "hooks"),
    };

    const output = applyClaudeRules(input);

    expect(
      output.filter((line) => line.startsWith(`note   ${input.current.conf}: CLAUDE_HOOK_`)),
    ).toEqual([
      `note   ${input.current.conf}: CLAUDE_HOOK_UNKNOWN names an unknown target, skipped`,
      `note   ${input.current.conf}: CLAUDE_HOOK_STOP=on is not off, skipped`,
      `note   ${input.current.conf}: CLAUDE_HOOK_STOP is set more than once, later values skipped`,
    ]);

    expect(JSON.parse(readFileSync(input.path, "utf8")).hooks.PreToolUse).toBeUndefined();
  });

  test.each([
    "{invalid",
    '{"permissions":null}',
    '{"permissions":{"deny":true}}',
    '{"permissions":{},"permissions":{}}',
  ])("refused settings %s remain untouched and print the set", (text) => {
    const input = fixture();
    writeFileSync(input.path, text);
    const before = statSync(input.path);

    const output = applyClaudeRules(input);

    expect(output.some((line) => line.includes("not written"))).toBe(true);
    expect(output.some((line) => line.includes('"deny": ['))).toBe(true);
    expect(output.some((line) => line.startsWith("rules  "))).toBe(false);
    expect(readFileSync(input.path, "utf8")).toBe(text);
    expect(statSync(input.path).ino).toBe(before.ino);
  });

  test("a refused write prints no applied rules lines", () => {
    const input = fixture();
    writeFileSync(input.path, "{}\n");
    chmodSync(input.path, 0o444);
    const output = applyClaudeRules(input);

    expect(output[0]).toContain(`${input.path}: is not writable`);
    expect(output.some((line) => line.startsWith("rules  "))).toBe(false);
    expect(readFileSync(input.path, "utf8")).toBe("{}\n");
  });

  test("an invalid config is unmanaged even with a parsed level", () => {
    const input = fixture("DELIVERY=invalid\nAGENT_RULES=off\n");
    const output = applyClaudeRules(input);

    expect(output[0]).toContain(`${input.current.conf} is invalid`);
    expect(output[1]).toContain('"deny": [');
    expect(existsSync(input.path)).toBe(false);
  });

  test("unmanaged fallback follows actual guard wiring", () => {
    const input = fixture("DELIVERY=prs\n");
    writeFileSync(input.path, JSON.stringify(guard()));
    const output = applyClaudeRules(input);

    expect(output[1]).not.toContain("Bash(gh pr comment:*)");
    expect(output.some((line) => line.startsWith("rules  "))).toBe(false);
  });

  test("a terminal run still leaves weakening unconfirmed", () => {
    const input = fixture("DELIVERY=prs\nAGENT_RULES=ask\n");
    input.stdin.isTTY = true;
    input.stdout.isTTY = true;
    writeFileSync(input.path, '{"permissions":{"deny":["Bash(gh pr merge:*)"]}}');
    const output = applyClaudeRules(input);

    expect(output).toContain(
      `left   merge move 1 from deny to ask (weakening, not confirmed; edit ${input.path} by hand to apply it)`,
    );

    expect(JSON.parse(readFileSync(input.path, "utf8")).permissions.deny).toEqual([
      "Bash(gh pr merge:*)",
    ]);
  });

  test("personal dead allows and off blockers are noted without edits", () => {
    const input = fixture("DELIVERY=prs\nAGENT_RULES=deny\nAGENT_RULES_PUBLISHING=off\n");
    writeFileSync(
      input.path,
      JSON.stringify({
        permissions: { allow: ["Bash(gh pr merge --auto *)"], deny: ["Bash(git push:*)"] },
      }),
    );

    const output = applyClaudeRules(input);

    expect(output).toContain(
      "note   allow Bash(gh pr merge --auto *) never applies, Bash(gh pr merge:*) from merge matches first",
    );

    expect(output).toContain(
      `note   publishing is off (AGENT_RULES_PUBLISHING=off) and 1 entry in ${input.path} blocks prs mode; run renga install --advanced in a terminal with CI unset and set it under Customize to lift it`,
    );

    expect(output.filter((line) => line.includes("Bash(git push:*)"))).toEqual([]);

    expect(JSON.parse(readFileSync(input.path, "utf8")).permissions.allow).toEqual([
      "Bash(gh pr merge --auto *)",
    ]);
  });

  test("off preserves bytes and inode without a header", () => {
    const input = fixture("AGENT_RULES=off\n");
    const text = '{"personal":true}\n';
    writeFileSync(input.path, text);
    const before = statSync(input.path);

    expect(applyClaudeRules(input)).toEqual([]);
    expect(readFileSync(input.path, "utf8")).toBe(text);
    expect(statSync(input.path).ino).toBe(before.ino);
  });

  test("off with a refused file still names the reason", () => {
    const input = fixture("AGENT_RULES=off\n");
    writeFileSync(input.path, "{invalid");

    expect(applyClaudeRules(input)).toEqual([
      expect.stringMatching(new RegExp(`^note   ${input.path}: invalid JSON`)),
    ]);
  });

  test("a managed run with nothing to add creates no settings file", () => {
    const input = fixture("AGENT_RULES=off\n");
    expect(applyClaudeRules(input)).toEqual([]);
    expect(existsSync(input.path)).toBe(false);
  });

  test("default placeholder spellings are adopted using absolute defaults", () => {
    const input = fixture();
    const customRoot = join(input.home, "checkout/skills");
    mkdirSync(join(customRoot, "playbook/references"), { recursive: true });
    writeFileSync(
      join(customRoot, "playbook/references/rule-groups.md"),
      "## Rule groups\n| id | label | entries | hands-off | prs |\n| --- | --- | --- | --- | --- |\n| `path` | Path | `Edit({agents})` | deny | deny |\n",
    );

    input.root = customRoot;
    input.current.agents = "/outside/skills";
    writeFileSync(input.path, '{"permissions":{"deny":["Edit(~/.agents/skills)"]}}');

    expect(applyClaudeRules(input)).toContain(
      `left   path rewrite 1 in deny (weakening, stdin is not a terminal and stdout is not a terminal; edit ${input.path} by hand to apply it)`,
    );

    expect(JSON.parse(readFileSync(input.path, "utf8")).permissions.deny).toEqual([
      "Edit(~/.agents/skills)",
    ]);
  });

  test("metadata copy errors still throw", () => {
    const input = fixture();
    const bin = join(input.home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "cp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(input.path, "{}\n");

    const previous = process.env.PATH;
    process.env.PATH = bin;

    try {
      expect(() => applyClaudeRules(input)).toThrow(MetadataCopyError);
      expect(readFileSync(input.path, "utf8")).toBe("{}\n");
    } finally {
      process.env.PATH = previous;
    }
  });

  test("a concurrent writer keeps its bytes and prints no applied lines", () => {
    const input = fixture();
    const bin = join(input.home, "bin");
    const copy = Bun.which("cp")!;
    mkdirSync(bin);
    writeFileSync(
      join(bin, "cp"),
      `#!/bin/sh\nprintf '%s\\n' '{"concurrent":true}' > ${shellQuote(input.path)}\nexec ${shellQuote(copy)} "$@"\n`,
      { mode: 0o755 },
    );

    writeFileSync(input.path, "{}\n");
    const previous = process.env.PATH;
    process.env.PATH = bin;

    try {
      const output = applyClaudeRules(input);

      expect(output[0]).toContain("changed on disk since it was read");
      expect(output.some((line) => line.startsWith("rules  "))).toBe(false);
      expect(readFileSync(input.path, "utf8")).toBe('{"concurrent":true}\n');
    } finally {
      process.env.PATH = previous;
    }
  });

  test("JSON number shapes do not count as hooks", () => {
    const data = object(parseJson('{"hooks":123}'))!;
    expect(commitGuardWired(data, "/home/user", cli, [])).toBe(false);
  });
});

describe("declining drift", () => {
  function rulesPlan(content: string, settings: JsonObject) {
    const input = fixture(content);
    writeFileSync(input.path, JSON.stringify(settings));
    const plan = planClaudeRules(input);
    if (plan.kind !== "plan") throw new Error("expected a rules plan");

    return { input, plan };
  }

  const ofGroup = (changes: readonly Change[], group: string) =>
    changes.filter((change) => change.group === group);

  test("driftCategory names remove, add, then update for mixed groups", () => {
    const change = (from: Change["from"], to: Change["to"]): Change => ({
      group: "merge",
      text: "Bash(gh pr merge:*)",
      from,
      to,
      class: "neutral",
      spellings: [],
    });

    expect(driftCategory([change(["deny"], "absent")])).toBe("remove");
    expect(driftCategory([change([], "deny"), change([], "deny")])).toBe("add");
    expect(driftCategory([change([], "deny"), change(["ask"], "deny")])).toBe("update");
    expect(driftCategory([change(["deny"], "deny")])).toBe("update");
  });

  test("an update keeps the held placement only when it settles the group", () => {
    const merge = groups.find((group) => group.id === "merge")!.entries;
    const moved = rulesPlan("DELIVERY=prs\nAGENT_RULES=deny\n", { permissions: { ask: merge } });

    expect(declinedLevel(moved.plan.rules, "merge", ofGroup(moved.plan.changes, "merge"))).toBe(
      "ask",
    );

    const entry = groups.find((group) => group.id === "claude-settings")!.entries[0]!;
    const settings = rulesPlan("DELIVERY=prs\nAGENT_RULES=deny\n", {
      permissions: { deny: expandEntry(entry, moved.input.current, moved.input.home) },
    });

    const claude = ofGroup(settings.plan.changes, "claude-settings");

    expect(claude.map(({ from, to }) => ({ from, to }))).toEqual([{ from: ["deny"], to: "ask" }]);
    expect(declinedLevel(settings.plan.rules, "claude-settings", claude)).toBe("off");
  });

  test("adds and removes decline to off", () => {
    const empty = rulesPlan("DELIVERY=prs\nAGENT_RULES=deny\n", {});

    expect(declinedLevel(empty.plan.rules, "merge", ofGroup(empty.plan.changes, "merge"))).toBe(
      "off",
    );

    const publishing = groups.find((group) => group.id === "publishing")!.entries;
    const pasted = rulesPlan("DELIVERY=prs\nAGENT_RULES=deny\n", {
      permissions: { deny: publishing },
    });

    expect(
      declinedLevel(pasted.plan.rules, "publishing", ofGroup(pasted.plan.changes, "publishing")),
    ).toBe("off");
  });

  test("a group off through the global level names Deny or Ask as the lift", () => {
    const input = fixture("DELIVERY=prs\nAGENT_RULES=off\n");
    const publishing = groups.find((group) => group.id === "publishing")!.entries;
    writeFileSync(input.path, JSON.stringify({ permissions: { deny: publishing } }));

    expect(applyClaudeRules(input)).toContain(
      `note   publishing is off (AGENT_RULES=off) and ${publishing.length} entries in ${input.path} block prs mode; run renga install --advanced in a terminal with CI unset and pick Deny or Ask to lift it`,
    );
  });
});

test("an override under a former group key applies until the current key is set", () => {
  const former = parseLevels("AGENT_RULES=deny\nAGENT_RULES_SKILLS_CLI=off\n", groups);

  expect(former.levels?.groups["renga-cli"]).toBe("off");
  expect(former.notes).toEqual([]);

  const both = parseLevels(
    "AGENT_RULES=deny\nAGENT_RULES_SKILLS_CLI=off\nAGENT_RULES_RENGA_CLI=allow\n",
    groups,
  );

  expect(both.levels?.groups["renga-cli"]).toBe("allow");
  expect(both.notes).toEqual(["AGENT_RULES_SKILLS_CLI names an unknown group, skipped"]);
});
