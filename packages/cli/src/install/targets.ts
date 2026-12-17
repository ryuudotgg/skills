import { dirname, join } from "node:path";
import { confValues, lines } from "../delivery.ts";
import { isDirectory } from "../io.ts";
import { ownedLink } from "./files.ts";
import { agentIds, installKey, type Environment, type InstallAgent } from "./environment.ts";

export function parseAgents(value: string, source: string): InstallAgent[] {
  const requested = value.split(",");
  const selected = agentIds.filter((agent) => requested.includes(agent));
  if (!selected.length || selected.length !== requested.length)
    throw new Error(
      `install.sh: ${source} needs one or more of codex,claude,opencode without repeats`,
    );

  return selected;
}

export function savedAgents(content: string): InstallAgent[] | undefined {
  const values = confValues(lines(content), installKey);
  if (values.length > 1) throw new Error(`install.sh: ${installKey} is set more than once`);
  return values.length ? parseAgents(values[0]!, installKey) : undefined;
}

export function agentTargets(env: Environment) {
  return {
    codex: {
      name: "Codex",
      directory: env.codex,
      changes: `Four hooks in ${join(env.codex, "hooks.json")}`,
    },
    claude: {
      name: "Claude Code",
      directory: env.claude,
      changes: `Agents in ${join(env.claude, "agents")} and four hooks in ${join(env.claudeConfig, "settings.json")}`,
    },
    opencode: {
      name: "OpenCode",
      directory: env.opencode,
      changes: `Plugin, agents and commands in ${env.opencode}`,
    },
  };
}

export type AgentTargets = ReturnType<typeof agentTargets>;

export function detectedAgents(targets: AgentTargets): InstallAgent[] {
  return agentIds.filter((id) => isDirectory(targets[id].directory));
}

export function installationTargets(
  env: Environment,
  targets: AgentTargets,
  selected: InstallAgent[] | undefined,
) {
  const agents = selected ?? detectedAgents(targets);
  const enabled = (id: InstallAgent) => agents.includes(id);
  const skills = new Set<string>();
  for (const agent of selected ?? []) {
    const path = join(targets[agent].directory, "skills");
    if (agent === "opencode" && env.sharedWithOpenCode && !isDirectory(path)) continue;
    skills.add(path);
  }

  for (const { path, kind, custom, agent } of env.skillDirs) {
    if (selected && agent && !enabled(agent)) continue;
    if (!isDirectory(kind === "seed" ? dirname(path) : path)) continue;
    if (selected && !custom && !ownedLink(join(path, "playbook"), env.agents)) continue;

    skills.add(path);
  }

  return { enabled, skills: [...skills] };
}
