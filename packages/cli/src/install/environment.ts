import { join, normalize } from "node:path";
import { confIn } from "../delivery.ts";

export type Environment = {
  home: string;
  agents: string;
  claude: string;
  claudeConfig: string;
  claudeState: string;
  codex: string;
  conf: string;
  seeds: string[];
  extras: string[];
};

export function normalizePath(path: string): string {
  return path ? normalize(path).replace(/(.)\/$/, "$1") : path;
}

export function environment(env: NodeJS.ProcessEnv): Environment {
  const home = normalizePath(env.HOME ?? "");
  const claude = normalizePath(env.CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || `${home}/.claude`);
  const split = (value: string) => value.split(/\s+/).filter(Boolean);
  return {
    home,
    claude,
    claudeConfig: normalizePath(env.CLAUDE_CONFIG_DIR || `${home}/.claude`),
    claudeState: env.CLAUDE_CONFIG_DIR
      ? join(normalizePath(env.CLAUDE_CONFIG_DIR), ".claude.json")
      : join(home, ".claude.json"),
    agents: normalizePath(env.AGENTS_DIR || `${home}/.agents/skills`),
    codex: normalizePath(env.CODEX_HOME || `${home}/.codex`),
    conf: env.RENGA_CONF || confIn(home),
    seeds: env.SEED_DIRS ? split(env.SEED_DIRS) : [`${claude}/skills`, `${home}/.codex/skills`],
    extras: env.EXTRA_DIRS
      ? split(env.EXTRA_DIRS)
      : [`${home}/.cursor/skills`, `${home}/.config/opencode/skills`, `${home}/.copilot/skills`],
  };
}

export function opencodeConfigDir(env: NodeJS.ProcessEnv, home: string): string {
  return env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
}
