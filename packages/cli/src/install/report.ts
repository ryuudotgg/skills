import { basename, dirname } from "node:path";
import { painter, tilde, wrap } from "../terminal.ts";

export type Section = "setup" | "skills" | "claude" | "codex" | "opencode";

export type Output = (line: string, same?: boolean) => void;

type Kind = "header" | "change" | "same" | "quiet" | "attention";

type Noun =
  | "saved"
  | "linked"
  | "unlinked"
  | "removed"
  | "plugin"
  | "agent"
  | "command"
  | "hook"
  | "rule group";

const issues = {
  unreadable: (app: string) =>
    `Renga couldn't read your ${app} settings. Check them before trying again.`,
  incomplete: (app: string) => `Renga couldn't finish setting up ${app}.`,
  permissions: (app: string) => `Renga left some ${app} permissions unchanged.`,
  blocked: (app: string) => `Install Bun to unblock commands in ${app}.`,
  runtime: (app: string) => `Install Bun and run setup again to enable all checks in ${app}.`,
  disabled: () => "Claude Code has checks turned off. Renga cannot check commands.",
  managed: () => "Your organization manages Claude Code permissions. Renga's rules won't apply.",
  config: () => "Renga could not use some of your saved settings.",
  command: () => "Renga could not add the terminal command.",
  hub: () => "Connect to a hub to share plans across devices.",
};

type Entry = {
  section: Section;
  line: string;
  kind: Kind;
  noun?: Noun;
  collapse?: boolean;
  action?: "restart" | "trust";
  issue?: keyof typeof issues;
  body: string[];
};

export type ReportOptions = {
  write: (text: string) => void;
  pretty: boolean;
  verbose: boolean;
  brief: boolean;
  color: boolean;
  width: number;
  home: string;
};

const rows: readonly [Section, string][] = [
  ["setup", "Config"],
  ["skills", "Skills"],
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
];

const column = 2 + Math.max(...rows.map(([, title]) => title.length)) + 2;

type Classification = Pick<Entry, "kind" | "noun" | "collapse" | "action" | "issue">;

function tool(rest: string): Classification {
  if (/^(add|replace|drop) [A-Z]/.test(rest)) return { kind: "change", noun: "hook" };
  if (!rest.startsWith("/")) {
    if (rest.startsWith("Bun is missing")) return { kind: "attention", issue: "blocked" };
    if (rest.endsWith("by hand")) return { kind: "attention", issue: "incomplete" };
    return { kind: "change", noun: "rule group" };
  }

  if (rest.includes(" already holds ")) return { kind: "quiet" };
  if (rest.includes(" (")) return { kind: "attention" };

  const folder = basename(dirname(rest));
  if (folder === "plugins") return { kind: "change", noun: "plugin" };
  if (folder === "agents") return { kind: "change", noun: "agent" };
  if (folder === "commands") return { kind: "change", noun: "command" };

  return { kind: "quiet" };
}

