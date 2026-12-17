import { currentKey } from "../former.ts";
import { settingsUsage } from "../areas/round.ts";
import {
  confValues,
  deliveryFrom,
  isActiveReviewer,
  readDeliveryConfig,
  type DeliveryConfig,
} from "../delivery.ts";
import { implementationKey, rosterKey } from "../arms.ts";
import { digestKey } from "../audit/compare.ts";
import { fastModeKeys } from "../fast-mode.ts";
import { hookOverrideKey, hookTable } from "../install/hook-table.ts";
import { installKey } from "../install/environment.ts";
import { hubKeys } from "../hub/network.ts";
import { disposableKey } from "../plans/release.ts";
import { resumeKey } from "../plans/resume.ts";
import { outgoingKeys } from "../review/outgoing-keys.ts";
import { digestWeeklyKey, sweepKey } from "../plans/schedule.ts";
import { threadsResumeKey } from "../plans/threads.ts";
import { waveKeys } from "../plans/wave-settings.ts";
import { autoUpdateKey } from "../update/auto-update.ts";
import type { CommandOutput, Dependencies, ReadRunner } from "../round/types.ts";
import { matchesSetting, readDeclarations, reviewerName, type Declaration } from "./declaration.ts";

export type SettingsSources = {
  conf: string;
  lines: string[];
  git: Map<string, string[]>;
  unknown: string[];
};

export async function readSettingsSources(
  declarations: readonly Declaration[],
  config: DeliveryConfig,
  git: ReadRunner,
): Promise<SettingsSources> {
  const conf = config.path;
  const lines = conf
    ? config.content
        .split("\n")
        .map((line) => line.replace(/\r$/, ""))
        .filter((line) => /^[A-Z0-9]+(_[A-Z0-9]+)+=/.test(line))
    : [];

  const claimed = new Set([
    ...fastModeKeys,
    ...waveKeys,
    rosterKey,
    implementationKey,
    digestKey,
    digestWeeklyKey,
    resumeKey,
    disposableKey,
    sweepKey,
    threadsResumeKey,
    autoUpdateKey,
    installKey,
    ...Object.values(outgoingKeys).map((key) => key.conf),
    ...hubKeys,
    ...hookTable.map((row) => hookOverrideKey(row.target)),
    ...declarations.flatMap((entry) => entry.settings.map((setting) => setting.key)),
  ]);

  const unknown = [...new Set(lines.map((line) => line.split("=", 1)[0]!))]
    .sort()
    .filter((key) => !claimed.has(key) && !/^AGENT_RULES(?:_[A-Z0-9]+)*$/.test(key))
    .map((key) => `${conf}: ${key} is no installed reviewer's setting`);

  const values = new Map<string, string[]>();
  const result = await git(
    ["config", "--local", "--includes", "--null", "--get-regexp", "^(renga|skills)\\."],
    10_000,
  );

  const former = new Map<string, string[]>();
  if (result.code === 0)
    for (const row of result.stdout.split("\0").filter(Boolean)) {
      const separator = row.indexOf("\n");
      const key = separator < 0 ? row : row.slice(0, separator);
      const target = key.startsWith("skills.") ? former : values;

      const entries = target.get(currentKey(key)) ?? [];
      entries.push(separator < 0 ? "" : row.slice(separator + 1));
      target.set(currentKey(key), entries);
    }

  for (const [key, entries] of former) if (!values.has(key)) values.set(key, entries);

  return { conf, lines, git: values, unknown };
}

export function resolveSettings(
  declaration: Declaration,
  active: boolean,
  sources: SettingsSources,
): { values: Record<string, string>; notes: string[] } {
  const values: Record<string, string> = {};
  const notes: string[] = [];
  for (const setting of declaration.settings) {
    let value = setting.defaultValue;
    const config = confValues(sources.lines, setting.key);

    const gitKey = `renga.${declaration.name}.${setting.name}`;
    const layers: [string, string[]][] = [
      [`${sources.conf}: ${setting.key}`, config],
      [`git config ${gitKey}`, sources.git.get(gitKey) ?? []],
    ];

    for (const [source, candidates] of layers) {
      if (candidates.length === 0) continue;
      if (!active) {
        notes.push(`${source} ignored, ${declaration.name} is not active`);
        continue;
      }

      if (candidates.length > 1) {
        notes.push(`${source} is set more than once, skipped`);
        continue;
      }

      const candidate = candidates[0]!;
      if (candidate && !/[\r\n]/.test(candidate) && matchesSetting(setting.pattern, candidate))
        value = candidate;
      else notes.push(`${source}=${candidate} is not valid, skipped`);
    }

    values[setting.name] = value;
  }

  return { values, notes };
}

export async function runSettings(
  args: readonly string[],
  deps: Dependencies,
): Promise<CommandOutput> {
  if (args.length !== 1 || !reviewerName.test(args[0]!))
    return { code: 2, stdout: "", stderr: `usage: ${settingsUsage}\n` };

  let declarations: Declaration[];
  try {
    declarations = readDeclarations(deps.root);
  } catch (error) {
    return {
      code: 1,
      stdout: "",
      stderr: `${String(error instanceof Error ? error.message : error)}\nsettings: cannot read reviewer declarations\n`,
    };
  }

  const declaration = declarations.find((entry) => entry.name === args[0]);
  if (!declaration || declaration.settings.length === 0)
    return { code: 1, stdout: "", stderr: `settings: ${args[0]} is not an installed reviewer\n` };

  const config = readDeliveryConfig(deps.env);
  const delivery = deliveryFrom(deps.root, config);
  const sources = await readSettingsSources(declarations, config, deps.git);
  const result = resolveSettings(
    declaration,
    isActiveReviewer(declaration.name, delivery),
    sources,
  );

  return {
    code: 0,
    stdout: Object.entries(result.values)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
    stderr: [...sources.unknown, ...result.notes].map((note) => `settings: ${note}\n`).join(""),
  };
}
