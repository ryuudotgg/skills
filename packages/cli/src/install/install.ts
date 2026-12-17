import { semver } from "bun";
import { inactiveGrants } from "../arm-profiles.ts";
import { withDirectoryLockSync } from "../lock.ts";
import {
  armTiers,
  parseRoster,
  readOpencodeCatalog,
  rewriteRoster,
  rosterChange,
  rosterFrom,
  rosterKey,
  validateRoster,
  type Roster,
} from "../arms.ts";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import packageInfo from "../../../../package.json";
import {
  confValues,
  extensionVerdict,
  deliveryFrom,
  readDeliveryConfig,
  rewriteDelivery,
  setRuleOverrides,
  setConfigValues,
  setSingleValue,
  lines,
  type DeliveryConfig,
  type DeliveryMode,
} from "../delivery.ts";
import { readRuleGroups } from "../deny-set.ts";
import { formerConfIn, isFormerCliLink, renamedConfKeys, respelledCodexRules } from "../former.ts";
import type { Context } from "../registry.ts";
import {
  agentIds,
  environment,
  installKey,
  normalizePath,
  type InstallAgent,
} from "./environment.ts";
import {
  agentTargets,
  detectedAgents,
  installationTargets,
  parseAgents,
  savedAgents,
} from "./targets.ts";
import { JOIN_USAGE } from "../areas/hub.ts";
import { installUsage } from "../areas/install.ts";
import { hubSetting } from "../hub/network.ts";
import { tailscaleBinary } from "../hub/tailscale.ts";
import { NO_TAILSCALE } from "./hub-tailscale.ts";
import { isDirectory, isFile, processIo, sameEntry } from "../io.ts";
import { colorEnabled, tilde } from "../terminal.ts";
import {
  applyClaudeRules,
  configNotes,
  planClaudeRules,
  terminalFailures,
  withOverrides,
  type ClaudeRulesInput,
} from "./claude-rules.ts";
import { writeCodexHooks } from "./codex-hooks.ts";
import {
  installOpenCodeAgents,
  installOpenCodeCommands,
  installOpenCodePlugin,
} from "./opencode.ts";
import {
  applyOpenCodeRules,
  planOpenCodeRules,
  type OpenCodeChange,
  type OpenCodeRulesInput,
} from "./opencode-rules.ts";
import {
  applyCodexRules,
  planCodexRules,
  rulesHeader,
  type CodexChange,
  type CodexRulesInput,
} from "./codex-rules.ts";
import {
  agentsSpelling,
  commandFor,
  hookOverrideKey,
  retired,
  type HookTarget,
} from "./hook-table.ts";
import { declinedHooks, type ClaudeHooksInput } from "./claude-hooks.ts";
import type { HookChange } from "./hooks-file.ts";
import {
  adoptFormer,
  history,
  ownedLink,
  placeAgent,
  prune,
  removeOwned,
  runsCheckout,
  sameFile,
  settleAdopted,
  snapshot,
  type Adopted,
} from "./files.ts";
import { pruneHooks } from "./prune-hooks.ts";
import {
  hubLines,
  hubNetwork,
  hubReport,
  hubTarget,
  HubTargetError,
  withHub,
  type HubSetup,
} from "./hub.ts";
import { installReport, type Output } from "./report.ts";
import { resolveTarget, writeAtomic } from "./settings-file.ts";
import type { Change, Level, Levels, RulesChoice } from "./rules.ts";
import {
  autoUpdateChange,
  autoUpdateFlag,
  autoUpdateNote,
  setAutoUpdate,
} from "../update/auto-update.ts";

export type Choices = {
  with: string[];
  without: string[];
  arms?: Roster;
  autoUpdate?: ReturnType<typeof autoUpdateFlag>;
  rules?: RulesChoice;
  confirmed?: Change[];
  codexConfirmed?: CodexChange[];
  opencodeConfirmed?: OpenCodeChange[];
  overrides?: Record<string, Level>;
  hooksDeclined?: HookTarget[];
  hooksConfirmed?: HookChange[];
  hub?: HubSetup;
};

type Valued = "agentsValue" | "armsValue" | "autoUpdateValue" | "hubUrlValue" | "hubNetworkValue";

type Parsed = Choices & Partial<Record<Valued, string>>;

const valued: Record<string, Valued> = {
  agents: "agentsValue",
  arms: "armsValue",
  "auto-update": "autoUpdateValue",
  "hub-url": "hubUrlValue",
  "hub-network": "hubNetworkValue",
};

const usage = `usage: ${installUsage.replace("renga install", "install.sh")}\n`;

function parseChoices(args: readonly string[]): Parsed | undefined {
  const result: Parsed = { with: [], without: [] };
  for (let index = 0; index < args.length; index++) {
    const match = args[index]?.match(
      /^--(with|without|agents|arms|auto-update|hub-url|hub-network)(?:=(.*))?$/,
    );

    if (!match) return undefined;

    const value = match[2] ?? args[++index];
    if (!value) return undefined;

    const key = valued[match[1]!];
    if (key) {
      if (!value.trim() || value.startsWith("--") || result[key] !== undefined) return undefined;
      result[key] = value;
      continue;
    }

    result[match[1] === "with" ? "with" : "without"].push(...value.split(/\s+/).filter(Boolean));
  }

  return result;
}

function resolvedPath(path: string): string {
  return existsSync(path) ? realpathSync(path) : normalizePath(path);
}

