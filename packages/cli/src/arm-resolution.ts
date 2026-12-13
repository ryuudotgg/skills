import {
  armTiers,
  armsFrom,
  automaticFamilies,
  providers,
  type Lineage,
  type OpencodeModel,
  type Roster,
  type Tier,
} from "./arms.ts";
import type { Candidate, Facts, Identity, Role, Route } from "./arm-facts.ts";
import { codexProfiles, lineage, modelName, requestedTier, supportedTier } from "./arm-profiles.ts";
import { delegateMode, t3Launch, t3Restriction, type T3Launch } from "./arms-t3.ts";
import { unsupportedCli } from "./arm-launch.ts";
import { readDeliveryConfig } from "./delivery.ts";
import { fastModesFrom } from "./fast-mode.ts";
import { codePointOrder } from "./hooks/text.ts";

export function readRouting(env: NodeJS.ProcessEnv) {
  const config = readDeliveryConfig(env);
  const settings = armsFrom(config);

  const fast = fastModesFrom(config);
  return { ...settings, fast: fast.modes, notes: [...new Set([...settings.notes, ...fast.notes])] };
}

type Settings = ReturnType<typeof readRouting>;
type Options = Record<string, string | boolean>;
export type Choice = {
  mode: ReturnType<typeof delegateMode>;
  target: Route & { model: string };
  family: Lineage;
  effort: string;
  options: Options;
  tier: Tier;
};

type Exclusion = { route: Route; reason: string };
type Decision = {
  launch?: T3Launch | null;
  role: Role;
  reason: string;
  excluded: Exclusion[];
  options: Options;
} & (
  | {
      target: Choice["target"];
      family: Lineage;
      effort: string;
      independence: "other-family" | "same-family" | "unknown";
    }
  | { target: null; family: "unknown"; effort: null; independence: "none" }
);

function provider(identity: Identity) {
  return identity.provider === "claudeAgent" ? "claude" : identity.provider;
}

function routeOf({ provider, instance, model, transport }: Route): Route {
  return { provider, instance, model, transport };
}

function sameRoute(a: Route, b: Route) {
  return (
    provider(a) === provider(b) &&
    a.instance === b.instance &&
    a.model === b.model &&
    a.transport === b.transport
  );
}

function blocked(role: Role, facts: Facts, c: Candidate) {
  if (!c.enabled) return "disabled provider";
  if (!c.child) return "cannot start a child";
  if (!c.fresh) return "no fresh context";
  if (!c.checkout) return "checkout unavailable";
  if (c.access !== (role === "implement" ? "scoped-write" : "read")) return "wrong access for role";
  if (provider(c) === "opencode" && c.enforcement !== "permissions")
    return "OpenCode permissions unavailable";

  if (facts.host === "t3") {
    const restriction = t3Restriction(facts, c);
    if (restriction) return restriction;
  }

  const runtime = c.transport === "delegate_task" ? delegateMode(facts, c) : facts.runtime;
  if (!c.runtimeModes.includes(runtime) || !c.interactionModes.includes(facts.interaction))
    return "unsupported runtime or interaction mode";

  if (facts.unavailable.some((route) => sameRoute(route, c))) return "route unavailable";

  const same = facts.lead
    ? provider(c) === provider(facts.lead) && c.instance === facts.lead.instance
    : provider(c) === facts.host;

  if (c.transport === "native" && facts.host === "t3" && !facts.lead)
    return "unverified native provider";

  if (c.transport === "native" && !same) return "native child requires the lead provider";
  if (c.transport === "delegate_task" && facts.host !== "t3") return "delegation requires T3";
  if (facts.host === "t3" && c.transport === "cli") return "T3 cannot launch a CLI";
  if (c.transport === "delegate_task" && !same && !c.crossProvider)
    return "cannot delegate across providers";

  if (provider(c) === "antigravity" && facts.host !== "t3") return "Antigravity requires T3";
  if (c.transport === "cli" && provider(c) === "codex" && c.enforcement !== "sandbox")
    return "Codex CLI requires a sandbox";

  if (c.transport === "cli") return unsupportedCli(c);
  return undefined;
}

function mappedTier(roster: Roster, requested: Tier) {
  const tiers =
    requested === "astra"
      ? (["astra", "sol"] as const)
      : armTiers.slice(armTiers.indexOf(requested));

  return tiers.find((tier) => roster.opencode[tier]);
}

