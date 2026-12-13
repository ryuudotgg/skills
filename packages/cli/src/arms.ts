import {
  confValues,
  lines,
  readDeliveryConfig,
  setSingleValue,
  type DeliveryConfig,
} from "./delivery.ts";
import { describe, read } from "./read.ts";

export const armFamilies = ["claude", "codex", "opencode"] as const;
export const armTiers = ["luna", "terra", "sol", "astra"] as const;

export type Family = (typeof armFamilies)[number];
export type Tier = (typeof armTiers)[number];
export type OpencodeModel = { model: string; variant?: string };

export const lineages = ["claude", "gpt", "gemini", "glm"] as const;
export type ModelFamily = (typeof lineages)[number];
export type Lineage = ModelFamily | "unknown";
export const providers = [...armFamilies, "antigravity"] as const;
export type Provider = (typeof providers)[number];
export const bareFamilies = { claude: "claude", codex: "gpt" } as const;
export type Roster = {
  families: Family[];
  opencode: Partial<Record<Tier, OpencodeModel>>;
  grants?: Partial<Record<Provider, ModelFamily[]>>;
};

export type OpencodeCatalog = { model: string; variants: string[] }[];

export const implementers = ["lead", "codex", "opencode"] as const;

export type Implementer = (typeof implementers)[number];

export const rosterKey = "ARMS_ROSTER";
export const implementationKey = "ARMS_IMPLEMENTATION";
export const defaultRoster: Readonly<Roster> = { families: ["claude", "codex"], opencode: {} };
const catalogTimeout = 15_000;

function modelValue(model: OpencodeModel): string {
  return `${model.model}${model.variant === undefined ? "" : `#${model.variant}`}`;
}

export function tierTokens(roster: Roster): string[] {
  if (!roster.families.includes("opencode")) return [];

  return armTiers.flatMap((tier) => {
    const model = roster.opencode[tier];
    return model ? [`${tier}=${modelValue(model)}`] : [];
  });
}

export function automaticFamilies(roster: Roster, provider: Provider): ModelFamily[] {
  const grant = roster.grants?.[provider];
  if (grant) return grant;
  if (provider === "claude" || provider === "codex")
    return roster.families.includes(provider) ? [bareFamilies[provider]] : [];

  return [];
}

export function grantTokens(roster: Roster): string[] {
  return providers.flatMap((provider) => {
    const families = roster.grants?.[provider];
    return families ? [`${provider}:${families.join(",")}`] : [];
  });
}

export function serializeRoster(roster: Roster): string {
  return [
    ...armFamilies.filter((family) => roster.families.includes(family) && !roster.grants?.[family]),
    ...tierTokens(roster),
    ...grantTokens(roster),
  ].join(" ");
}