function validateChoices(choices: Parsed): void {
  if (choices.autoUpdateValue !== undefined)
    choices.autoUpdate = autoUpdateFlag(choices.autoUpdateValue);

  for (const name of [...choices.with, ...choices.without])
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name))
      throw new Error(`install.sh: no optional skill named ${name}`);

  for (const name of choices.with)
    if (choices.without.includes(name))
      throw new Error(`install.sh: ${name} is in both --with and --without`);
}

async function formerCheckouts(repo: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const { plansDir } = await import("../plans/paths.ts");
  const { relocationRecord } = await import("../plans/relocation-record.ts");
  try {
    const checkout = realpathSync(repo);
    return relocationRecord(plansDir(env))
      .formerPathsOf(checkout)
      .filter((path) => !existsSync(path) || sameEntry(path, checkout));
  } catch {
    return [];
  }
}

async function hubFlags(choices: Parsed, config: DeliveryConfig): Promise<HubSetup | undefined> {
  if (choices.hubUrlValue === undefined && choices.hubNetworkValue === undefined) return undefined;

  try {
    const network =
      choices.hubNetworkValue === undefined ? "public" : hubNetwork(choices.hubNetworkValue);

    if (choices.hubUrlValue === undefined)
      throw new HubTargetError("--hub-network needs --hub-url");

    const active =
      !choices.without.includes("hub") &&
      (choices.with.includes("hub") || config.names.includes("hub"));

    if (!active) throw new HubTargetError("--hub-url needs --with hub");

    const target = hubTarget(choices.hubUrlValue, network);

    if (network === "tailscale" && tailscaleBinary(process.env) === undefined)
      throw new HubTargetError(NO_TAILSCALE);

    return { kind: "flags", target };
  } catch (error) {
    if (error instanceof HubTargetError) throw new Error(`install.sh: ${error.message}`);
    throw error;
  }
}

function nextConfig(
  root: string,
  config: DeliveryConfig,
  choices: Choices,
): { mode: DeliveryMode; names: string[] } {
  const optional = (name: string) =>
    ["none", "prs"].includes(extensionVerdict(join(root, name, "SKILL.md")));

  const noSuch = (name: string): never => {
    throw new Error(`install.sh: no optional skill named ${name}`);
  };

  const requested = choices.with.filter((name) => name !== "prs");
  for (const name of requested) if (!optional(name)) noSuch(name);

  for (const name of choices.without)
    if (name !== "prs" && !optional(name) && !config.names.includes(name)) noSuch(name);

  const names = [...new Set([...config.names, ...requested])].filter(
    (name) => !choices.without.includes(name),
  );

  let mode = config.mode;
  if (choices.with.includes("prs")) mode = "prs";
  if (choices.without.includes("prs")) mode = "hands-off";
  if (
    !choices.without.includes("prs") &&
    requested.some((name) => extensionVerdict(join(root, name, "SKILL.md")) === "prs")
  )
    mode = "prs";

  if ((choices.with.length || choices.without.length) && mode === "hands-off")
    for (const name of names)
      if (extensionVerdict(join(root, name, "SKILL.md")) === "prs")
        throw new Error(
          `install.sh: ${name} requires prs mode, so hands-off needs --without ${name} too`,
        );

  return { mode, names };
}

function checkRuleTable(root: string): void {
  try {
    readRuleGroups(root);
  } catch (error) {
    const reason =
      error instanceof Error ? error.message.replace(/^deny-set:/, "deny-set.sh:") : String(error);

    throw new Error(`${reason}\ninstall.sh: deny set reader failed`);
  }
}

function wholeGroups(changes: readonly Change[], selected: readonly Change[]): Change[] {
  return changes.filter((change) => selected.some(({ group }) => group === change.group));
}