function permitted(roster: Roster, name: string, family: Lineage) {
  const key = providers.find((provider) => provider === name);
  return (
    key !== undefined && family !== "unknown" && automaticFamilies(roster, key).includes(family)
  );
}

function launchOptions(
  c: Candidate,
  effort: string,
  pin: OpencodeModel | undefined,
  fast: Settings["fast"],
): Options | string {
  const options: Options = {};
  const keys = pin?.variant
    ? ["variant"]
    : ["reasoningEffort", "effort", "model_reasoning_effort", "thinkingLevel"];

  if (!pin?.variant && provider(c) === "opencode") keys.push("variant");

  const key = keys.find((key) => c.options[key]?.includes(effort));
  if (!key) return "required effort or variant unavailable";

  options[key] = effort;

  if (c.transport === "cli" && provider(c) === "claude" && fast.claude)
    return "Claude CLI cannot pin fast mode";

  if (c.options.fastMode) {
    const on = provider(c) === "claude" && fast.claude;
    if (!c.options.fastMode.includes(on)) return "fast mode setting unavailable";
    options.fastMode = on;
  }

  if (c.options.serviceTier) {
    const tier = provider(c) === "codex" && fast.codex ? "priority" : "default";
    if (!c.options.serviceTier.includes(tier)) return "service tier unavailable";
    options.serviceTier = tier;
  }

  return options;
}

function qualify(
  role: Role,
  facts: Facts,
  c: Candidate,
  settings: Settings,
  requested: Tier,
): Choice | string {
  const reason = blocked(role, facts, c);
  if (reason) return reason;
  if (!c.model) return "unverified model";

  const name = provider(c);
  const { roster, implementation } = settings;
  if (role === "implement" && implementation === null)
    return "configured writer unavailable, the lead writes the code";

  if (role === "implement" && implementation !== "lead" && name !== implementation)
    return "different implementation provider";

  const family = lineage(c.model);
  const mapped = name === "opencode" ? mappedTier(roster, requested) : undefined;
  const pin = mapped && roster.opencode[mapped];
  if (pin ? pin.model !== c.model : !permitted(roster, name, family))
    return pin ? "required model pin does not match" : "no roster grant";

  const tier = supportedTier(c.model, mapped);
  if (!tier) return "unsupported model profile";
  if (tier === "astra" && requested !== "astra") return "Astra requires critical work";

  const floor = requested === "astra" ? "sol" : requested;
  if (armTiers.indexOf(tier) < armTiers.indexOf(floor)) return "below role quality floor";

  const effort = pin?.variant ?? codexProfiles[tier].effort;
  if (
    pin?.variant &&
    !["low", "medium", "high", "xhigh", "max"].slice(armTiers.indexOf(floor)).includes(effort)
  )
    return "pin below required effort or unverified";

  const options = launchOptions(c, effort, pin, settings.fast);
  if (typeof options === "string") return options;
  if (facts.host === "t3" && c.transport === "native" && name === "claude") {
    if (effort !== "high" || options.effort !== effort)
      return "native Claude Agent requires high effort";

    if (c.options.subagent_type) {
      const [agent, ...others] = c.options.subagent_type;
      if (others.length || (agent !== "playbook-agent" && agent !== "general-purpose"))
        return "unverified native Claude agent";

      options.subagent_type = agent;
    }
  }

  return {
    target: { ...routeOf(c), model: c.model },
    family,
    effort,
    options,
    tier,
    mode: delegateMode(facts, c),
  };
}

type Ranking = {
  role: Role;
  authors: Identity[];
  lead: Identity | null;
  selected: Route[];
  requested: Tier;
};

function rank(choice: Choice, { role, authors, lead, selected, requested }: Ranking) {
  const { family, target, tier } = choice;
  const outside =
    family !== "unknown" && !authors.some((author) => lineage(author.model) === family);

  const model = modelName(target.model);
  const scoped = role === "explore" || role === "comments" || role === "implement";
  const distance = Math.abs(armTiers.indexOf(tier) - armTiers.indexOf(requested));
  return [
    scoped ? distance : 0,
    Number(family === "unknown" || selected.some((seat) => lineage(seat.model) === family)),
    Number(selected.some((seat) => modelName(seat.model) === model)),
    Number(family === "unknown"),
    Number(!outside),
    Number(outside && authors.some((author) => provider(author) === provider(target))),
    Number(!outside && authors.some((author) => modelName(author.model) === model)),
    Number(lead && lineage(lead.model) === family),
    scoped ? 0 : distance,
    family === "claude" ? 0 : family === "gpt" ? 1 : 2,
    family,
    Number(model === "claude-fable-5-2"),
    model,
    target.instance,
    provider(target),
    Number(target.transport !== "native"),
    target.provider,
    target.model,
    target.transport,
    Number(choice.mode !== "auto"),
    JSON.stringify(choice.options),
  ];
}

