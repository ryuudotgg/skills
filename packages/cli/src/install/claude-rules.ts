import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  expandEntry,
  levelsFor,
  overrideKey,
  readRuleGroups,
  type Placeholder,
  type RuleGroup,
} from "../deny-set.ts";
import { confIn, lines, type DeliveryConfig, type DeliveryMode } from "../delivery.ts";
import { formerLauncher, renamedConfKeys } from "../former.ts";
import { shellQuote } from "../shell.ts";
import { reachesClaudeNames, type HookTarget } from "./hook-table.ts";
import {
  declinedHooks,
  planClaudeHooks,
  claudeHooksFallback,
  type ClaudeHooksInput,
} from "./claude-hooks.ts";
import { object, type JsonObject } from "./json.ts";
import {
  applyRuleChanges,
  placement,
  reconcileRules,
  type Change,
  type Level,
  type Levels,
  type List,
  type Note,
  type RulesInput,
} from "./rules.ts";
import { readSettings, writeSettings } from "./settings-file.ts";

const managedPaths = [
  "/Library/Application Support/ClaudeCode/managed-settings.json",
  "/etc/claude-code/managed-settings.json",
];

type Terminal = { isTTY?: boolean };
export type ClaudeRulesInput = {
  root: string;
  config: DeliveryConfig;
  mode: DeliveryMode;
  home: string;
  path: string;
  current: Record<Placeholder, string>;
  formerCheckouts?: readonly string[];
  env: NodeJS.ProcessEnv;
  stdin: Terminal;
  stdout: Terminal;
  store?: string;
  managedPaths?: readonly string[];
  hooks?: ClaudeHooksInput;
};

export function parseLevels(
  content: string,
  groups: readonly RuleGroup[],
): { levels?: Levels; notes: string[] } {
  const notes: string[] = [];
  const values = new Map<string, string>();
  for (const line of lines(renamedConfKeys(content))) {
    const match = line.match(/^(AGENT_RULES(?:_[A-Z0-9]+)*)=(.*)$/);
    if (!match) continue;

    const key = match[1]!;
    const repeated = `${key} is set more than once, later values skipped`;
    if (!values.has(key)) values.set(key, match[2]!);
    else if (!notes.includes(repeated)) notes.push(repeated);
  }

  const global = values.get("AGENT_RULES");
  if (global === undefined) {
    if (values.size) notes.push("AGENT_RULES is unset, group overrides skipped");
    return { notes };
  }

  if (global !== "deny" && global !== "ask" && global !== "off") {
    notes.push(`AGENT_RULES=${global} is not deny, ask or off, skipped`);
    return { notes };
  }

  const overrides: Record<string, Level> = {};
  for (const [key, value] of values) {
    if (key === "AGENT_RULES") continue;

    const id = key.slice("AGENT_RULES_".length).toLowerCase().replaceAll("_", "-");
    const group = groups.find((group) => group.id === id);
    if (!group || group.kind === "retired") {
      notes.push(`${key} names ${group ? "a retired" : "an unknown"} group, skipped`);
      continue;
    }

    const accepted: readonly string[] = levelsFor(group.kind);
    if (!accepted.includes(value)) {
      notes.push(
        `${key}=${value} is not ${accepted.join(", ").replace(/, ([^,]+)$/, " or $1")}, skipped`,
      );

      continue;
    }

    overrides[id] = value as Level;
  }

  return { levels: { global, groups: overrides }, notes };
}

export function configNotes(input: Pick<ClaudeRulesInput, "root" | "config" | "current">) {
  const conf = input.config.path || input.current.conf;
  return parseLevels(input.config.content, readRuleGroups(input.root)).notes.map(
    (note) => `note   ${conf}: ${note}`,
  );
}

function managedWith(paths: readonly string[], flags: readonly string[]): string[] {
  return paths.filter((path) => {
    try {
      const file = readSettings(path);
      return !("refused" in file) && flags.some((flag) => file.data[flag] === true);
    } catch {
      return false;
    }
  });
}

export function managedRulesOnly(paths: readonly string[] = managedPaths): string[] {
  return managedWith(paths, ["allowManagedPermissionRulesOnly"]);
}

