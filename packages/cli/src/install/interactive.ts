import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  automaticFamilies,
  bareFamilies,
  lineages,
  parseRoster,
  providers,
  readOpencodeCatalog,
  rosterChange,
  rosterFrom,
  serializeRoster,
  tierTokens,
  type ModelFamily,
  type Provider,
  type OpencodeCatalog,
  type Roster,
} from "../arms.ts";
import { automaticProfiles, inactiveGrants } from "../arm-profiles.ts";
import { extensionVerdict, lines, type DeliveryConfig, type DeliveryMode } from "../delivery.ts";
import { levelsFor, overrideKey, readRuleGroups, type RuleGroup } from "../deny-set.ts";
import { JOIN_USAGE } from "../areas/hub.ts";
import {
  declinedLevel,
  driftCategory,
  parseLevels,
  withOverrides,
  type DriftCategory,
  type planClaudeRules,
} from "./claude-rules.ts";
import { handEdits, type CodexChange, type planCodexRules } from "./codex-rules.ts";
import type { OpenCodeChange, planOpenCodeRules } from "./opencode-rules.ts";
import type { Choices } from "./install.ts";
import { hubTarget, HubTargetError, inviteOf, type HubSetup } from "./hub.ts";
import type { Network } from "../hub/network.ts";
import { readTailnet, type Tailnet } from "../hub/tailscale.ts";
import { hubPeers, newHubUrl, NO_TAILSCALE } from "./hub-tailscale.ts";
import type { Change, Level, Levels, RulesChoice } from "./rules.ts";
import type { HookChange } from "./hooks-file.ts";
import { hookSummary } from "./claude-hooks.ts";
import type { HookTarget } from "./hook-table.ts";
import { autoUpdateChange, readAutoUpdate, type AutoUpdate } from "../update/auto-update.ts";
import { isDeepStrictEqual, styleText } from "node:util";

type RulesPreview = (
  mode: DeliveryMode,
  choice: RulesChoice,
) => {
  claude?: ReturnType<typeof planClaudeRules>;
  codex?: ReturnType<typeof planCodexRules>;
  opencode?: ReturnType<typeof planOpenCodeRules>;
};

function previewed(preview: ReturnType<RulesPreview>) {
  return {
    claude: preview.claude?.kind === "plan" ? preview.claude.changes : [],
    codex: preview.codex?.kind === "plan" ? preview.codex.changes : [],
    opencode: preview.opencode?.kind === "plan" ? preview.opencode.changes : [],
  };
}

const cliPackage = resolve(import.meta.dir, "../..");
const repo = resolve(cliPackage, "../..");
const clackModules = ["prompts", "core"].map((name) =>
  join(cliPackage, "node_modules/@clack", name),
);

export function promptsInstalled(): boolean {
  return clackModules.every((path) => existsSync(path));
}

type Clack = typeof import("@clack/prompts") &
  Pick<
    typeof import("@clack/core"),
    "GroupMultiSelectPrompt" | "MultiSelectPrompt" | "wrapTextWithPrefix"
  >;

