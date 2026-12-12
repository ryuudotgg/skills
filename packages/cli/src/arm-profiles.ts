import { armTiers, lineages, type Lineage, type Roster, type Tier } from "./arms.ts";
import type { Facts, Role } from "./arm-facts.ts";

export const codexProfiles = {
  luna: { model: "gpt-6-luna", effort: "low" },
  terra: { model: "gpt-6.1-terra", effort: "medium" },
  sol: { model: "gpt-6.2-sol", effort: "high" },
  astra: { model: "gpt-6.2-astra", effort: "high" },
} as const satisfies Record<Tier, { model: string; effort: string }>;

const profiles = new Map<string, Tier>([
  ...armTiers.map((tier) => [codexProfiles[tier].model, tier] as const),
  ["claude-haiku-5-5", "luna"],
  ["claude-sonnet-5-5", "terra"],
  ["claude-opus-5-5", "sol"],
  ["claude-fable-5-2", "sol"],
  ["gemini-3.1-pro", "sol"],
]);

export function modelName(model: string | null) {
  const name = model?.split("/").at(-1) ?? "";
  return name
    .replace(/^(?:[a-z]+\.)?anthropic\.(claude-[a-z0-9.-]+)-v\d+(?::\d+)?$/, "$1")
    .replace(/^(claude-[a-z0-9.-]+)\[1m\]$/, "$1");
}

export function lineage(model: string | null): Lineage {
  const name = modelName(model);
  return (
    lineages.find((family) => name.startsWith(family + "-") && name.length > family.length + 1) ??
    "unknown"
  );
}

export const automaticProfiles = new Set([...profiles.keys()].map(lineage));

export function inactiveGrants(roster: Roster) {
  return Object.entries(roster.grants ?? {}).flatMap(([provider, families]) =>
    families
      .filter((family) => !automaticProfiles.has(family))
      .map(
        (family) =>
          `${provider}:${family} inactive, this version has no automatic profile for ${family}`,
      ),
  );
}

export function requestedTier(role: Role, facts: Facts): Tier {
  if (role === "explore") return "luna";
  if (role === "comments") return "terra";
  if (facts.critical) return "astra";
  if (role !== "implement" || facts.difficulty === "hard") return "sol";
  return facts.difficulty === "trivial" ? "luna" : "terra";
}

export function supportedTier(model: string, pin: Tier | undefined) {
  const name = modelName(model);
  if (pin && name === "glm-5.3") return "terra";
  return profiles.get(name) ?? (lineage(model) === "unknown" ? pin : undefined);
}