export function commitGuardWired(
  data: JsonObject,
  home: string,
  cli: string,
  paths: readonly string[] = managedPaths,
  store?: string,
): boolean {
  try {
    if (
      data.disableAllHooks === true ||
      managedWith(paths, ["allowManagedHooksOnly", "disableAllHooks"]).length
    )
      return false;

    const groups = object(data.hooks)?.PreToolUse;
    if (!Array.isArray(groups)) return false;

    return groups.some((row) => {
      const group = object(row);
      if (!group || !Array.isArray(group.hooks)) return false;
      if (!reachesClaudeNames(group.matcher, ["Bash"])) return false;

      return group.hooks.some((hook) => {
        const entry = object(hook);
        if (
          entry?.type !== "command" ||
          entry.async === true ||
          Object.hasOwn(entry, "if") ||
          typeof entry.command !== "string"
        )
          return false;

        const command = entry.command;
        const suffix = " hook pre-tool-use";
        if (!command.endsWith(suffix)) return false;

        let path = command.slice(0, -suffix.length);
        if (path.startsWith("'") && path.endsWith("'")) {
          const unquoted = path.slice(1, -1).replaceAll("'\\''", "'");
          if (shellQuote(unquoted) !== path) return false;
          path = unquoted;
        } else if (!/^[A-Za-z0-9_@%+=:,./~-]+$/.test(path)) return false;
        else if (path.startsWith("~/")) path = join(home, path.slice(2));

        if (!path.startsWith("/")) return false;
        if (
          store &&
          [store, formerLauncher(store)].some((known) => resolve(path) === resolve(known))
        )
          return true;

        try {
          return [cli, formerLauncher(cli)].some(
            (known) => existsSync(known) && realpathSync(path) === realpathSync(known),
          );
        } catch {
          return false;
        }
      });
    });
  } catch {
    return false;
  }
}

export function terminalFailures(
  env: NodeJS.ProcessEnv,
  stdin: Terminal,
  stdout: Terminal,
): string[] {
  return [
    ...(!stdin.isTTY ? ["stdin is not a terminal"] : []),
    ...(!stdout.isTTY ? ["stdout is not a terminal"] : []),
    ...(env.CI !== undefined ? ["CI is set"] : []),
  ];
}

export function groupSummaries(changes: readonly Change[]): { group: string; summary: string }[] {
  const groups = new Map<string, Map<string, number>>();
  for (const change of changes) {
    const from = change.from.filter((list) => list !== change.to);
    const rewrite = change.from.length === 1 && change.from[0] === change.to;
    const phrase =
      change.to === "absent"
        ? `remove N from ${from.join("/")}`
        : !from.length
          ? `${rewrite ? "rewrite N in" : "add N to"} ${change.to}`
          : `move N from ${from.join("/")} to ${change.to}`;

    const counts = groups.get(change.group) ?? new Map<string, number>();
    counts.set(phrase, (counts.get(phrase) ?? 0) + 1);
    groups.set(change.group, counts);
  }

  return [...groups].map(([group, counts]) => ({
    group,
    summary: [...counts].map(([phrase, count]) => phrase.replace(" N ", ` ${count} `)).join(", "),
  }));
}

export type DriftCategory = "add" | "update" | "remove";

export function driftCategory(changes: readonly Change[]): DriftCategory {
  if (changes.some((change) => change.to === "absent")) return "remove";
  return changes.every((change) => !change.from.length) ? "add" : "update";
}

export function withOverrides(levels: Levels, overrides: Readonly<Record<string, Level>>): Levels {
  return { global: levels.global, groups: { ...levels.groups, ...overrides } };
}

export function declinedLevel(rules: RulesInput, group: string, changes: readonly Change[]): Level {
  const held =
    driftCategory(changes) === "update"
      ? changes.find(({ from }) => from.length)?.from[0]
      : undefined;

  if (!held) return "off";

  const result = reconcileRules({
    ...rules,
    levels: withOverrides(rules.levels, { [group]: held }),
  });

  return "refused" in result || result.changes.some((change) => change.group === group)
    ? "off"
    : held;
}