export function parseRoster(value: string): { roster: Roster; notes: string[] } {
  const roster: Roster = { families: [], opencode: {} };
  const notes: string[] = [];
  const automatic = new Map<Provider, ModelFamily[]>();

  let hasTier = false;
  for (const token of value.split(/\s+/).filter(Boolean)) {
    const provider = providers.find((name) => token.startsWith(name + ":"));
    if (provider) {
      const families = token.slice(provider.length + 1).split(",");
      const valid = lineages.filter((name) => families.includes(name));
      if (valid.length !== families.length) {
        notes.push(`${token} is not a valid family list for this version, skipped`);
        automatic.set(provider, []);
      } else if (automatic.has(provider)) {
        notes.push(`${provider} has repeated family lists, skipped`);
        automatic.set(provider, []);
      } else automatic.set(provider, valid);

      continue;
    }

    if (armFamilies.includes(token as Family)) {
      const family = token as Family;
      if (roster.families.includes(family)) notes.push(`${family} is repeated, skipped`);
      else roster.families.push(family);

      continue;
    }

    const separator = token.indexOf("=");
    const tier = (separator < 0 ? "" : token.slice(0, separator)) as Tier;
    if (armTiers.includes(tier)) hasTier = true;
    const picked = token.slice(separator + 1);

    const variantAt = picked.lastIndexOf("#");
    const model = variantAt < 0 ? picked : picked.slice(0, variantAt);
    const variant = variantAt < 0 ? undefined : picked.slice(variantAt + 1);
    const providerAt = model.indexOf("/");
    if (
      separator < 0 ||
      !armTiers.includes(tier) ||
      providerAt <= 0 ||
      providerAt === model.length - 1 ||
      model.includes("=") ||
      variant === ""
    ) {
      notes.push(`${token} is not an arm family or tier model, skipped`);
      continue;
    }

    if (roster.opencode[tier]) notes.push(`${tier} is repeated, skipped`);
    else roster.opencode[tier] = { model, ...(variant === undefined ? {} : { variant }) };
  }

  for (const [provider, families] of automatic)
    if (roster.families.some((name) => name === provider) || (provider === "opencode" && hasTier)) {
      notes.push(`${provider} has conflicting grants, skipped`);
      roster.families = roster.families.filter((name) => name !== provider);
      if (provider === "opencode") roster.opencode = {};
    } else if (families.length) {
      roster.grants ??= {};
      roster.grants[provider] = families;

      if (
        (provider === "codex" || provider === "claude") &&
        families.includes(bareFamilies[provider])
      )
        roster.families.push(provider);
    }

  if (!roster.families.includes("opencode")) {
    for (const tier of armTiers)
      if (roster.opencode[tier]) notes.push(`${tier} requires opencode, skipped`);

    roster.opencode = {};
  } else if (!roster.opencode.sol) {
    notes.push("opencode requires a sol model, skipped");
    roster.families = roster.families.filter((family) => family !== "opencode");
    roster.opencode = {};
  }

  if (!roster.families.length && !roster.grants) notes.push("no arm families selected");

  return { roster, notes };
}

export function parseImplementation(
  value: string,
  roster: Roster,
): { implementation: Implementer; notes: string[] } {
  if (!implementers.includes(value as Implementer))
    return {
      implementation: "lead",
      notes: [`${value || "an empty value"} is not lead, codex or opencode`],
    };

  const implementation = value as Implementer;
  if (
    implementation !== "lead" &&
    !roster.families.includes(implementation) &&
    !roster.grants?.[implementation]
  )
    return {
      implementation: "lead",
      notes: [`${implementation} is not in the roster`],
    };

  return { implementation, notes: [] };
}

function implementationFrom(config: DeliveryConfig, roster: Roster) {
  const values = confValues(lines(config.content), implementationKey);
  if (!values.length) return { implementation: "lead" as Implementer, notes: [] };

  const result = parseImplementation(values[0]!.trim(), roster);
  const implementation = result.notes.length ? null : result.implementation;
  result.notes = result.notes.map((note) => `${note}, the lead writes the code`);
  if (values.length > 1)
    result.notes.unshift(`${implementationKey} is set more than once, first row wins`);

  return { implementation, notes: result.notes.map((note) => `${config.path}: ${note}`) };
}

function rosterLines(content: string): string[] {
  return lines(content).filter((line) => line.startsWith(`${rosterKey}=`));
}

export function rosterFrom(config: DeliveryConfig) {
  const values = confValues(lines(config.content), rosterKey);
  if (!values.length)
    return {
      roster: structuredClone(defaultRoster) as Roster,
      saved: false,
      notes: [...config.notes],
    };

  const result = parseRoster(values[0]!);
  if (values.length > 1) result.notes.unshift(`${rosterKey} is set more than once, first row wins`);

  return {
    ...result,
    saved: true,
    notes: [...config.notes, ...result.notes.map((note) => `${config.path}: ${note}`)],
  };
}