function compare(a: (string | number)[], b: (string | number)[]) {
  for (const [index, left] of a.entries()) {
    const right = b[index]!;
    if (left !== right)
      return typeof left === "number" && typeof right === "number"
        ? left - right
        : codePointOrder(String(left), String(right));
  }

  return 0;
}

export function selectQualifiedArm(choices: Choice[], ranking: Ranking) {
  const ranked = choices.map((choice) => ({
    choice,
    order: rank(choice, ranking),
  }));

  return ranked.sort((a, b) => compare(a.order, b.order))[0]?.choice;
}

function noTarget(role: Role, facts: Facts, reason: string, excluded: Exclusion[]): Decision {
  return {
    role,
    ...(facts.host === "t3" ? { launch: null } : {}),
    target: null,
    family: "unknown",
    effort: null,
    options: {},
    reason: `no eligible child: ${reason}`,
    independence: "none",
    excluded,
  };
}

export function resolveArm(role: Role, facts: Facts, settings: Settings): Decision {
  if (role === "panel" && facts.selected.length >= 4)
    return noTarget(role, facts, "panel already has four seats", []);

  const requested = requestedTier(role, facts);

  const excluded: Exclusion[] = [];
  const choices: Choice[] = [];
  for (const candidate of facts.candidates) {
    const choice = qualify(role, facts, candidate, settings, requested);
    if (typeof choice === "string") excluded.push({ route: routeOf(candidate), reason: choice });
    else choices.push(choice);
  }

  excluded.sort((a, b) => codePointOrder(JSON.stringify(a), JSON.stringify(b)));

  const review = role === "review" || role === "second-review" || role === "panel";
  const authors = review && facts.writers.length ? facts.writers : facts.lead ? [facts.lead] : [];
  const selected = role === "panel" || role === "second-review" ? facts.selected : [];

  const best = selectQualifiedArm(choices, {
    role,
    authors,
    lead: facts.lead,
    selected,
    requested,
  });

  if (!best) {
    const reason = excluded.length
      ? [...new Set(excluded.map((item) => item.reason))].join(", ")
      : "empty catalog";

    const writer = role === "implement" && settings.implementation;
    const fallback =
      writer && writer !== "lead"
        ? `. Configured ${writer} writer unavailable. Preflight fallback: the lead writes code and tests only if no writer started and direct work is allowed. Report the decision before editing. Never retry a partial edit.`
        : "";

    return noTarget(role, facts, reason + fallback, excluded);
  }

  const { target, family, effort, options } = best;
  const unknown =
    family === "unknown" ||
    !authors.length ||
    authors.some((author) => lineage(author.model) === "unknown");

  const same = authors.some((author) => lineage(author.model) === family);
  const independence =
    same && family !== "unknown" ? "same-family" : unknown ? "unknown" : "other-family";

  const reasons = {
    unknown: "unresolved model lineage",
    "same-family": "fresh context in the same family",
    "other-family": "different model family",
  };

  let reason = reasons[independence];
  if (
    selected.length &&
    !selected.some((seat) => lineage(seat.model) === family) &&
    family !== "unknown"
  )
    reason += ", family absent from earlier seats";
  else if (
    selected.length &&
    !selected.some((seat) => modelName(seat.model) === modelName(target.model))
  )
    reason += ", distinct model for this seat";

  if (
    requested === "astra" &&
    best.tier === "sol" &&
    (family === "gpt" ||
      (provider(target) === "opencode" && mappedTier(settings.roster, requested) === "sol"))
  )
    reason += ", critical seat ran at sol";

  return {
    role,
    target,
    family,
    effort,
    options,
    reason,
    independence,
    excluded,
    ...(facts.host === "t3" ? { launch: t3Launch(best) } : {}),
  };
}