function blockedLines(notes: readonly Note[], rules: RulesInput, path: string): string[] {
  const groups = new Map<string, Set<string>>();
  for (const note of notes)
    if (note.kind === "blocks" && note.off)
      groups.set(note.off, (groups.get(note.off) ?? new Set()).add(`${note.list} ${note.text}`));

  return [...groups].map(([group, entries]) => {
    const own = Object.hasOwn(rules.levels.groups, group);
    const count = entries.size === 1 ? "1 entry in" : `${entries.size} entries in`;
    const verb = entries.size === 1 ? "blocks" : "block";
    return `note   ${group} is off (${own ? overrideKey(group) : "AGENT_RULES"}=off) and ${count} ${path} ${verb} ${rules.mode} mode; run renga install --advanced in a terminal with CI unset and ${own ? "set it under Customize" : "pick Deny or Ask"} to lift it`;
  });
}

export function fallbackSet(input: RulesInput, path: string, reason: string): string[] {
  const result = reconcileRules({ ...input, settings: {} });
  const entries: Record<List, string[]> = { deny: [], ask: [], allow: [] };
  if ("refused" in result) {
    for (const group of input.groups) {
      const { level, target } = placement(group, input);
      if (level !== "off" && target !== "absent")
        entries[target].push(
          ...group.entries.flatMap((entry) => expandEntry(entry, input.current, input.home)),
        );
    }
  } else
    for (const change of result.changes)
      if (change.to !== "absent") entries[change.to].push(change.text);

  const blocks = (["deny", "ask", "allow"] as const)
    .filter((list) => entries[list].length)
    .map(
      (list) =>
        `"${list}": [\n${entries[list].map((entry) => `  ${JSON.stringify(entry)}`).join(",\n")}\n]`,
    );

  return blocks.length
    ? [
        `Rule set for ${input.mode} mode, not written (${reason}). Add it to permissions in ${path} yourself:`,
        blocks.join(",\n"),
      ]
    : [];
}

export function planClaudeRules(
  input: ClaudeRulesInput & { levels?: Levels; release?: boolean; hooksDeclined?: HookTarget[] },
) {
  const groups = readRuleGroups(input.root);
  const parsed = parseLevels(input.config.content, groups);
  const conf = input.config.path || input.current.conf;
  const notes = configNotes(input);

  const paths = input.managedPaths ?? managedPaths;
  const warnings = managedRulesOnly(paths).map(
    (path) =>
      `warn   ${path} (allowManagedPermissionRulesOnly is true, user permission rules do not apply)`,
  );

  const file = readSettings(input.path);
  const guard = () =>
    !("refused" in file) &&
    commitGuardWired(
      file.data,
      input.home,
      join(input.root, "playbook/bin/renga"),
      paths,
      input.store,
    );

  const originalGuard = guard();
  const parsedHooks = declinedHooks(input.config.content);
  const hookNotes = parsedHooks.notes.map((note) => `note   ${conf}: ${note}`);
  const hooksInput = input.hooks && {
    ...input.hooks,
    declined: [
      ...parsedHooks.declined,
      ...(input.hooks.declined ?? []),
      ...(input.hooksDeclined ?? []),
    ],
  };

  const hookPlan = hooksInput
    ? planClaudeHooks("refused" in file ? undefined : file.data, hooksInput, input.path)
    : { changes: [], notices: [], output: [], wanted: [], refusal: undefined };

  const hooks = {
    ...hookPlan,
    notices: [...hookNotes, ...hookPlan.notices],
    output: [...hookNotes, ...hookPlan.output],
  };

  const hookFallback = (reason: string) =>
    hooksInput
      ? claudeHooksFallback(
          hooksInput,
          input.path,
          [...(hooks.refusal ? [hooks.refusal] : []), reason],
          hooks.wanted,
        )
      : [];

  const hookWarnings =
    hooks.changes.length &&
    !("refused" in file) &&
    (file.data.disableAllHooks === true ||
      managedWith(paths, ["allowManagedHooksOnly", "disableAllHooks"]).length)
      ? ["note   Claude hooks were written but do not run because settings disable user hooks"]
      : [];

  const rules: RulesInput = {
    groups,
    mode: input.mode,
    levels: input.levels ||
      (!input.config.invalid && parsed.levels) || { global: "deny", groups: {} },
    release: input.release,
    guard: guard(),
    settings: "refused" in file ? {} : file.data,
    home: input.home,
    current: input.current,
    formerCheckouts: input.formerCheckouts,
    defaults: {
      claude: join(input.home, ".claude"),
      agents: join(input.home, ".agents/skills"),
      conf: confIn(input.home),
      codex: join(input.home, ".codex"),
      checkout: input.current.checkout,
    },
  };

  const fallback = (reason: string, shown = notes, original = false): string[] => {
    const set = fallbackSet(
      original ? { ...rules, guard: originalGuard } : rules,
      input.path,
      reason,
    );

    return [...warnings, ...(set.length ? set : [`note   ${reason}`]), ...shown];
  };

  const refused = (reason: string, shown = notes) => ({
    kind: "fallback" as const,
    path: input.path,
    conf,
    lines: fallback(reason, shown),
    file,
    rules,
    changes: [] as Change[],
    hooks,
    hookWarnings,
    hookFallback,
    fallback,
  });

  if (input.config.invalid) return refused(`${conf} is invalid`);
  if (!input.levels && !parsed.levels)
    return refused(`${conf}: ${parsed.notes.at(-1) ?? "AGENT_RULES is unset"}`, notes.slice(0, -1));

  if ("refused" in file) return refused(`${input.path}: ${file.refused}`);

  const result = reconcileRules(rules);
  if ("refused" in result) return refused(`${input.path}: ${result.refused}`);

  return {
    kind: "plan" as const,
    path: input.path,
    conf,
    file,
    rules,
    ...result,
    warnings,
    configNotes: notes,
    fallback,
    hooks,
    hookWarnings,
    hookFallback,
  };
}