export function rewriteRoster(content: string, roster: Roster): string {
  const value = serializeRoster(roster);
  if (!rosterLines(content).length && value === serializeRoster(defaultRoster)) return content;
  return setSingleValue(content, rosterKey, value);
}

export function rosterChange(content: string, roster: Roster): string[] | undefined {
  const rows = rosterLines(rewriteRoster(content, roster));
  return rows.join("\n") === rosterLines(content).join("\n") ? undefined : rows;
}

export function readArms(env: NodeJS.ProcessEnv) {
  return withoutSessionFacts(armsFrom(readDeliveryConfig(env)));
}

export function withoutSessionFacts({
  roster,
  implementation,
  notes,
}: ReturnType<typeof armsFrom>) {
  if (implementation && implementation !== "lead" && !roster.families.includes(implementation))
    return {
      roster,
      implementation: "lead" as const,
      notes: [...notes, `${implementation} needs session facts, the lead writes the code`],
    };

  return { roster, implementation: implementation ?? "lead", notes };
}

export function armsFrom(config: DeliveryConfig) {
  const { roster, notes } = rosterFrom(config);
  if (config.invalid && !config.content) roster.families = [];

  const implementation = implementationFrom(config, roster);
  return {
    roster,
    implementation: implementation.implementation,
    notes: [...notes, ...implementation.notes],
  };
}

export async function readOpencodeCatalog(env: NodeJS.ProcessEnv): Promise<OpencodeCatalog> {
  const executable = Bun.which("opencode", { PATH: env.PATH ?? "" });
  if (!executable) throw new Error("opencode is not on PATH");

  const run = async (args: string[]) => {
    const command = `opencode ${args.join(" ")}`;
    const result = await read([executable, ...args], { deadline: catalogTimeout, env });
    if (!result.ok) throw new Error(describe({ ...result.failure, read: command }));

    const reason = result.stderr.trim().split("\n")[0] || `exit ${result.code}`;
    if (result.code !== 0) throw new Error(`${command} failed: ${reason}`);

    return result.stdout;
  };

  const [listed, response] = await Promise.allSettled([
    run(["models"]),
    run(["api", "model.list"]),
  ]).then((settled) =>
    settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    }),
  );

  const models = lines(listed!)
    .map((line) => line.trim())
    .filter(Boolean);

  if (!models.length) throw new Error("opencode models returned no models");

  let data: unknown;
  try {
    data = JSON.parse(response!);
  } catch {
    throw new Error("opencode api model.list returned invalid JSON");
  }

  if (!data || typeof data !== "object" || !("data" in data) || !Array.isArray(data.data))
    throw new Error("opencode api model.list returned no data array");

  const variants = new Map<string, string[]>();
  for (const entry of data.data) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.providerID !== "string" ||
      typeof entry.id !== "string" ||
      (entry.variants !== undefined &&
        (!Array.isArray(entry.variants) ||
          !entry.variants.every(
            (variant: unknown) =>
              variant &&
              typeof variant === "object" &&
              "id" in variant &&
              typeof variant.id === "string",
          )))
    )
      throw new Error("opencode api model.list returned an invalid model");

    variants.set(
      `${entry.providerID}/${entry.id}`,
      (entry.variants ?? []).map((variant: { id: string }) => variant.id),
    );
  }

  return [...new Set(models)].map((model) => ({ model, variants: variants.get(model) ?? [] }));
}

export function validateRoster(
  roster: Roster,
  catalog: OpencodeCatalog,
  tiers: readonly Tier[] = armTiers,
): void {
  for (const tier of tiers) {
    const picked = roster.opencode[tier];
    if (!picked) continue;

    const model = catalog.find((entry) => entry.model === picked.model);
    if (!model) throw new Error(`OpenCode ${tier} model ${picked.model} is not in the catalog`);
    if (picked.variant !== undefined && !model.variants.includes(picked.variant))
      throw new Error(`OpenCode ${tier} variant ${modelValue(picked)} is not in the catalog`);
  }
}
