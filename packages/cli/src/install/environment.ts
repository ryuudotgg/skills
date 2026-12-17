import { join, normalize, resolve } from "node:path";
import { confIn } from "../delivery.ts";

export const agentIds = ["codex", "claude", "opencode"] as const;
export type InstallAgent = (typeof agentIds)[number];
export const installKey = "INSTALL_AGENTS";

type SkillDirectory = {
  path: string;
  agent: InstallAgent | undefined;
  kind: "seed" | "extra";
  custom: boolean;
};

export type Environment = {
  home: string;
  agents: string;
  claude: string;
  claudeConfig: string;
  claudeState: string;
  codex: string;
  conf: string;
  opencode: string;
  sharedWithOpenCode: boolean;
  skillDirs: SkillDirectory[];
};

export function normalizePath(path: string): string {
  return path ? normalize(path).replace(/(.)\/$/, "$1") : path;
}

export function environment(env: NodeJS.ProcessEnv): Environment {
  const home = normalizePath(env.HOME ?? "");
  const defaults = {
    claude: join(home, ".claude"),
    codex: join(home, ".codex"),
    opencode: join(home, ".config/opencode"),
    agents: join(home, ".agents/skills"),
  };

  const claude = normalizePath(env.CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || defaults.claude);
  const codex = normalizePath(env.CODEX_HOME || defaults.codex);
  const opencode = opencodeConfigDir(env, home);
  const agents = normalizePath(env.AGENTS_DIR || defaults.agents);

  const roots = { claude, codex, opencode };
  const owners = new Map<string, InstallAgent>();
  for (const agent of agentIds) {
    owners.set(resolve(defaults[agent], "skills"), agent);
    owners.set(resolve(roots[agent], "skills"), agent);
  }

  const directories = (
    value: string | undefined,
    fallback: string[],
    kind: SkillDirectory["kind"],
  ) => {
    const paths = value ? value.split(/\s+/).filter(Boolean) : fallback;
    return paths.map((path) => ({
      path,
      agent: owners.get(resolve(path)),
      kind,
      custom: !!value,
    }));
  };

  const seeds = [join(claude, "skills"), join(defaults.codex, "skills")];
  const extras = [
    join(home, ".cursor/skills"),
    join(defaults.opencode, "skills"),
    join(home, ".copilot/skills"),
  ];

  return {
    home,
    claude,
    claudeConfig: normalizePath(env.CLAUDE_CONFIG_DIR || defaults.claude),
    claudeState: env.CLAUDE_CONFIG_DIR
      ? join(normalizePath(env.CLAUDE_CONFIG_DIR), ".claude.json")
      : join(home, ".claude.json"),
    agents,
    codex,
    opencode,
    conf: env.RENGA_CONF || confIn(home),
    sharedWithOpenCode: agents === defaults.agents,
    skillDirs: [
      ...directories(env.SEED_DIRS, seeds, "seed"),
      ...directories(env.EXTRA_DIRS, extras, "extra"),
    ],
  };
}

export function opencodeConfigDir(env: NodeJS.ProcessEnv, home: string): string {
  return env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
}