export function applyClaudeRules(
  input: ClaudeRulesInput & {
    levels?: Levels;
    release?: boolean;
    confirmed?: Change[];
    hooksDeclined?: HookTarget[];
  },
): string[] {
  const result = planClaudeRules(input);
  const failures = terminalFailures(input.env, input.stdin, input.stdout);
  const confirmed = (change: Change) =>
    !failures.length &&
    (input.confirmed ?? []).some((previewed) => isDeepStrictEqual(previewed, change));

  const applied = result.changes.filter(
    (change) => change.class !== "weakening" || confirmed(change),
  );

  const left = result.changes.filter((change) => !applied.includes(change));

  let refusal = "refused" in result.file ? result.file.refused : undefined;
  if (!("refused" in result.file) && (result.kind === "plan" || result.hooks.changes.length)) {
    applyRuleChanges(result.file.data, applied);
    const written = writeSettings(result.file, result.file.data);
    if (written.outcome === "refused") refusal = written.reason;
  }

  if (refusal)
    return [
      ...result.hooks.notices,
      ...result.hookFallback(refusal),
      ...(result.kind === "fallback" && "refused" in result.file
        ? result.lines
        : result.fallback(`${input.path}: ${refusal}`, undefined, true)),
    ];

  if (result.kind === "fallback")
    return [...result.hooks.output, ...result.hookWarnings, ...result.lines];

  const condition =
    input.confirmed !== undefined && !failures.length
      ? "the rule plan changed after the preview"
      : failures.join(" and ") || "not confirmed";

  return [
    ...result.hooks.output,
    ...result.hookWarnings,
    ...result.warnings,
    ...groupSummaries(applied).map(({ group, summary }) => `rules  ${group} ${summary}`),
    ...groupSummaries(left).map(
      ({ group, summary }) =>
        `left   ${group} ${summary} (weakening, ${condition}; edit ${input.path} by hand to apply it)`,
    ),
    ...result.notes.flatMap((note) =>
      note.kind === "dead-allow"
        ? `note   allow ${note.text} never applies, ${note.guardrail} from ${note.group} matches first`
        : note.off
          ? []
          : `note   ${note.list} ${note.text} blocks ${note.needs}, which ${input.mode} mode needs`,
    ),
    ...blockedLines(result.notes, result.rules, input.path),
    ...result.configNotes,
  ];
}