function classify(line: string): Classification | undefined {
  if (/^["{}[\]\s]/.test(line)) return undefined;
  if (line.startsWith("Rule set for "))
    return {
      kind: "attention",
      collapse: true,
      issue: line.includes("AGENT_RULES is unset") ? undefined : "permissions",
    };

  const [, token, rest = ""] = /^(\S+) +(.*)$/.exec(line) ?? [];
  switch (token) {
    case "mode":
    case "with":
      return { kind: "header" };

    case "config":
      return { kind: "change", noun: "saved" };

    case "skill":
    case "cli":
      return { kind: "change", noun: "linked" };

    case "unlink":
      return { kind: "change", noun: "unlinked" };

    case "prune":
      return { kind: "change", noun: "removed" };

    case "agent":
      return { kind: "change", noun: "agent" };

    case "rules":
      return { kind: "change", noun: "rule group" };

    case "codex":
      if (rest.endsWith("(restart Codex to load the rules)"))
        return { kind: "attention", action: "restart" };

      if (rest.endsWith("(open codex, run /hooks, trust the new entries once)"))
        return { kind: "attention", action: "trust" };

      return tool(rest);

    case "claude":
    case "opencode":
      return tool(rest);

    case "off":
    case "linked":
      return { kind: "quiet" };

    case "skip":
      if (/\(no (Codex prefix|OpenCode) rule can express th(is|ese)\)$/.test(rest))
        return { kind: "quiet" };

      if (rest.includes("invalid JSON")) return { kind: "attention", issue: "unreadable" };
      if (rest.includes("Bun is missing")) return { kind: "attention", issue: "runtime" };
      if (rest.startsWith("cli ")) return { kind: "attention", issue: "command" };
      if (
        !rest.startsWith("playbook ") &&
        !rest.startsWith("renga.ts ") &&
        /(?:left in place|exists and is not a link)\)$/.test(rest) &&
        !rest.includes("unreadable or invalid")
      )
        return { kind: "attention" };

      return { kind: "attention", issue: "incomplete" };

    case "note":
      if (rest.startsWith('opencode saved "always" approvals')) return { kind: "quiet" };
      if (rest.includes("disable user hooks")) return { kind: "attention", issue: "disabled" };
      if (rest.startsWith("HUB_URL is unset")) return { kind: "attention", issue: "hub" };
      if (rest.includes("is not on PATH") || rest.startsWith("AUTO_UPDATE is unset"))
        return { kind: "attention" };

      if (rest.startsWith("/") || rest.startsWith("AUTO_UPDATE="))
        return { kind: "attention", issue: "config" };

      return { kind: "attention", issue: "permissions" };

    case "warn":
      return {
        kind: "attention",
        issue: rest.includes("allowManagedPermissionRulesOnly") ? "managed" : undefined,
      };

    case "left":
      return { kind: "attention", issue: "permissions" };

    case "stale":
      return { kind: "attention", issue: "incomplete" };

    default:
      return { kind: "attention" };
  }
}

function shortRuleSet(line: string): string | undefined {
  const match =
    /^Rule set for (\S+) mode, not written \((.*)\)\. Add it to permissions in .* yourself:$/.exec(
      line,
    );

  return match
    ? `rules  ${match[1]} rule set not written (${match[2]}); ./install.sh --verbose prints it to paste`
    : undefined;
}

function plural(noun: Noun, count: number): string {
  if (noun === "linked" || noun === "unlinked" || noun === "removed") return `${count} ${noun}`;
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function finish(
  entries: readonly Entry[],
  options: ReportOptions,
  success: boolean,
  noAgents: boolean,
): string {
  const paint = painter(options.color);
  const notes = new Set<string>();
  const actions: string[] = [];
  const changed = entries.some((entry) => entry.kind === "change");

  for (const [section, name] of rows) {
    const own = entries.filter((entry) => entry.section === section);
    const problems = new Set(own.flatMap(({ issue }) => (issue ? [issue] : [])));
    if (problems.has("unreadable")) {
      notes.add(issues.unreadable(name));
      continue;
    }

    if (problems.has("blocked")) problems.delete("runtime");

    for (const issue of problems)
      notes.add(issues[issue](section === "skills" ? "your planning tools" : name));

    const updated = own.some((entry) => entry.kind === "change");

    let action: string | undefined;
    if (section === "claude" && updated) action = "Start a new chat.";
    if (section === "opencode" && updated) action = "Close and reopen OpenCode.";
    if (section === "codex") {
      const restart = own.some((entry) => entry.action === "restart");
      const trust = own.some((entry) => entry.action === "trust");
      if (restart || trust) {
        const start = restart ? "Reopen Codex" : "Start a new chat";
        action = trust
          ? `${start} and type /hooks. Review Renga's checks and approve the ones you trust.`
          : `${start}.`;
      }
    }

    if (!action) continue;

    const lines = wrap(action, Math.max(20, options.width - column - 1));
    actions.push(`  ${paint.bold(name.padEnd(column - 2))}${lines[0]}`);
    for (const line of lines.slice(1)) actions.push(`${" ".repeat(column)}${line}`);
  }

  const title = !success
    ? paint.yellow("Setup stopped before it finished. Some changes may already be in place.")
    : notes.size
      ? paint.yellow("Setup needs attention.")
      : paint.green(changed ? "Renga is installed." : "Renga is already set up.");

  const out = ["", paint.bold(title)];
  if (!success || notes.size)
    out.push(...notes, "For help, visit https://renga.ryuu.gg/getting-started#setup-help");

  if (success && noAgents) out.push("Run renga install to choose which apps to set up.");
  if (actions.length) out.push("", ...actions);

  return `${out.join("\n")}\n`;
}

function render(
  entries: readonly Entry[],
  entered: ReadonlySet<Section>,
  absent: ReadonlyMap<Section, string>,
  options: ReportOptions,
): string {
  const paint = painter(options.color);
  const shorten = tilde(options.home);

  const rest = (entry: Entry) => entry.line.replace(/^\S+ +/, "");
  const mode = entries.find((entry) => entry.line.startsWith("mode "));
  const extensions = entries.filter((entry) => entry.line.startsWith("with ")).map(rest);
  const dot = paint.dim(" · ");
  const out = [
    "",
    [
      paint.bold("renga"),
      ...(mode ? [`${rest(mode)} mode`] : []),
      ...(extensions.length ? [extensions.join(", ")] : []),
    ].join(dot),
    "",
  ];

  const pad = " ".repeat(column);
  const width = Math.max(options.width, 60) - 1 - column;
  const tone = (entry: Entry, head: string) => {
    if (entry.kind === "change") return paint.green;
    if (entry.kind !== "attention") return paint.dim;
    return /^(note|claude|codex|opencode|hub|next) /.test(head) ? paint.cyan : paint.yellow;
  };

  const item = (entry: Entry): string[] => {
    const short = entry.collapse && !options.verbose ? shortRuleSet(entry.line) : undefined;
    const line = shorten(short ?? entry.line);
    const [, head = "", tail = line] = /^([a-z]+ +)(.*)$/.exec(line) ?? [];
    const lines = wrap(tail, width - head.length);

    const muted = entry.kind === "same" || entry.kind === "quiet";
    const text = (part: string) => (muted ? paint.dim(part) : part);
    const shown = [
      `${pad}${tone(entry, head)(head)}${text(lines[0]!)}`,
      ...lines.slice(1).map((part) => `${pad}${" ".repeat(head.length)}${text(part)}`),
    ];

    if (!entry.body.length || short) return shown;
    if (entry.collapse && !options.verbose)
      return [...shown, `${pad}${paint.dim("./install.sh --verbose prints it")}`];

    return [...shown, ...entry.body.map((part) => `${pad}${part}`)];
  };

  const summary = (section: Section, own: readonly Entry[]): string => {
    const missing = absent.get(section);
    if (missing) return paint.dim(missing);

    if (section === "setup") {
      const saved = own.find((entry) => entry.noun === "saved");
      return saved ? paint.green(`${shorten(rest(saved))} saved`) : paint.dim("unchanged");
    }

    const counts = new Map<Noun, number>();
    for (const entry of own)
      if (entry.kind === "change" && entry.noun)
        counts.set(entry.noun, (counts.get(entry.noun) ?? 0) + 1);

    const removed = counts.get("removed");
    counts.delete("removed");

    const same = own.filter((entry) => entry.kind === "same").length;
    const changed = [...counts].map(([noun, count]) => plural(noun, count));
    const parts =
      section === "skills" || !changed.length ? changed : [`${changed.join(", ")} updated`];

    if (removed) parts.push(plural("removed", removed));

    const kept = section === "skills" && same ? `${same} up to date` : "";
    if (!parts.length) return paint.dim(kept || "up to date");

    return `${paint.green(parts.join(", "))}${kept ? paint.dim(`, ${kept}`) : ""}`;
  };

  for (const [section, title] of rows) {
    const own = entries.filter((entry) => entry.section === section && entry.kind !== "header");
    if (!own.length && !entered.has(section)) continue;

    out.push(`  ${paint.bold(title.padEnd(column - 2))}${summary(section, own)}`);

    for (const entry of own)
      if (options.verbose || entry.kind === "attention") out.push(...item(entry));
  }

  return `${out.join("\n")}\n`;
}

export function installReport(options: ReportOptions) {
  const entries: Entry[] = [];
  const entered = new Set<Section>();
  const changed = new Set<Section>();
  const absent = new Map<Section, string>();
  let current: Section = "setup";

  const take = (text: string, same = false) => {
    for (const line of text.split("\n")) {
      if (!line) continue;

      const classified = classify(line);
      const last = entries.at(-1);
      if (!classified && last) {
        last.body.push(line);
        continue;
      }

      const kind = classified?.kind ?? "attention";
      entries.push({
        section: classified?.noun === "saved" ? "setup" : current,
        line,
        kind: same && kind === "change" ? "same" : kind,
        noun: classified?.noun,
        collapse: classified?.collapse,
        action: classified?.action,
        issue: classified?.issue,
        body: [],
      });
    }
  };

  const line: Output = (text, same) => {
    if (!same && classify(text)?.kind === "change") changed.add(current);
    if (options.pretty) take(text, same);
    else options.write(`${text}\n`);
  };

  return {
    line,
    changed: (section: Section) => changed.has(section),
    text(chunk: string) {
      if (options.pretty) take(chunk);
      else options.write(chunk);
    },
    section(section: Section) {
      current = section;
      entered.add(section);
    },
    absent(section: Section, line: string, summary: string) {
      entered.add(section);
      absent.set(section, summary);
      if (!options.pretty) options.write(`${line}\n`);
    },
    end(success: boolean) {
      if (!options.pretty || !(entries.length || entered.size)) return;
      if (!options.brief) options.write(render(entries, entered, absent, options));
      else {
        const noAgents = absent.has("claude") && !entered.has("codex") && !entered.has("opencode");
        options.write(finish(entries, options, success, noAgents));
      }
    },
  };
}