export function writeConf(path: string, content: string, expected: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const target = resolveTarget(path);
  const stats = statSync(target, { throwIfNoEntry: false });
  if (stats && stats.nlink > 1)
    throw new Error(
      `install.sh: ${path} has hard links a rewrite would split, so the delivery change was not written`,
    );

  try {
    accessSync(dirname(target), constants.W_OK);
  } catch {
    throw new Error(
      `install.sh: ${dirname(target)} is not writable, so ${path} cannot be replaced and the delivery change was not written`,
    );
  }

  const mode = stats ? stats.mode & 0o7777 : 0o666 & ~process.umask();
  const unchanged = (): boolean => {
    try {
      return resolveTarget(path) === target && readFileSync(target, "utf8") === expected;
    } catch (error) {
      return expected === "" && (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  };

  try {
    const written = withDirectoryLockSync(dirname(target), () =>
      writeAtomic(target, content, mode, target, unchanged),
    );

    if (written) return;
  } catch (error) {
    if (unchanged()) throw error;
  }

  throw new Error(
    `install.sh: ${path} changed while install.sh ran, so the delivery change was not written`,
  );
}

function link(target: string, path: string, agents: string, output: Output): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  const current =
    entry?.isSymbolicLink() && ownedLink(path, agents) ? readlinkSync(path) : undefined;

  if (current === target) return false;

  if (current !== undefined) unlinkSync(path);
  else if (entry) {
    output(
      `skip   ${basename(path)} (${path} is not a link to this repository's store, left in place)`,
    );

    return false;
  }

  symlinkSync(target, path);
  return true;
}

function placeCli(path: string, target: string): "same" | "linked" | "foreign" {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  const current = entry?.isSymbolicLink() ? readlinkSync(path) : undefined;
  if (entry && !current?.endsWith("/playbook/bin/renga")) return "foreign";
  if (current === target) return "same";

  mkdirSync(dirname(path), { recursive: true });

  const staged = `${path}.${process.pid}`;
  rmSync(staged, { force: true });
  symlinkSync(target, staged);

  try {
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }

  return "linked";
}

function adoptFormerFiles(enabled: (id: InstallAgent) => boolean): Adopted[] {
  const env = environment(process.env);
  if (!env.conf.startsWith("/")) return [];

  const conf = process.env.RENGA_CONF
    ? undefined
    : adoptFormer(formerConfIn(env.home), env.conf, renamedConfKeys, true);

  const managed =
    isFile(env.conf) && /^AGENT_RULES(_[A-Z0-9_]+)?=/m.test(readFileSync(env.conf, "utf8"));

  const { opencode } = env;
  const candidates: [string, string, ((content: string) => string | undefined)?][] = [];
  if (enabled("opencode"))
    candidates.push([
      join(opencode, ".skills-install.json"),
      join(opencode, ".renga-install.json"),
    ]);

  if (managed && enabled("codex"))
    candidates.unshift([
      join(env.codex, "rules/skills.rules"),
      join(env.codex, "rules/renga.rules"),
      respelledRules,
    ]);

  const others = candidates.flatMap(([former, path, rewrite]) => {
    try {
      return adoptFormer(former, path, rewrite) ?? [];
    } catch {
      return [];
    }
  });

  return [...(conf ? [conf] : []), ...others];
}

function respelledRules(content: string): string | undefined {
  return respelledCodexRules(content, rulesHeader);
}

function dropFormerCli(directory: string, output: Output): void {
  const path = join(directory, "skills");
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry?.isSymbolicLink() || !isFormerCliLink(readlinkSync(path))) return;

  try {
    rmSync(path);
  } catch (error) {
    output(`skip   cli (${path} could not be removed: ${(error as Error).message})`);
    return;
  }

  output(`unlink ${path}`);
}

function linkCli(home: string, agents: string, output: Output): void {
  const directory = join(home, ".local/bin");
  const path = join(directory, "renga");

  let placed: ReturnType<typeof placeCli>;
  try {
    placed = placeCli(path, join(resolve(agents), "playbook/bin/renga"));
  } catch (error) {
    output(`skip   cli (${path} could not be linked: ${(error as Error).message})`);
    return;
  }

  if (placed === "foreign") {
    output(`skip   cli (${path} is not a link to a renga CLI, left in place)`);
    return;
  }

  output(`cli    ${path}`, placed === "same");
  dropFormerCli(directory, output);

  const onPath = (process.env.PATH ?? "")
    .split(":")
    .some((part) => normalizePath(part) === directory);

  if (!onPath) output(`note   ${directory} is not on PATH, add it to run renga by name`);
}

async function installAgents(
  repo: string,
  claude: string,
  versions: Awaited<ReturnType<typeof history>>,
  output: Output,
): Promise<void> {
  const directory = join(claude, "agents");
  mkdirSync(directory, { recursive: true });
  output("");

  for (const path of await versions.deleted("agents/*.md")) {
    if (isFile(join(repo, path))) continue;

    const name = basename(path, ".md");
    const dest = join(directory, basename(path));
    const entry = lstatSync(dest, { throwIfNoEntry: false });
    const judged = entry?.isFile() ? await versions.shipped(path, dest) : undefined;
    if (entry?.isSymbolicLink()) output(`skip   ${name} (${dest} is a link, left in place)`);
    else if (judged) prune(name, dest, judged, output);
    else if (entry) output(`skip   ${name} (${dest} ${versions.unmatched}, left in place)`);
  }

  for (const file of readdirSync(join(repo, "agents"))
    .filter((name) => name.endsWith(".md"))
    .sort()) {
    const source = join(repo, "agents", file);
    if (!isFile(source)) continue;

    const name = basename(file, ".md");
    const dest = join(directory, file);
    const lines = {
      written: `agent  ${name}`,
      changed: `skip   ${name} (${dest} changed while install.sh ran, so the repo's ${name} agent was not installed)`,
      failed: `skip   ${name} (${dest} could not be written, so the repo's ${name} agent was not installed)`,
    };

    if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(dest)) {
      output(lines.failed);
      continue;
    }

    const present = existsSync(dest);
    const judged = present ? await versions.shipped(`agents/${file}`, dest) : snapshot(dest);
    if (!present && judged?.bytes !== undefined) output(lines.changed);
    else if (!judged)
      output(
        present
          ? `skip   ${name} (${dest} ${versions.unmatched}, so the repo's ${name} agent was not installed)`
          : lines.failed,
      );
    else if (sameFile(source, dest)) output(lines.written, true);
    else output(lines[placeAgent(source, dest, judged)]);
  }
}