export async function prompts(): Promise<Clack> {
  if (promptsInstalled()) {
    try {
      const [clack, core] = await Promise.all(
        clackModules.map((path) => import(Bun.resolveSync(path, repo))),
      );

      return {
        ...clack,
        GroupMultiSelectPrompt: core.GroupMultiSelectPrompt,
        MultiSelectPrompt: core.MultiSelectPrompt,
        wrapTextWithPrefix: core.wrapTextWithPrefix,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
    }
  }

  throw new Error(
    `renga install: the prompts need @clack, which is not installed in ${repo}; run ./install.sh there`,
  );
}

type RulesPlan = ReturnType<typeof planClaudeRules>;
export type DriftAnswer = {
  confirmed: Change[];
  overrides: Record<string, Level>;
  hooksDeclined: HookTarget[];
  hooksConfirmed: HookChange[];
};

type ReplanRules = (answer: DriftAnswer) => RulesPlan | undefined;

function byAgent(sections: readonly (readonly [string, readonly string[]])[]): string {
  return sections
    .flatMap(([name, lines]) => (lines.length ? [name, ...lines.map((line) => `  ${line}`)] : []))
    .join("\n");
}

export function ruleLabel(group: RuleGroup) {
  switch (group.id) {
    case "renga-conf":
      return "Edit Renga settings";

    case "renga-git-config":
      return "Change Renga settings for this project";

    case "renga-cli":
      return "Run Renga commands that do not publish";

    default:
      return group.label;
  }
}

function groupLabel(groups: readonly RuleGroup[], id: string) {
  const group = groups.find((group) => group.id === id);
  return group ? ruleLabel(group) : id;
}

const permission = {
  deny: "block",
  forbidden: "block",
  ask: "ask first",
  prompt: "ask first",
  allow: "allow without asking",
  off: "let me manage permissions",
  absent: "no rule",
  "deny-until-guard": "block until command checks are on",
};

function permissionChange(
  label: string,
  changes: readonly (Change | CodexChange | OpenCodeChange)[],
) {
  const effects = new Set<string>();
  for (const change of changes) {
    const from = Array.isArray(change.from)
      ? change.from
      : change.from === "absent"
        ? []
        : [change.from];

    if (change.group === handEdits) {
      effects.add("remove your edits");
      continue;
    }

    if (change.to === "absent") {
      for (const value of from)
        if (value === "deny" || value === "forbidden") effects.add("stop blocking");
        else if (value === "allow") effects.add("stop allowing automatically");
        else effects.add("stop asking");

      continue;
    }

    const before = from.map((value) => permission[value]).join(" and ");
    const after = permission[change.to];
    if (!before) effects.add(after);
    else if (before === after) effects.add(`refresh rule to ${before}`);
    else effects.add(`${after} instead of ${before}`);
  }

  const warning = changes.some((change) => change.class === "weakening")
    ? ", fewer restrictions"
    : "";

  return `${label} (${[...effects].join(", ")}${warning})`;
}

function claudePermissions(groups: readonly RuleGroup[], changes: readonly Change[]) {
  return [...Map.groupBy(changes, (change) => change.group)].map(([group, changes]) => ({
    group,
    changes,
    label: permissionChange(groupLabel(groups, group), changes),
  }));
}

type Choice = { value: string; label: string };

// clack's groupMultiselect echoes every ticked label on submit and has no option to change that.
async function checklist(clack: Clack, message: string, options: Record<string, Choice[]>) {
  const values = Object.values(options).flatMap((choices) => choices.map(({ value }) => value));
  const count = (ticked: number) =>
    `${ticked < values.length ? `${ticked} of ` : ""}${values.length} change${values.length === 1 ? "" : "s"}`;

  const answer = await new clack.GroupMultiSelectPrompt<Choice>({
    options,
    initialValues: values,
    required: false,
    selectableGroups: false,
    render() {
      const head = `${styleText("gray", clack.S_BAR)}\n${clack.wrapTextWithPrefix(
        process.stdout,
        message,
        `${clack.symbolBar(this.state)}  `,
        `${clack.symbol(this.state)}  `,
      )}\n`;

      const value = this.value ?? [];
      const done = `${styleText("gray", clack.S_BAR)}  `;
      if (this.state === "submit") return `${head}${done}${styleText("dim", count(value.length))}`;
      if (this.state === "cancel")
        return `${head}${done}${styleText(["strikethrough", "dim"], count(value.length))}\n${styleText("gray", clack.S_BAR)}`;

      const bar = `${styleText("cyan", clack.S_BAR)}  `;
      const footer = clack.formatInstructionFooter(clack.MULTISELECT_INSTRUCTIONS, true);
      const rows = clack.limitOptions({
        options: this.options,
        cursor: this.cursor,
        columnPadding: 3,
        rowPadding: head.split("\n").length + footer.length + 1,
        style: (option, active) => {
          if (option.group === true) return ` ${styleText("dim", option.label)}`;

          const box = value.includes(option.value)
            ? styleText("green", clack.S_CHECKBOX_SELECTED)
            : active
              ? styleText("cyan", clack.S_CHECKBOX_ACTIVE)
              : styleText("dim", clack.S_CHECKBOX_INACTIVE);

          return `  ${box} ${active ? option.label : styleText("dim", option.label)}`;
        },
      });

      return `${head}${bar}${rows.join(`\n${bar}`)}\n${footer.join("\n")}\n`;
    },
  }).prompt();

  return answer ?? [];
}

async function promptDrift(
  clack: Clack,
  plan: RulesPlan,
  changes: readonly Change[],
  cancels: boolean,
  replan: ReplanRules,
  hooks: readonly HookChange[] = plan.hooks.changes,
): Promise<DriftAnswer | undefined> {
  const byGroup = claudePermissions(plan.rules.groups, changes);
  const options: Record<DriftCategory, { value: string; label: string }[]> = {
    add: [],
    update: [],
    remove: [],
  };

  for (const { group, changes, label } of byGroup)
    options[driftCategory(changes)].push({ value: group, label });

  const byHook = Map.groupBy(hooks, (change) => change.target);
  for (const [target, changes] of byHook)
    options[changes.every((change) => change.kind === "add") ? "add" : "update"].push({
      value: `hook:${target}`,
      label: changes.map(hookSummary).join(", "),
    });

  const headings = { add: "Add", update: "Update", remove: "Remove" } as const;
  const heading = cancels
    ? "Changes to Claude Code (Esc cancels the whole install)"
    : "Claude Code settings changed during the install";

  const ticked = await checklist(
    clack,
    byGroup.length
      ? `${heading}\nPermission choices also apply to other selected agents.`
      : heading,
    Object.fromEntries(
      (["add", "update", "remove"] as const)
        .filter((category) => options[category].length)
        .map((category) => [headings[category], options[category]]),
    ),
  );

  if (clack.isCancel(ticked)) return undefined;

  const answer: DriftAnswer = {
    hooksDeclined: [...byHook.keys()].filter((target) => !ticked.includes(`hook:${target}`)),
    hooksConfirmed: hooks.filter((change) => ticked.includes(`hook:${change.target}`)),
    confirmed: changes.filter((change) => ticked.includes(change.group)),
    overrides: Object.fromEntries(
      byGroup
        .filter(({ group }) => !ticked.includes(group))
        .map(({ group, changes }) => [group, declinedLevel(plan.rules, group, changes)]),
    ),
  };

  if (answer.hooksDeclined.length) {
    const replanned = replan(answer);
    const rules = replanned?.kind === "plan" ? replanned.changes : [];
    if (!isDeepStrictEqual(rules, plan.changes))
      clack.note(
        claudePermissions(plan.rules.groups, rules)
          .map(({ label }) => label)
          .join("\n"),
        "Permissions with your checks turned off",
      );
  }

  return answer;
}

export async function confirmDrift(
  plan: RulesPlan,
  changes: readonly Change[],
  cancels: boolean,
  replan: ReplanRules,
  hooks: readonly HookChange[] = plan.hooks.changes,
): Promise<DriftAnswer | undefined> {
  return promptDrift(await prompts(), plan, changes, cancels, replan, hooks);
}

export async function confirmOpenCodeDrift(
  plan: Extract<ReturnType<typeof planOpenCodeRules>, { kind: "plan" }>,
  changes: OpenCodeChange[],
): Promise<OpenCodeChange[] | undefined> {
  const clack = await prompts();
  clack.note(
    changes
      .map((change) =>
        permissionChange(
          ruleLabel(plan.slots.find((slot) => slot.group.id === change.group)!.group),
          [change],
        ),
      )
      .join("\n"),
    "OpenCode permissions",
  );

  const answer = await clack.confirm({ message: "Apply these OpenCode changes?" });
  if (clack.isCancel(answer)) return undefined;

  return answer ? changes : [];
}

export async function confirmCodexDrift(
  root: string,
  changes: CodexChange[],
): Promise<CodexChange[] | undefined> {
  const groups = readRuleGroups(root);
  const clack = await prompts();
  clack.note(
    changes
      .map((change) => permissionChange(groupLabel(groups, change.group), [change]))
      .join("\n"),
    "Codex permissions",
  );

  const answer = await clack.confirm({ message: "Apply these Codex changes?" });
  if (clack.isCancel(answer)) return undefined;

  return answer ? changes : [];
}

async function promptRules(
  clack: Clack,
  groups: RuleGroup[],
  config: DeliveryConfig,
  mode: DeliveryMode,
  preview: RulesPreview,
  arms: Roster | undefined,
  autoUpdate: AutoUpdate,
): Promise<
  | Pick<Choices, "rules" | "confirmed" | "codexConfirmed" | "opencodeConfirmed" | "hooksConfirmed">
  | undefined
> {
  const saved = parseLevels(config.content, groups).levels;
  const previous = lines(config.content).filter((line) => /^AGENT_RULES_.*=/.test(line));
  const initial = previous.length ? "customize" : (saved?.global ?? "deny");

  const selected = await clack.select<Levels["global"] | "customize">({
    message: "How should agents handle risky actions? (Esc cancels the whole install)",
    initialValue: initial,
    options: [
      { value: "deny", label: "Block risky actions" },
      {
        value: "ask",
        label: "Ask me first",
        hint: "even when other prompts are off. Block if no one can answer",
      },
      { value: "customize", label: "Customize" },
      { value: "off", label: "Let me manage permissions" },
    ],
  });

  if (clack.isCancel(selected)) return undefined;

  const rules: RulesChoice = { levels: { global: "deny", groups: {} }, release: false };
  if (selected === "customize") {
    const global = await clack.select<Levels["global"]>({
      message: "What should agents do by default?",
      initialValue: saved?.global ?? "deny",
      options: [
        { value: "deny", label: "Block risky actions" },
        { value: "ask", label: "Ask me first" },
        { value: "off", label: "Let me manage permissions" },
      ],
    });

    if (clack.isCancel(global)) return undefined;

    const overrides: Record<string, Level> = {};
    for (const group of groups) {
      if (group.kind === "retired") continue;

      const base = group.kind === "allow" && global !== "off" ? "allow" : global;
      const level = await clack.select<Level>({
        message: ruleLabel(group),
        initialValue: saved?.groups[group.id] ?? base,
        options: levelsFor(group.kind).map((value) => ({
          value,
          label: permission[value],
          hint: `usual setting is ${permission[group.cells[mode]]}`,
        })),
      });

      if (clack.isCancel(level)) return undefined;
      if (level !== base || Object.hasOwn(saved?.groups ?? {}, group.id))
        overrides[group.id] = level;
    }

    rules.levels = { global, groups: overrides };
  } else rules.levels = { global: selected, groups: {} };

  if (selected === "off") {
    const removal = previewed(preview(mode, { ...rules, release: true }));
    removal.codex = removal.codex.filter((change) => change.from !== "absent");
    removal.opencode = removal.opencode.filter((change) => change.from !== "absent");
    if (removal.claude.length || removal.codex.length || removal.opencode.length) {
      const apps = [
        ...(removal.claude.length ? ["Claude Code"] : []),
        ...(removal.codex.length ? ["Codex"] : []),
        ...(removal.opencode.length ? ["OpenCode"] : []),
      ];

      const action = await clack.select({
        message: `Renga permissions in ${new Intl.ListFormat("en-GB").format(apps)}`,
        initialValue: "leave",
        options: [
          { value: "remove", label: "Remove the rules Renga added" },
          { value: "leave", label: "Keep the current rules" },
        ],
      });

      if (clack.isCancel(action)) return undefined;

      rules.release = action === "remove";
    }
  }

  const result = preview(mode, rules);
  const changes = previewed(result);
  const overrides = Object.entries(rules.levels.groups).map(
    ([id, level]) => `${overrideKey(id)}=${level}`,
  );

  const cleared = [...new Set(previous.map((line) => line.slice(0, line.indexOf("="))))].filter(
    (key) => !overrides.some((line) => line.startsWith(`${key}=`)),
  );

  const dropsOverride = previous.some(
    (line, index) => !overrides.includes(line) || previous.indexOf(line) !== index,
  );

  const armsChanged = arms && rosterChange(config.content, arms) !== undefined;
  const updateChanged = autoUpdateChange(config.content, autoUpdate) !== undefined;
  const label = (id: string) => groupLabel(groups, id);
  const settings = [
    `Default for risky actions (${permission[rules.levels.global]})`,
    ...Object.entries(rules.levels.groups).map(
      ([id, level]) => `${label(id)} (${permission[level]})`,
    ),
    ...cleared.map((key) => {
      const group = groups.find(({ id }) => overrideKey(id) === key);
      return `Reset ${group ? ruleLabel(group) : key}`;
    }),
    ...(armsChanged ? [helpers(arms)] : []),
    ...(updateChanged ? [updates[autoUpdate]] : []),
  ];

  const claude = result.claude;
  const promptable = claude
    ? changes.claude.filter(
        (change) => claude.rules.groups.find(({ id }) => id === change.group)?.kind !== "retired",
      )
    : changes.claude;

  if (
    !promptable.length &&
    !claude?.hooks.changes.length &&
    !changes.codex.length &&
    !changes.opencode.length &&
    !dropsOverride &&
    !armsChanged &&
    !updateChanged
  )
    return { rules };

  const others = [
    [
      "Codex permissions",
      changes.codex.map((change) => permissionChange(label(change.group), [change])),
    ],
    [
      "OpenCode permissions",
      changes.opencode.map((change) => permissionChange(label(change.group), [change])),
    ],
    ["Renga settings", settings],
  ] as const;

  const codexConfirmed = (declined: Readonly<Record<string, Level>> = {}) =>
    result.codex?.kind === "plan"
      ? changes.codex.filter((change) => !Object.hasOwn(declined, change.group))
      : undefined;

  const opencodeConfirmed = (declined: Readonly<Record<string, Level>> = {}) =>
    result.opencode?.kind === "plan"
      ? changes.opencode.filter((change) => !Object.hasOwn(declined, change.group))
      : undefined;

  if (claude && (promptable.length || claude.hooks.changes.length) && !rules.release) {
    const saved = lines(config.content).filter((line) => /^AGENT_RULES(?:_.*)?=/.test(line));
    if (
      changes.codex.length ||
      changes.opencode.length ||
      dropsOverride ||
      armsChanged ||
      updateChanged ||
      saved.join("\n") !== [`AGENT_RULES=${rules.levels.global}`, ...overrides].join("\n")
    )
      clack.note(byAgent(others), "Changes");

    const answer = await promptDrift(
      clack,
      claude,
      promptable,
      true,
      (answer) =>
        preview(mode, {
          ...rules,
          levels: withOverrides(rules.levels, answer.overrides),
          hooksDeclined: answer.hooksDeclined,
        }).claude,
    );

    if (!answer) return undefined;

    rules.levels = withOverrides(rules.levels, answer.overrides);
    rules.hooksDeclined = answer.hooksDeclined;
    return {
      rules,
      hooksConfirmed: answer.hooksConfirmed,
      confirmed: answer.confirmed,
      codexConfirmed: codexConfirmed(answer.overrides),
      opencodeConfirmed: opencodeConfirmed(answer.overrides),
    };
  }

  const summaries = claudePermissions(groups, promptable).map(({ label }) => label);
  clack.note(
    byAgent([
      ["Claude Code", [...summaries, ...(claude?.hooks.changes.map(hookSummary) ?? [])]],
      ...others,
    ]),
    "Changes",
  );

  const confirmed = await clack.confirm({ message: "Apply these changes?" });
  if (clack.isCancel(confirmed) || !confirmed) return undefined;

  return {
    rules,
    hooksConfirmed: claude?.hooks.changes,
    confirmed: claude ? changes.claude : undefined,
    codexConfirmed: codexConfirmed(),
    opencodeConfirmed: opencodeConfirmed(),
  };
}

const providerNames = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

async function promptPins(clack: Clack, saved: Roster) {
  let catalog: OpencodeCatalog;
  try {
    catalog = await readOpencodeCatalog(process.env);
  } catch (error) {
    clack.log.error(`${(error as Error).message}. Installation cancelled, no pins changed.`);
    return undefined;
  }

  const pins: Roster["opencode"] = {};
  for (const tier of ["sol", "terra", "luna", "astra"] as const) {
    const previous = saved.opencode[tier];
    const options = [
      ...(tier === "sol"
        ? []
        : [
            {
              value: "",
              label:
                tier === "astra"
                  ? "none"
                  : `none, ${tier === "luna" && pins.terra ? "terra" : "sol"} serves it`,
            },
          ]),
      ...catalog.map(({ model }) => ({ value: model, label: model })),
    ];

    if (previous && !catalog.some(({ model }) => model === previous.model))
      options.push({ value: previous.model, label: `${previous.model} (saved, unavailable)` });

    const model = await clack.select({
      message: `OpenCode ${tier} model`,
      options,
      initialValue: previous?.model ?? options[0]!.value,
    });

    if (clack.isCancel(model)) return undefined;
    if (!model) continue;

    const entry = catalog.find((entry) => entry.model === model);
    if (!entry && previous) {
      pins[tier] = previous;
      continue;
    }

    const variants = entry?.variants ?? [];
    const savedVariant = previous?.model === model ? previous.variant : undefined;
    const missing = savedVariant && !variants.includes(savedVariant);

    const variant =
      variants.length || missing
        ? await clack.select({
            message: `OpenCode ${tier} variant`,
            options: [
              ...variants.map((value) => ({ value, label: value })),
              ...(missing
                ? [{ value: savedVariant, label: `${savedVariant} (saved, unavailable)` }]
                : []),
              { value: "", label: "No variant pin" },
            ],
            initialValue: savedVariant ?? "",
          })
        : undefined;

    if (clack.isCancel(variant)) return undefined;

    pins[tier] = { model, ...(variant ? { variant } : {}) };
  }

  return pins;
}

function helpers(roster: Roster) {
  const selected = providers.flatMap((provider) => {
    const families = automaticFamilies(roster, provider);
    return families.length ? [`${providerNames[provider]} (${families.join(", ")})`] : [];
  });

  if (roster.opencode.sol) selected.push(`OpenCode pinned (${tierTokens(roster).join(" ")})`);
  return selected.length
    ? `Share tasks with ${selected.join(", ")}`
    : "Keep tasks with the current agent";
}

async function promptArms(
  clack: Clack,
  config: DeliveryConfig,
): Promise<Pick<Choices, "arms"> | undefined> {
  const { roster: saved, notes } = rosterFrom(config);
  for (const note of notes) clack.log.warn(note);

  const initialValues = providers.filter(
    (name) => automaticFamilies(saved, name).length || (name === "opencode" && saved.opencode.sol),
  );

  const selected = await clack.multiselect<Provider>({
    message: "Which agents can help with tasks?",
    options: providers.map((value) => ({
      value,
      label: providerNames[value],
      hint: value === "antigravity" ? "T3 only" : undefined,
    })),
    initialValues,
    required: false,
  });

  if (clack.isCancel(selected)) return undefined;

  const tokens: string[] = [];

  let pinned: Roster["opencode"] = {};
  for (const provider of selected) {
    if (provider === "opencode") {
      const mode = await clack.select({
        message: "OpenCode selection",
        options: [
          ...(saved.opencode.sol
            ? [{ value: "keep", label: `Keep pins (${tierTokens(saved).join(" ")})` }]
            : []),
          { value: "auto", label: "Automatic by family" },
          {
            value: "pin",
            label: "Pick pins from the local catalog",
            disabled: !Bun.which("opencode", { PATH: process.env.PATH ?? "" }),
            hint: "requires the OpenCode CLI",
          },
        ],
      });

      if (clack.isCancel(mode)) return undefined;

      if (mode !== "auto") {
        const pins = mode === "keep" ? saved.opencode : await promptPins(clack, saved);
        if (!pins) return undefined;

        pinned = pins;
        tokens.push(serializeRoster({ families: ["opencode"], opencode: pins }));
        continue;
      }
    }

    const previous = automaticFamilies(saved, provider);
    const bare = provider === "claude" || provider === "codex" ? bareFamilies[provider] : undefined;
    const families = await clack.multiselect<ModelFamily>({
      message: `Models available through ${providerNames[provider]}`,
      options: lineages
        .filter((value) => automaticProfiles.has(value) || previous.includes(value))
        .map((value) => ({
          value,
          label: automaticProfiles.has(value) ? value : `${value} (inactive)`,
        })),
      initialValues: previous.length || !bare ? previous : [bare],
      required: true,
    });

    if (clack.isCancel(families)) return undefined;

    const shorthand = !saved.grants?.[provider] && families.length === 1 && families[0] === bare;
    tokens.push(shorthand ? provider : `${provider}:${families.join(",")}`);
  }

  const { roster, notes: errors } = parseRoster(tokens.join(" "));
  if (tokens.length && (errors.length || !isDeepStrictEqual(roster.opencode, pinned))) {
    clack.log.error("Cannot save these choices in ARMS_ROSTER. Installation cancelled.");
    return undefined;
  }

  clack.note(helpers(roster), "Your choices");

  for (const note of inactiveGrants(roster)) clack.log.warn(note);

  if (serializeRoster(roster) === serializeRoster(saved)) return {};
  if (notes.length > config.notes.length)
    clack.log.warn("Saving these choices replaces all previous roster entries.");

  return { arms: roster };
}

async function askHub(clack: Clack): Promise<HubSetup | "later" | undefined> {
  const kind = await clack.select<"join" | "new" | "later">({
    message: "Join a hub or start one",
    options: [
      {
        value: "join",
        label: "Join an existing hub",
        hint: "with an invite from an enrolled machine",
      },
      { value: "new", label: "Start a new hub" },
      { value: "later", label: "Set it up later", hint: "with --hub-url or another run" },
    ],
  });

  if (clack.isCancel(kind)) return undefined;
  if (kind === "later") return kind;

  let network: Network;
  let tailnet: Tailnet | undefined;
  for (;;) {
    const picked = await clack.select<Network>({
      message: "Network mode",
      options: [
        { value: "public", label: "public", hint: "HTTPS through a proxy you run" },
        { value: "tailscale", label: "tailscale", hint: "HTTPS on your tailnet through a sidecar" },
        { value: "local", label: "local", hint: "http on a private address" },
      ],
    });

    if (clack.isCancel(picked)) return undefined;

    tailnet = picked === "tailscale" ? await readTailnet(process.env) : undefined;
    if (tailnet?.kind !== "missing") {
      network = picked;
      break;
    }

    clack.log.error(NO_TAILSCALE);
  }

  const problem = (check: () => unknown) => {
    try {
      check();
    } catch (error) {
      if (error instanceof HubTargetError) return error.message;
      throw error;
    }
  };

  if (kind === "join" && tailnet?.kind === "down")
    clack.log.info("tailscale is not connected, so no hub on your tailnet is offered");

  if (kind === "join" && tailnet?.kind === "unknown")
    clack.log.info(
      `tailscale status could not be read (${tailnet.reason}), so no hub on your tailnet is offered`,
    );

  const peers = kind === "join" && tailnet ? hubPeers(tailnet) : [];
  const offered = peers.length
    ? await clack.select<string>({
        message: "Hub on your tailnet",
        options: [
          ...peers.map((peer) => ({
            value: peer.url,
            label: peer.url,
            ...(peer.online ? {} : { hint: "offline" }),
          })),
          { value: "", label: "Another URL" },
        ],
      })
    : "";

  if (clack.isCancel(offered)) return undefined;

  const url =
    offered ||
    (await clack.text({
      message:
        network === "tailscale"
          ? "Hub URL, the sidecar's MagicDNS name on your tailnet"
          : "Hub URL",
      placeholder: {
        public: "https://hub.example.net",
        tailscale: "https://renga.your-tailnet.ts.net",
        local: "http://192.168.1.10:8080",
      }[network],
      initialValue: kind === "new" && tailnet ? newHubUrl(tailnet) : undefined,
      validate: (value) => problem(() => hubTarget(value ?? "", network)),
    }));

  if (clack.isCancel(url)) return undefined;

  const target = hubTarget(url, network);
  if (kind === "new") return { kind, target };

  const line = await clack.text({
    message: "Invite line, from renga hub invite on an enrolled machine",
    placeholder: JOIN_USAGE,
    validate: (value) => problem(() => inviteOf(value ?? "", target)),
  });

  if (clack.isCancel(line)) return undefined;

  return { kind, target, invite: inviteOf(line, target) };
}

export async function promptHub(): Promise<HubSetup | "later" | undefined> {
  return askHub(await prompts());
}

const updates = {
  off: "Never check for updates",
  notify: "Check daily and tell me when an update is ready",
  on: "Install updates and run new code automatically without asking",
};

export async function promptChoices(
  root: string,
  config: DeliveryConfig,
  preview?: RulesPreview,
  hubConfigured = false,
): Promise<Choices | undefined> {
  const clack = await prompts();
  const mode = await clack.select<DeliveryMode>({
    message: "Who should publish your changes?",
    initialValue: config.mode,
    options: [
      { value: "hands-off", label: "I will commit and publish changes myself" },
      { value: "prs", label: "Let agents commit, push and open pull requests" },
    ],
  });

  if (clack.isCancel(mode)) return undefined;

  const saved = readAutoUpdate(config.content);
  const autoUpdate = await clack.select<AutoUpdate>({
    message: "How should Renga handle updates?",
    initialValue: saved.kind === "set" ? saved.value : "notify",
    options: (["off", "notify", "on"] as const).map((value) => ({ value, label: updates[value] })),
  });

  if (clack.isCancel(autoUpdate)) return undefined;

  const options = readdirSync(root)
    .filter((name) => {
      const requires = extensionVerdict(join(root, name, "SKILL.md"));
      return requires === "none" || (requires === "prs" && mode === "prs");
    })
    .sort();

  const selected = options.length
    ? await clack.multiselect<string>({
        message: "Which extras do you want?",
        options: options.map((name) => ({ value: name, label: name })),
        initialValues: config.names.filter((name) => options.includes(name)),
        required: false,
      })
    : [];

  if (clack.isCancel(selected)) return undefined;

  const asked = selected.includes("hub") && !hubConfigured ? await askHub(clack) : "later";
  if (!asked) return undefined;

  const hub = asked === "later" ? undefined : asked;

  const delegation = await promptArms(clack, config);
  if (!delegation) return undefined;

  const { arms } = delegation;
  if (arms && !preview) {
    const confirmed = await clack.confirm({ message: "Save these choices?" });
    if (clack.isCancel(confirmed) || !confirmed) return undefined;
  }

  const rules = preview
    ? await promptRules(clack, readRuleGroups(root), config, mode, preview, arms, autoUpdate)
    : {};

  if (!rules) return undefined;

  return {
    ...rules,
    arms,
    autoUpdate,
    hub,
    with: [...(mode === "prs" ? ["prs"] : []), ...selected],
    without: [
      ...(mode === "hands-off" ? ["prs"] : []),
      ...config.names.filter((name) => name !== "prs" && !selected.includes(name)),
    ],
  };
}