async function staleHooks(
  claude: string,
  agents: string,
  settings: string,
  versions: Awaited<ReturnType<typeof history>>,
  output: (line: string) => void,
  declined: readonly HookTarget[],
): Promise<void> {
  if (!isFile(settings)) return;

  let content: string;
  try {
    content = readFileSync(settings, "utf8");
  } catch {
    return;
  }

  const names = [...new Set(content.match(/\/hooks\/[A-Za-z0-9_.-]+\.sh/g) ?? [])]
    .map((path) => basename(path))
    .sort();

  for (const name of names) {
    const target = retired.find(([retiredName]) => retiredName === name)?.[1];
    if (target && declined.includes(target)) continue;

    const command = target ? commandFor(target, agents) : undefined;
    if (
      existsSync(join(claude, "hooks", name)) &&
      (await versions.shipped(`hooks/${name}`, join(claude, "hooks", name)))
    )
      output(
        `stale  ${name} still runs from ${settings}. Replace it with its renga hook command: ${command ? `${command} ` : ""}https://renga.ryuu.gg/agents/claude-code`,
      );
  }
}

type Setup = {
  mode: "guided" | "advanced" | "flags" | "unattended";
  choices: Parsed;
  selected?: InstallAgent[];
  destinations: ReturnType<typeof installationTargets>;
  atTerminal: boolean;
};

function checkConfig(config: DeliveryConfig, mode: Setup["mode"], path: string): void {
  if (config.invalid && (mode !== "unattended" || savedAgents(config.content)))
    throw new Error(`install.sh: ${path} is invalid, fix or remove it before running setup`);
}

type Pending = { lines: string[]; join?: () => Promise<number> };

export async function installVerb(args: readonly string[], ctx: Context): Promise<number> {
  const pretty = process.stdout.isTTY === true;
  const flags = args.filter((arg) => arg !== "--verbose");
  const atTerminal = !terminalFailures(process.env, process.stdin, process.stdout).length;
  const advanced = flags.length === 1 && flags[0] === "--advanced";
  if (advanced && !atTerminal)
    throw new Error("renga install --advanced needs a terminal with CI unset");

  const choices = parseChoices(advanced ? [] : flags);
  if (!choices) {
    process.stderr.write(usage);
    return 2;
  }

  validateChoices(choices);
  const env = environment(process.env);
  if (!env.conf.startsWith("/"))
    throw new Error(`install.sh: RENGA_CONF must be an absolute path, got ${env.conf}`);

  const mode = advanced
    ? "advanced"
    : flags.length
      ? "flags"
      : atTerminal
        ? "guided"
        : "unattended";

  const verbose = args.includes("--verbose");
  const brief =
    pretty &&
    !verbose &&
    process.env.CI === undefined &&
    (mode === "guided" || mode === "advanced" || choices.agentsValue !== undefined);

  const report = installReport({
    write: (text) => process.stdout.write(text),
    pretty,
    verbose,
    brief,
    color: pretty && colorEnabled(),
    width: process.stdout.columns || 80,
    home: normalizePath(process.env.HOME ?? ""),
  });

  const before = readDeliveryConfig(process.env);
  checkConfig(before, mode, env.conf);

  const hosts = agentTargets(env);
  const saved = savedAgents(before.content);
  let selected = choices.agentsValue ? parseAgents(choices.agentsValue, "--agents") : saved;
  const existing = ownedLink(join(env.agents, "playbook"), env.agents);
  const firstInstall = !before.path && !existing;
  if (mode === "guided") {
    const { promptAgents } = await import("./picker.ts");
    const detected = existing ? detectedAgents(hosts) : [];
    const initial = saved ?? (detected.length ? detected : [...agentIds]);
    selected = await promptAgents(hosts, initial, env, before.mode, firstInstall, verbose);
    if (!selected) return 1;
  }

  if (selected && firstInstall) {
    if (choices.armsValue === undefined) choices.arms = { families: [], opencode: {} };
    choices.autoUpdate ??= "off";
    choices.rules = { levels: { global: "off", groups: {} }, release: false };
  }

  const pending: Pending = { lines: [] };
  const destinations = installationTargets(env, hosts, selected);
  if (verbose && atTerminal) {
    const files = [env.conf];
    if (destinations.enabled("claude")) files.push(join(env.claudeConfig, "settings.json"));
    if (destinations.enabled("codex"))
      files.push(join(env.codex, "hooks.json"), join(env.codex, "rules/renga.rules"));

    if (destinations.enabled("opencode"))
      files.push(join(env.opencode, "opencode.json"), join(env.opencode, "opencode.jsonc"));

    process.stdout.write(
      `Settings files Renga checks\n  ${files.map(tilde(env.home)).join("\n  ")}\n`,
    );
  }

  const adopted = adoptFormerFiles(destinations.enabled);

  let outcome = 1;
  try {
    const migration = adopted.find(({ path }) => path === env.conf);
    const config = migration
      ? {
          ...before,
          path: env.conf,
          content: migration.link ? before.content : renamedConfKeys(before.content),
        }
      : before;

    try {
      outcome = await install(ctx, report, pending, config, {
        mode,
        choices,
        selected,
        destinations,
        atTerminal,
      });
    } finally {
      report.end(outcome === 0);
    }

    if (outcome !== 0) return outcome;
    if (selected && !brief) {
      if (report.changed("claude"))
        pending.lines.push("next   Start a new Claude Code session to load Renga.");

      if (report.changed("opencode")) pending.lines.push("next   Restart OpenCode to load Renga.");
    }

    if (pending.lines.length)
      process.stdout.write(`${pretty ? "\n" : ""}${pending.lines.join("\n")}\n`);

    if (pending.join) outcome = await pending.join();
    return outcome;
  } finally {
    const moved = settleAdopted(adopted, outcome === 0);
    if (brief && moved.length)
      process.stdout.write("Renga moved your previous settings to their new location.\n");

    if (!brief)
      for (const { former, path } of moved) process.stdout.write(`moved  ${former} to ${path}\n`);
  }
}

async function install(
  ctx: Context,
  report: ReturnType<typeof installReport>,
  pending: Pending,
  config: DeliveryConfig,
  setup: Setup,
): Promise<number> {
  const output = report.line;
  const {
    selected,
    atTerminal,
    destinations: { enabled, skills },
  } = setup;

  const advanced = setup.mode === "advanced";
  let choices = setup.choices;

  if (!semver.satisfies(Bun.version, packageInfo.engines.bun)) {
    process.stderr.write(
      `install.sh: Bun ${packageInfo.engines.bun} required, found ${Bun.version}\n`,
    );

    return 1;
  }

  const env = environment(process.env);
  const { opencode } = env;

  if (choices.armsValue !== undefined) {
    const { roster, notes } = parseRoster(choices.armsValue);
    if (notes.length)
      throw new Error(
        `install.sh: --arms ${notes.map((note) => note.replace(/, skipped$/, "")).join("; ")}`,
      );

    try {
      const saved = rosterFrom(config).roster.opencode;
      const changed = armTiers.filter(
        (tier) => roster.opencode[tier] && !isDeepStrictEqual(saved[tier], roster.opencode[tier]),
      );

      if (changed.length) validateRoster(roster, await readOpencodeCatalog(process.env), changed);
    } catch (error) {
      throw new Error(`install.sh: ${(error as Error).message}`);
    }

    for (const note of inactiveGrants(roster)) process.stderr.write(`install.sh: ${note}\n`);
    choices.arms = roster;
  }

  choices.hub = await hubFlags(choices, config);
  const confEnv = { ...process.env, RENGA_CONF: env.conf };
  const hubConfigured = hubSetting(confEnv, "HUB_URL") !== undefined;

  const root = ctx.root;
  const repo = dirname(root);
  const denyValues = {
    claude: resolve(env.claudeConfig),
    agents: resolve(env.agents),
    conf: resolve(env.conf),
    codex: resolve(env.codex),
    checkout: resolve(repo),
  };

  const playbook = join(env.agents, "playbook");
  const relinksPlaybook =
    !lstatSync(playbook, { throwIfNoEntry: false }) || ownedLink(playbook, env.agents);

  const versions = await history(repo, process.env.RENGA_INSTALL_SHIPPED_TO);
  const personal: string[] = [];
  for (const [name] of retired)
    if (
      existsSync(join(env.claude, "hooks", name)) &&
      !(await versions.shipped(`hooks/${name}`, join(env.claude, "hooks", name)))
    )
      personal.push(name);

  const bun =
    Bun.which("bun", { PATH: process.env.PATH }) ||
    [join(env.home, ".bun/bin/bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"].find((path) =>
      Bun.which(path),
    );

  const runsThisCheckout = () => runsCheckout(playbook, join(root, "playbook"));
  const noCli = !relinksPlaybook && !runsThisCheckout();
  const hooks: ClaudeHooksInput = {
    home: env.home,
    agents: env.agents,
    hooksDir: join(env.claude, "hooks"),
    personal,
    noBun: !bun,
    noCli,
  };

  const rulesInput: ClaudeRulesInput = {
    root,
    mode: config.mode,
    config,
    home: env.home,
    path: join(env.claudeConfig, "settings.json"),
    current: denyValues,
    formerCheckouts: await formerCheckouts(repo, confEnv),
    env: process.env,
    stdin: process.stdin,
    stdout: process.stdout,
    store: relinksPlaybook ? join(playbook, "bin/renga") : undefined,
    hooks,
  };

  const codexInput: CodexRulesInput = {
    ...rulesInput,
    codex: env.codex,
    agents: env.agents,
    noCli,
  };

  const opencodeInput: OpenCodeRulesInput = {
    ...rulesInput,
    opencode,
    noCli,
    noBun: !bun,
  };

  checkRuleTable(root);

  if (advanced) {
    const { promptChoices } = await import("./interactive.ts");
    const claude = enabled("claude");
    const codex = enabled("codex");
    const preview =
      claude || codex || enabled("opencode")
        ? (mode: DeliveryMode, choice: RulesChoice) => ({
            claude: claude ? planClaudeRules({ ...rulesInput, mode, ...choice }) : undefined,
            codex: codex
              ? planCodexRules({ ...codexInput, hooksPending: true, mode, ...choice })
              : undefined,
            opencode: enabled("opencode")
              ? planOpenCodeRules({ ...opencodeInput, hooksPending: true, mode, ...choice })
              : undefined,
          })
        : undefined;

    const answers = await promptChoices(root, config, preview, hubConfigured);
    if (!answers) return 1;

    choices = answers;
  }

  const next = nextConfig(root, config, choices);
  if (
    !advanced &&
    !choices.hub &&
    !hubConfigured &&
    choices.with.includes("hub") &&
    next.names.includes("hub") &&
    atTerminal
  ) {
    const { promptHub } = await import("./interactive.ts");
    const setup = await promptHub();
    if (!setup) return 1;
    if (setup !== "later") choices.hub = setup;
  }

  const claudeShown = new Set<string>();
  const claudeConfirmed = new Set<string>();
  const codexDeclined = new Set<string>();

  if (!advanced && atTerminal && enabled("claude")) {
    const plan = planClaudeRules({ ...rulesInput, mode: next.mode });
    if (plan.kind === "plan") {
      const weakening = plan.changes.filter((change) => change.class === "weakening");
      if (weakening.length) {
        const shown = wholeGroups(plan.changes, weakening);
        for (const change of shown) claudeShown.add(change.group);

        const { confirmDrift } = await import("./interactive.ts");
        const answer = await confirmDrift(plan, shown, true, (answer) =>
          planClaudeRules({
            ...rulesInput,
            mode: next.mode,
            levels: withOverrides(plan.rules.levels, answer.overrides),
            hooksDeclined: answer.hooksDeclined,
          }),
        );

        if (!answer) return 1;

        choices.confirmed = answer.confirmed;
        choices.overrides = answer.overrides;
        choices.hooksDeclined = answer.hooksDeclined;
        choices.hooksConfirmed = answer.hooksConfirmed;
        for (const change of answer.confirmed) claudeConfirmed.add(change.group);
      }
    }
  }

  if (!advanced && atTerminal && enabled("codex")) {
    const plan = planCodexRules({
      ...codexInput,
      mode: next.mode,
      hooksPending: true,
      config: { ...config, content: setRuleOverrides(config.content, choices.overrides ?? {}) },
    });

    if (plan.kind === "plan") {
      choices.codexConfirmed = plan.changes.filter((change) => claudeConfirmed.has(change.group));

      const pending = plan.changes.filter(
        (change) => change.class === "weakening" && !claudeShown.has(change.group),
      );

      if (pending.length) {
        const { confirmCodexDrift } = await import("./interactive.ts");
        const answer = await confirmCodexDrift(root, pending);
        if (!answer) return 1;

        choices.codexConfirmed.push(...answer);
        if (!answer.length) for (const change of pending) codexDeclined.add(change.group);
      }
    }
  }

  if (!advanced && atTerminal && enabled("opencode")) {
    const plan = planOpenCodeRules({
      ...opencodeInput,
      mode: next.mode,
      hooksPending: true,
      config: { ...config, content: setRuleOverrides(config.content, choices.overrides ?? {}) },
    });

    if (plan.kind === "plan") {
      choices.opencodeConfirmed = plan.changes.filter((change) =>
        claudeConfirmed.has(change.group),
      );

      const pending = plan.changes.filter(
        (change) => change.class === "weakening" && !claudeShown.has(change.group),
      );

      if (pending.length) {
        const { confirmOpenCodeDrift } = await import("./interactive.ts");
        const answer = await confirmOpenCodeDrift(plan, pending);
        if (!answer) return 1;

        choices.opencodeConfirmed.push(...answer);
      }
    }
  }

  let hooksDeclined = [...(choices.rules?.hooksDeclined ?? []), ...(choices.hooksDeclined ?? [])];
  const hookOverrides = (targets: readonly HookTarget[]) =>
    Object.fromEntries(targets.map((target) => [hookOverrideKey(target), "off"]));

  const fresh = readDeliveryConfig(confEnv);
  checkConfig(fresh, setup.mode, env.conf);

  if ((selected || savedAgents(fresh.content)) && fresh.content !== config.content)
    throw new Error("install.sh: settings changed during setup, rerun to review them");

  if (
    !selected &&
    choices.arms &&
    !isDeepStrictEqual(
      confValues(lines(config.content), rosterKey),
      confValues(lines(fresh.content), rosterKey),
    )
  )
    throw new Error("install.sh: ARMS_ROSTER changed during setup, rerun to review the new roster");

  const wanted = advanced ? next : nextConfig(root, fresh, choices);
  let rewritten = setConfigValues(
    setRuleOverrides(
      rewriteDelivery(fresh, wanted.mode, wanted.names, choices.rules?.levels),
      choices.overrides ?? {},
    ),
    hookOverrides(hooksDeclined),
  );

  const selectionChanged = selected && !isDeepStrictEqual(selected, savedAgents(fresh.content));
  if (selectionChanged) rewritten = setSingleValue(rewritten, installKey, selected.join(","));
  if (choices.arms) rewritten = rewriteRoster(rewritten, choices.arms);
  if (choices.autoUpdate) rewritten = setAutoUpdate(rewritten, choices.autoUpdate);
  if (choices.hub) rewritten = withHub(rewritten, choices.hub.target);
  else if (choices.without.includes("hub")) rewritten = withHub(rewritten, undefined);

  const ruleLines = (content: string) =>
    lines(content).filter((line) => /^(?:AGENT_RULES(?:_.*)?|CLAUDE_HOOK_.*)=/.test(line));

  mkdirSync(env.agents, { recursive: true });
  const tools: string[] = [];
  const resolvedTools = new Set([resolvedPath(env.agents)]);
  for (const path of skills) {
    mkdirSync(path, { recursive: true });
    const resolved = resolvedPath(path);
    if (resolvedTools.has(resolved)) continue;

    resolvedTools.add(resolved);
    tools.push(path);
  }

  if (
    selectionChanged ||
    ((choices.with.length || choices.without.length) &&
      (wanted.mode !== fresh.mode || wanted.names.join(" ") !== fresh.names.join(" "))) ||
    ruleLines(rewritten).join("\n") !== ruleLines(fresh.content).join("\n") ||
    (choices.arms !== undefined && rosterChange(fresh.content, choices.arms) !== undefined) ||
    autoUpdateChange(fresh.content, choices.autoUpdate) !== undefined ||
    hubLines(rewritten) !== hubLines(fresh.content)
  ) {
    writeConf(env.conf, rewritten, fresh.content);
    output(`config ${env.conf}`);
  }

  let deliveryConfig = readDeliveryConfig({ ...process.env, RENGA_CONF: env.conf });
  const delivery = deliveryFrom(root, deliveryConfig);
  for (const note of delivery.notes) process.stderr.write(`delivery-mode: ${note}\n`);

  output(`mode   ${delivery.mode}`);
  for (const name of delivery.active) output(`with   ${name}`);

  if (
    enabled("claude") &&
    process.env.CLAUDE_HOME &&
    resolvedPath(env.claude) !== resolvedPath(env.claudeConfig)
  )
    output(
      `warn   ${env.claude} (CLAUDE_HOME is not where Claude Code reads its config, which is ${env.claudeConfig})`,
    );

  const autoUpdate = !advanced && !choices.autoUpdate && autoUpdateNote(deliveryConfig);
  if (autoUpdate) output(`note   ${autoUpdate}`);

  const hub = choices.hub;
  if (hub && delivery.active.includes("hub")) {
    const { plansDir } = await import("../plans/index-tsv.ts");
    mkdirSync(plansDir(confEnv), { recursive: true });
    pending.lines.push(...hubReport(repo, hub));
  } else if (delivery.active.includes("hub") && hubSetting(confEnv, "HUB_URL") === undefined)
    output(
      "note   HUB_URL is unset, so the hub verbs reach no hub: rerun ./install.sh --with hub at a terminal, or pass --hub-url <url>",
    );

  if (hub?.kind === "join")
    pending.join = async () => {
      process.stdout.write(
        `joining ${hub.target.url}, waiting for the inviting machine to accept\n`,
      );

      const joinEnv = { ...confEnv, HUB_URL: hub.target.url, HUB_NETWORK: hub.target.network };
      const { hubVerb } = await import("../hub/verbs.ts");
      const code = await hubVerb("join", [hub.target.url, hub.invite], JOIN_USAGE, {
        ...processIo(),
        env: joinEnv,
      });

      if (code !== 0)
        process.stdout.write(
          `next   renga hub join ${hub.target.url} <invite> retries it, with a fresh invite from renga hub invite once this one expires\n`,
        );

      return code;
    };

  output("");
  report.section("skills");

  for (const directory of [env.agents, ...tools])
    for (const name of readdirSync(directory)
      .filter((name) => !name.startsWith("."))
      .sort()) {
      const path = join(directory, name);
      if (!existsSync(path) && removeOwned(path, env.agents)) output(`prune  ${name}`);
    }

  const linked: string[] = [];
  for (const name of readdirSync(root)
    .filter((name) => !name.startsWith(".") && isDirectory(join(root, name)))
    .sort()) {
    const path = join(env.agents, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && !entry.isSymbolicLink()) {
      output(`skip   ${name} (${path} exists and is not a link)`);
      continue;
    }

    if (entry?.isSymbolicLink() && !ownedLink(path, env.agents)) {
      const target = readlinkSync(path);
      output(
        existsSync(path)
          ? `skip   ${name} (${path} links to ${target}, not a checkout of this repository, so the repo's ${name} skill was not linked)`
          : `skip   ${name} (${path} links to ${target}, which is gone, so the repo's ${name} skill was not linked; remove the link and rerun to relink it)`,
      );

      continue;
    }

    if (
      extensionVerdict(join(root, name, "SKILL.md")) !== "not-extension" &&
      !delivery.active.includes(name)
    ) {
      let removed = false;
      for (const directory of [env.agents, ...tools])
        removed = removeOwned(join(directory, name), env.agents) || removed;

      output(`${removed ? "unlink" : "off   "} ${name}`);
      continue;
    }

    const changed = [
      link(join(root, name), path, env.agents, output),
      ...tools.map((directory) => link(path, join(directory, name), env.agents, output)),
    ].some(Boolean);

    output(`skill  ${name}`, !changed);
    linked.push(name);
  }

  if (linked.includes("playbook")) linkCli(env.home, env.agents, output);

  output("");
  for (const directory of tools) output(`linked into ${directory}`);
  const release = choices.rules?.release;

  const linkedNoCli = !runsThisCheckout();
  const linkedInput: ClaudeRulesInput = {
    ...rulesInput,
    store: undefined,
    hooks: { ...hooks, noCli: linkedNoCli },
  };

  let levels: Levels | undefined;
  let codexConfirmed = choices.codexConfirmed;
  let opencodeConfirmed = choices.opencodeConfirmed;
  let claudeRules: string[] = [];
  if (enabled("claude")) {
    report.section("claude");
    await installAgents(repo, env.claude, versions, output);

    let confirmed = choices.confirmed;
    const plan = atTerminal
      ? planClaudeRules({
          ...linkedInput,
          mode: delivery.mode,
          config: deliveryConfig,
          release,
          hooksDeclined,
        })
      : undefined;

    const pending =
      plan?.kind === "plan"
        ? plan.changes.filter(
            (change) =>
              change.class === "weakening" &&
              !(confirmed ?? []).some((previewed) => isDeepStrictEqual(previewed, change)),
          )
        : [];

    const hooksPending =
      plan?.hooks.changes.filter(
        (change) =>
          !(choices.hooksConfirmed ?? []).some((shown) => isDeepStrictEqual(shown, change)),
      ) ?? [];

    const prompting =
      pending.length || (advanced && hooksPending.length)
        ? await import("./interactive.ts")
        : undefined;

    if (plan && prompting?.promptsInstalled()) {
      const answer = await prompting.confirmDrift(
        plan,
        wholeGroups(plan.changes, pending),
        false,
        (answer) =>
          planClaudeRules({
            ...linkedInput,
            mode: delivery.mode,
            config: deliveryConfig,
            release,
            levels: release ? levels : withOverrides(plan.rules.levels, answer.overrides),
            hooksDeclined: [...hooksDeclined, ...answer.hooksDeclined],
          }),
        hooksPending,
      );

      if (!answer)
        hooksDeclined = [...hooksDeclined, ...new Set(hooksPending.map(({ target }) => target))];

      if (answer) {
        const declined = Object.keys(answer.overrides);
        confirmed = [
          ...(confirmed ?? []).filter((change) => !declined.includes(change.group)),
          ...answer.confirmed,
        ];

        codexConfirmed = codexConfirmed?.filter((change) => !declined.includes(change.group));
        opencodeConfirmed = opencodeConfirmed?.filter((change) => !declined.includes(change.group));

        hooksDeclined = [...hooksDeclined, ...answer.hooksDeclined];

        if ((!release && declined.length) || answer.hooksDeclined.length) {
          if (!release) levels = withOverrides(plan.rules.levels, answer.overrides);

          try {
            const current = readDeliveryConfig({ ...process.env, RENGA_CONF: env.conf });
            const content = setConfigValues(
              setRuleOverrides(current.content, release ? {} : answer.overrides),
              hookOverrides(answer.hooksDeclined),
            );

            if (content !== current.content) {
              writeConf(env.conf, content, current.content);
              output(`config ${env.conf}`);
            }

            deliveryConfig = readDeliveryConfig({ ...process.env, RENGA_CONF: env.conf });
          } catch (error) {
            output(`note   ${error instanceof Error ? error.message : String(error)}`);
          }
        }

        const confirmedGroups = new Set(answer.confirmed.map((change) => change.group));

        if (enabled("codex")) {
          const codexPlan = planCodexRules({
            ...codexInput,
            noCli: linkedNoCli,
            hooksPending: true,
            mode: delivery.mode,
            config: deliveryConfig,
            release,
            levels,
          });

          if (codexPlan.kind === "plan")
            codexConfirmed = [
              ...(codexConfirmed ?? []).filter((change) => !confirmedGroups.has(change.group)),
              ...codexPlan.changes.filter(
                (change) => confirmedGroups.has(change.group) && !codexDeclined.has(change.group),
              ),
            ];
        }

        if (enabled("opencode")) {
          const opencodePlan = planOpenCodeRules({
            ...opencodeInput,
            noCli: linkedNoCli,
            hooksPending: true,
            mode: delivery.mode,
            config: deliveryConfig,
            release,
            levels,
          });

          if (opencodePlan.kind === "plan")
            opencodeConfirmed = [
              ...(opencodeConfirmed ?? []).filter((change) => !confirmedGroups.has(change.group)),
              ...opencodePlan.changes.filter((change) => confirmedGroups.has(change.group)),
            ];
        }
      }
    }

    claudeRules = applyClaudeRules({
      ...linkedInput,
      mode: delivery.mode,
      config: deliveryConfig,
      release,
      confirmed,
      levels,
      hooksDeclined,
    });

    for (const line of claudeRules) output(line);

    await staleHooks(
      env.claude,
      agentsSpelling(env.agents, env.home),
      rulesInput.path,
      versions,
      output,
      [...declinedHooks(deliveryConfig.content).declined, ...hooksDeclined],
    );
  } else if (!selected) {
    output("");
    report.absent(
      "claude",
      "Done. No Claude Code install found, so agents and the Claude hooks block were skipped.",
      "not found, agents and hooks skipped",
    );
  }

  if (enabled("codex")) {
    report.section("codex");
    report.text(
      writeCodexHooks(join(env.codex, "hooks.json"), join(env.claude, "hooks"), env.agents, {
        personal,
        noCli: linkedNoCli,
        noBun: !bun,
      }),
    );

    for (const line of applyCodexRules({
      ...codexInput,
      noCli: linkedNoCli,
      mode: delivery.mode,
      config: deliveryConfig,
      release,
      confirmed: codexConfirmed,
      levels,
    }))
      output(line);
  }

  if (enabled("opencode")) {
    report.section("opencode");
    for (const line of installOpenCodePlugin(opencode, env.agents)) output(line);
    for (const line of installOpenCodeAgents(opencode, repo)) output(line);
    for (const line of installOpenCodeCommands(opencode, root, linked)) output(line);

    for (const line of applyOpenCodeRules({
      ...opencodeInput,
      noCli: linkedNoCli,
      mode: delivery.mode,
      config: deliveryConfig,
      release,
      confirmed: opencodeConfirmed,
      levels,
    }))
      output(line);

    if (!bun)
      output(
        "opencode Bun is missing, so commit-guard denies every OpenCode shell command until Bun is installed",
      );
  }

  const unshownNotes = configNotes({ ...rulesInput, config: deliveryConfig }).filter(
    (line) => !claudeRules.includes(line),
  );

  for (const line of unshownNotes) output(line);

  if (enabled("claude")) {
    report.section("claude");
    await pruneHooks(repo, env, versions, output);
  }

  return 0;
}
