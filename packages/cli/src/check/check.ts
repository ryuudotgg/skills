import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { codePointOrder, splitlines, textMode } from "../hooks/text.ts";
import { claudeArgv } from "../arm-launch.ts";
import { supportedTier, codexProfiles } from "../arm-profiles.ts";
import { armTiers } from "../arms.ts";
import type { Verb } from "../registry.ts";
import { shlex } from "./shlex.ts";
import { describe, readSync, type ReadFailure } from "../read.ts";
import { readFrontmatter, type Frontmatter } from "../frontmatter.ts";

type Registry = { verbs: readonly Verb[] };
type Report = (path: string, line: number, message: string) => void;
type Efforts = { models: Map<string, Set<string>>; review: string };
type Invocation = { line: number; start: number; tokens: string[] };
type Mapping = Extract<Frontmatter, { kind: "mapping" }>;

const retiredScripts: ReadonlyMap<string, string> = new Map([
  ["skills/plans/scripts/frontier.sh", "plans frontier"],
  ["scripts/validate.py", "check"],
  ["skills/playbook/scripts/delivery-mode.sh", "delivery"],
  ["skills/playbook/scripts/lease-rebase.sh", "lease-rebase"],
]);

const word = "[\\p{L}\\p{N}_]";
const space = `\\s`;
const boundary = `(?!${word})`;
const wordStart = `(?<!${word})`;

const codexInvocation = new RegExp(
  `${wordStart}codex${boundary}(?!/)[^\x60\n]*?${wordStart}(exec|review)${boundary}`,
  "gu",
);

const opencodeRun = new RegExp(`${wordStart}opencode${space}+run${boundary}`, "gu");
const opencodeHead = new RegExp(`^opencode${space}+run`, "u");
const permissionsAssignment = /(?:^|\s)OPENCODE_CONFIG_CONTENT=/u;
const pinnedModel = /^[^\s/#]+\/[^\s#]+#[^\s#]+$/u;

const hooksOffPrefix = new RegExp(
  `(?:^|[\\s;&|(])AGENT_HOOKS=0(?:${space}+[A-Za-z_]${word}*=\\S*)*${space}+$`,
  "u",
);

const deliveryVerb = `(?:stages?|commits?${boundary}(?!${space}+to${boundary})|push(?:es)?${boundary}(?!${space}+back${boundary})|posts?)${boundary}(?!-)`;
const deliveryRestatement = new RegExp(
  `${wordStart}(?:never|do not|don't)${space}+${deliveryVerb}|${wordStart}the (?:operator|human) (?:${word}+, )*${deliveryVerb}|${wordStart}no commits?, no push(?:es)?${boundary}`,
  "iu",
);

const deliveryDelegate = new RegExp(
  `${wordStart}(?:delegates?|subagents?|arms?|workers?)${boundary}`,
  "iu",
);

const deliverySkipFiles = new Set([
  "skills/playbook/references/delivery.md",
  "skills/playbook/playbooks/handing-back.md",
  "skills/playbook/playbooks/babysit.md",
  "skills/playbook/playbooks/pause-safely.md",
]);

const deliverySkipDirs = ["agents/", "skills/how/", "skills/interrogate/", "skills/blast-radius/"];
const builtinAgents = new Set(["general-purpose", "Explore", "Plan", "claude"]);
const commandEnd = new RegExp(
  `^(?:<<|\x60|${space}-${space}|${space}>${space}|${space}2>|;|&&|\\|\\||${space}\\|${space})`,
  "u",
);

export const playbookCap = 14300;
const plansCap = 22000;

const skillCaps = [
  ["skills/playbook/SKILL.md", playbookCap],
  ["skills/plans/SKILL.md", plansCap],
] as const;

const plansDeliverySections: ReadonlyMap<string, RegExp> = new Map([
  ["skills/plans/references/do.md", /^## \/plans do(?![\p{L}\p{N}_])/u],
  ["skills/plans/references/review.md", /^## \/plans review(?![\p{L}\p{N}_])/u],
]);

const helpCache = new Map<string, string | ReadFailure>();
let helpFailureReported = false;

function readText(path: string): string {
  return textMode(readFileSync(path));
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function isDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function listdir(path: string): string[] {
  return isDirectory(path) ? readdirSync(path).sort(codePointOrder) : [];
}

function* walk(path: string, extensions: readonly string[]): Generator<string> {
  const entries = listdir(path);
  for (const name of entries)
    if (isFile(join(path, name)) && extensions.some((extension) => name.endsWith(extension)))
      yield join(path, name);

  for (const name of entries)
    if (name !== "node_modules" && name !== ".git" && isDirectory(join(path, name)))
      yield* walk(join(path, name), extensions);
}

function* markdownFiles(root: string): Generator<string> {
  for (const base of ["skills", "agents"]) yield* walk(join(root, base), [".md"]);
  yield* walk(join(root, "apps/docs/content"), [".md", ".mdx"]);
  yield* walk(join(root, ".tegami"), [".md"]);

  for (const name of ["README.md", "CONTRIBUTING.md", "AGENTS.md"])
    if (isFile(join(root, name))) yield join(root, name);
}

function parseFrontmatter(path: string, text: string, report: Report): Mapping | undefined {
  const frontmatter = readFrontmatter(text, Bun.YAML.parse);
  if (frontmatter.kind === "mapping") return frontmatter;

  const message =
    frontmatter.kind === "missing"
      ? "no frontmatter"
      : frontmatter.kind === "unclosed"
        ? "frontmatter never closes"
        : frontmatter.kind === "invalid"
          ? `frontmatter does not parse: ${splitlines(frontmatter.message)[0]}`
          : "frontmatter is not a mapping";

  report(path, 1, message);
}

function checkExtensionKeys(
  path: string,
  data: Record<string, unknown>,
  lines: ReadonlyMap<string, number>,
  report: Report,
): void {
  if (Object.hasOwn(data, "optional") && data.optional !== true)
    report(path, lines.get("optional") ?? 1, "optional must be true");

  if (Object.hasOwn(data, "requires"))
    if (data.optional !== true)
      report(path, lines.get("requires") ?? 1, "requires needs optional: true");
    else if (data.requires !== "prs")
      report(path, lines.get("requires") ?? 1, "an optional skill's requires must be prs");
}

function checkFrontmatter(
  path: string,
  expectedName: string,
  skill: boolean,
  report: Report,
): Mapping | undefined {
  const text = readText(path);
  const frontmatter = parseFrontmatter(path, text, report);
  if (!frontmatter) return;

  const { data, lines } = frontmatter;
  for (const key of ["name", "description"])
    if (typeof data[key] !== "string" || !data[key].trim())
      report(path, 1, `frontmatter missing ${key}`);

  if (data.name !== expectedName)
    report(
      path,
      1,
      `name is ${JSON.stringify(data.name ?? null)}, directory says ${JSON.stringify(expectedName)}`,
    );

  for (const key of ["mode", "icon", "color", "reminder"])
    if (Object.hasOwn(data, key))
      report(path, 1, `frontmatter key ${key} is a Cursor chat-mode key, unsupported here`);

  if (skill) checkExtensionKeys(path, data, lines, report);

  return frontmatter;
}

function isMirrorPolicy(text: string): boolean {
  let data: unknown;
  try {
    data = Bun.YAML.parse(text);
  } catch {
    return false;
  }

  if (data === null || typeof data !== "object" || Array.isArray(data)) return false;

  const { policy, ...rest } = data as Record<string, unknown>;
  if (Object.keys(rest).length || policy === null || typeof policy !== "object") return false;

  const { allow_implicit_invocation: allow, ...extra } = policy as Record<string, unknown>;
  return allow === false && !Object.keys(extra).length;
}

function checkCodexMirror(
  directory: string,
  skill: string,
  { data, lines }: Mapping,
  report: Report,
): void {
  const flag = data["disable-model-invocation"];
  const handInvoked = flag === true || (typeof flag === "string" && flag.trim() === "true");
  const mirror = join(directory, "agents/openai.yaml");
  if (handInvoked && isFile(mirror)) {
    if (!isMirrorPolicy(readText(mirror)))
      report(mirror, 0, "mirror must hold only policy with allow_implicit_invocation: false");

    return;
  }

  if (!handInvoked && !isFile(mirror)) return;

  if (handInvoked)
    report(
      skill,
      lines.get("disable-model-invocation") ?? 1,
      "disable-model-invocation: true without agents/openai.yaml",
    );
  else report(mirror, 0, "mirror without disable-model-invocation: true in SKILL.md");
}

function checkSkills(root: string, report: Report): void {
  for (const name of listdir(join(root, "skills"))) {
    const directory = join(root, "skills", name);
    if (!isDirectory(directory)) continue;

    const reviewer = join(directory, "reviewer.conf");
    if (isFile(reviewer) && !isFile(join(directory, "reviewer.ts")))
      report(reviewer, 0, "no reviewer.ts");

    const skill = join(directory, "SKILL.md");
    if (!isFile(skill)) {
      report(directory, 0, "no SKILL.md");
      continue;
    }

    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name))
      report(directory, 0, "directory name is not lowercase-hyphen");

    const frontmatter = checkFrontmatter(skill, name, true, report);
    if (frontmatter) checkCodexMirror(directory, skill, frontmatter, report);
  }
}

function checkSkillCaps(root: string, report: Report): void {
  for (const [local, cap] of skillCaps) {
    const path = join(root, local);
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    if (size > cap) report(path, 0, `${size} bytes, cap ${cap}: move detail to references/ or cut`);
  }
}

function checkNotice(root: string, report: Report): void {
  const path = join(root, "NOTICE");
  if (!isFile(path)) {
    report(path, 0, "no NOTICE file");
    return;
  }

  const lines = splitlines(readText(path));

  let entry: string | undefined;
  let paths = false;
  for (const [index, line] of lines.entries()) {
    if (/^\S/u.test(line)) {
      entry = /^ {2}\S/u.test(lines[index + 1] ?? "") ? line : undefined;
      paths = false;
      continue;
    }

    if (entry === undefined) continue;

    const target =
      line.match(/^ {2}License Text: (.+)$/u)?.[1] ??
      (paths ? line.match(/^ {4}(\S.*)$/u)?.[1] : undefined);

    paths = line === "  Paths:" || (paths && /^ {4}\S/u.test(line));

    if (target === undefined) continue;

    if (relative(root, resolve(root, target)).startsWith(".."))
      report(path, index + 1, `${entry} names ${target}, which is outside the repository`);
    else if (!existsSync(join(root, target)))
      report(path, index + 1, `${entry} names ${target}, which does not exist`);
  }
}

function agentNames(root: string, report: Report): Set<string> {
  const names = new Set<string>();
  for (const name of listdir(join(root, "agents")))
    if (name.endsWith(".md")) {
      checkFrontmatter(join(root, "agents", name), name.slice(0, -3), false, report);
      names.add(name.slice(0, -3));
    }

  return names;
}

function skillRoot(root: string, path: string): string {
  let directory = dirname(path);
  while (directory.startsWith(root) && directory !== root) {
    if (isFile(join(directory, "SKILL.md"))) return directory;
    directory = dirname(directory);
  }

  return root;
}

function checkPaths(root: string, path: string, text: string, report: Report): void {
  for (const [index, line] of splitlines(text).entries())
    for (const match of line.matchAll(/`([^`\n]+?\.(?:md|sh|tsv|ts|py|json))`/gu)) {
      const ref = match[1]!;
      if (!ref.includes("/") || /^(?:http|~|\$|\/|<|\.claude)/.test(ref) || /[<>*$ ]/.test(ref))
        continue;

      const bases = [dirname(path), skillRoot(root, path), root, join(root, "skills/playbook")];
      const first = ref.split("/")[0]!;
      if (
        (first === ".." || bases.some((base) => isDirectory(join(base, first)))) &&
        !bases.some((base) => existsSync(join(base, ref)))
      )
        report(path, index + 1, `path \`${ref}\` does not resolve`);
    }
}

function checkAgents(path: string, text: string, known: Set<string>, report: Report): void {
  for (const [index, line] of splitlines(text).entries()) {
    const names = [
      ...line.matchAll(/`((?:codex|fable|opus)-[a-z0-9-]+)`/gu),
      ...line.matchAll(
        new RegExp(`subagent_type["'\x60]?:?${space}*["'\x60]([A-Za-z0-9-]+)`, "gu"),
      ),
    ];

    for (const match of names)
      if (!known.has(match[1]!) && !builtinAgents.has(match[1]!))
        report(path, index + 1, `agent \`${match[1]}\` does not exist in agents/`);
  }
}

function checkDashes(path: string, text: string, report: Report): void {
  for (const [index, line] of splitlines(text).entries())
    for (const [char, name] of [
      ["\u2014", "em dash"],
      ["\u2013", "en dash"],
    ])
      if (line.includes(char!)) report(path, index + 1, name!);
}

function checkDeliveryRestatements(root: string, path: string, text: string, report: Report): void {
  const local = relative(root, path);
  if (
    deliverySkipFiles.has(local) ||
    deliverySkipDirs.some((directory) => local.startsWith(directory))
  )
    return;

  const ownSection = plansDeliverySections.get(local);

  let plansTail = false;
  for (const [index, line] of splitlines(text).entries()) {
    if (line.startsWith("## ")) plansTail = ownSection?.test(line) ?? false;
    if (plansTail) continue;

    for (const sentence of line.split(new RegExp(`(?<=[.;:])${space}+`, "u")))
      if (deliveryRestatement.test(sentence) && !deliveryDelegate.test(sentence)) {
        report(
          path,
          index + 1,
          "restates the owner delivery rule, point at references/delivery.md",
        );

        break;
      }
  }
}

export function commandHead(
  command: string,
  bracketAlternatives = false,
  descriptionColumn = false,
): string {
  let quote: string | undefined;
  let brackets = 0;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (char === "\\" && quote !== "'") {
      index++;
      continue;
    }

    if (quote) {
      if (char === quote) quote = undefined;
    } else if (bracketAlternatives && char === "[") brackets++;
    else if (bracketAlternatives && char === "]") brackets = Math.max(0, brackets - 1);
    else if (
      descriptionColumn &&
      index > 0 &&
      /\S/u.test(command[index - 1]!) &&
      command.slice(index).startsWith("  ")
    )
      return command.slice(0, index);
    else if (
      commandEnd.test(command.slice(index)) &&
      !(brackets > 0 && new RegExp(`^${space}\\|${space}`, "u").test(command.slice(index)))
    )
      return command.slice(0, index);
    else if (char === '"' || char === "'") quote = char;
  }

  return command;
}

function* invocations(text: string, pattern: RegExp): Generator<Invocation> {
  const lines = splitlines(text);
  for (let index = 0; index < lines.length; index++) {
    let last = index;
    for (const match of lines[index]!.matchAll(pattern)) {
      let command = lines[index]!.slice(match.index);
      let next = index;
      while (command.trimEnd().endsWith("\\") && next + 1 < lines.length)
        command = `${command.trimEnd().slice(0, -1)} ${lines[++next]}`;

      last = Math.max(last, next);

      try {
        yield { line: index + 1, start: match.index, tokens: shlex(commandHead(command)) };
      } catch {
        continue;
      }
    }

    index = last;
  }
}

function flagKnown(flag: string, help: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[\\s,])${escaped}([\\s,=<]|$)`, "mu").test(help);
}

function codexHelp(sub: string): string | ReadFailure {
  const cached = helpCache.get(sub);
  if (cached !== undefined) return cached;

  const result = readSync(["codex", ...(sub ? [sub] : []), "--help"], { deadline: 5000 });
  const help = result.ok ? textMode(result.bytes) + result.stderr : result.failure;
  helpCache.set(sub, help);

  return help;
}

function checkCodex(path: string, text: string, report: Report): void {
  if (helpFailureReported || !Bun.which("codex")) return;

  for (const { line, tokens } of invocations(text, codexInvocation)) {
    if (codexSubcommand(tokens) === undefined) continue;

    let sub = "";
    for (const token of tokens.slice(1)) {
      if ((token === "exec" || token === "review") && !sub) {
        sub = token;
        continue;
      }

      if (!token.startsWith("-") || token === "-" || token === "--") continue;

      const flag = token.split("=")[0]!;
      const help = codexHelp(sub);
      if (typeof help !== "string") {
        helpFailureReported = true;
        report(path, line, describe(help));
        return;
      }

      if (!flagKnown(flag, help))
        report(path, line, `${sub ? `codex ${sub}` : "codex (global)"} does not accept ${flag}`);
    }
  }
}

function codexOptions(tokens: string[]): string[] {
  const terminator = tokens.indexOf("--");
  return terminator === -1 ? tokens : tokens.slice(0, terminator);
}

function configOverrides(tokens: string[]): Map<string, string> {
  const options = codexOptions(tokens);
  const overrides = new Map<string, string>();
  for (let index = 0; index < options.length; index++) {
    const token = options[index]!;

    let override: string | undefined;
    if (token === "-c" || token === "--config") override = options[++index];
    else if (token.startsWith("--config=")) override = token.slice("--config=".length);

    const split = override?.indexOf("=") ?? -1;
    if (split > 0)
      overrides.set(
        override!.slice(0, split),
        override!.slice(split + 1).replace(/^["']+|["']+$/g, ""),
      );
  }

  return overrides;
}

function configValue(tokens: string[], name: string): string | undefined {
  return configOverrides(tokens).get(name);
}

function codexSubcommand(tokens: string[]): string | undefined {
  if (
    tokens.length < 2 ||
    (!tokens[1]!.startsWith("-") && tokens[1] !== "exec" && tokens[1] !== "review")
  )
    return;

  return tokens.slice(1).find((token) => token === "exec" || token === "review");
}

function codexModel(tokens: string[]): string | undefined {
  const options = codexOptions(tokens);
  for (const [index, token] of options.entries())
    if ((token === "-m" || token === "--model") && index + 1 < options.length)
      return options[index + 1];

  return configValue(tokens, "model");
}

function codexSandbox(tokens: string[]): string | undefined {
  const options = codexOptions(tokens);
  for (const [index, token] of options.entries()) {
    if ((token === "-s" || token === "--sandbox") && index + 1 < options.length)
      return options[index + 1];

    if (token.startsWith("--sandbox=")) return token.slice("--sandbox=".length);
  }

  return;
}

function checkCodexHooks(path: string, text: string, report: Report): void {
  const lines = splitlines(text);
  for (const { line, start, tokens } of invocations(text, codexInvocation)) {
    const sub = codexSubcommand(tokens);
    if (sub === "review") {
      const sandbox = configValue(tokens, "sandbox_mode");
      if (sandbox === undefined)
        report(path, line, "codex review invocation does not pin its sandbox with -c sandbox_mode");
      else if (sandbox !== "read-only")
        report(
          path,
          line,
          `codex review invocation pins sandbox_mode ${sandbox}, a review arm runs read-only`,
        );
    }

    if (sub !== "exec") continue;

    let before = lines[line - 1]!.slice(0, start);
    if (line >= 2 && !before.trim() && lines[line - 2]!.trimEnd().endsWith("\\"))
      before = `${lines[line - 2]!.trimEnd().slice(0, -1)} `;

    const prefix = hooksOffPrefix.test(before);
    const sandbox = codexSandbox(tokens);
    if (sandbox === undefined)
      report(path, line, "codex exec invocation does not pin its sandbox with -s");

    if (sandbox === "read-only" && !prefix)
      report(path, line, "codex exec read-only invocation lacks the AGENT_HOOKS=0 prefix");

    if (sandbox === "workspace-write" && prefix)
      report(
        path,
        line,
        "codex exec workspace-write invocation carries AGENT_HOOKS=0, which turns its edit hooks off",
      );
  }
}

function lastCommand(prefix: string): string {
  let quote: string | undefined;
  let begin = 0;
  for (let index = 0; index < prefix.length; index++) {
    const char = prefix[index]!;
    if (char === "\\" && quote !== "'") index++;
    else if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ";" || char === "|" || (char === "&" && prefix[index + 1] === "&"))
      begin = index + 1;
  }

  return prefix.slice(begin);
}

function checkClaude(path: string, text: string, report: Report): void {
  const lines = splitlines(text);
  for (let index = 0; index < lines.length; index++) {
    let line = lines[index]!;
    const number = index + 1;

    while (line.trimEnd().endsWith("\\") && index + 1 < lines.length)
      line = line.trimEnd().slice(0, -1) + " " + lines[++index];

    for (const match of line.matchAll(/\bclaude(?=\s)/gu)) {
      const command = line.slice(match.index).split(/[`;|]|&&/u, 1)[0]!;
      if (!/(?:^|\s)(?:-p|--print)(?=\s|=|$)/u.test(command)) continue;
      if (
        command === "claude -p" &&
        line[match.index - 1] === "`" &&
        line[match.index + command.length] === "`"
      )
        continue;

      let tokens: string[];
      try {
        tokens = shlex(command);
      } catch {
        report(path, number, "malformed Claude invocation");
        continue;
      }

      const model = tokens[3] ?? "";
      const effort = tokens[5] ?? "";
      const expected = claudeArgv(model, effort, "<run-id>");
      if (
        !model.startsWith("claude-") ||
        !supportedTier(model, undefined) ||
        !["low", "medium", "high"].includes(effort) ||
        tokens.length !== expected.length ||
        tokens.some((token, i) => token !== expected[i])
      )
        report(
          path,
          number,
          "unsafe Claude reader invocation, use the pinned command in claude.md",
        );
    }
  }
}

function checkOpencode(path: string, text: string, report: Report): void {
  const lines = splitlines(text);
  for (const { line, start, tokens } of invocations(text, opencodeRun)) {
    const after = lines[line - 1]!.slice(start).replace(opencodeHead, "");
    if (tokens.length <= 2 && after.startsWith("\x60")) continue;

    const terminator = tokens.indexOf("--");
    const options = terminator === -1 ? tokens : tokens.slice(0, terminator);
    if (options.some((token) => token === "--variant" || token.startsWith("--variant=")))
      report(path, line, "opencode run takes no --variant, pin it as -m provider/model#variant");

    let model: string | undefined;
    for (const [index, token] of options.entries()) {
      if (token === "-m" || token === "--model") model = options[index + 1] ?? "";
      else if (token.startsWith("--model=")) model = token.slice("--model=".length);

      if (model !== undefined) break;
    }

    if (model === undefined)
      report(path, line, "opencode run invocation does not pin its model with -m");
    else if (!pinnedModel.test(model))
      report(
        path,
        line,
        `opencode run invocation leaves its variant unpinned: ${model} is not provider/model#variant`,
      );

    let before = lines[line - 1]!.slice(0, start);
    for (let above = line - 2; above >= 0 && lines[above]!.trimEnd().endsWith("\\"); above--)
      before = `${lines[above]!.trimEnd().slice(0, -1)} ${before}`;

    if (!permissionsAssignment.test(lastCommand(before)))
      report(
        path,
        line,
        "opencode run invocation does not pin its permissions with OPENCODE_CONFIG_CONTENT",
      );
    else if (!options.includes("--standalone"))
      report(
        path,
        line,
        "opencode run invocation lacks --standalone, so OPENCODE_CONFIG_CONTENT never reaches its server",
      );

    if (!options.includes("--auto"))
      report(path, line, "opencode run invocation lacks --auto, so it waits on the operator");
  }
}

function tableCells(line: string): string[] {
  return line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.replace(/^[ `]+|[ `]+$/g, ""));
}

function codexEfforts(root: string, report: Report): Efforts | undefined {
  const path = join(root, "skills/playbook/references/codex-arms.md");
  if (!isFile(path)) {
    report(path, 0, "reference file is missing");
    return;
  }

  const text = readText(path);
  const lines = splitlines(text);
  const header = lines.findIndex(
    (line) => JSON.stringify(tableCells(line)) === JSON.stringify(["tier", "-m", "effort", "use"]),
  );

  if (header === -1) {
    report(path, 0, "tier effort table is missing");
    return;
  }

  const models = new Map<string, Set<string>>();
  const tiers = new Set<string>();
  for (let index = header + 2; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line.startsWith("|")) break;

    const cells = tableCells(line);
    if (cells.length < 4) {
      report(path, index + 1, "tier effort row needs four cells");
      continue;
    }

    const model = cells[1]!;
    const effort = cells[2]!;
    const tier = armTiers.find((name) => name === cells[0]);
    if (tier) {
      const profile = codexProfiles[tier];
      if (tiers.has(tier) || model !== profile.model || effort !== profile.effort)
        report(
          path,
          index + 1,
          `expected one ${tier} row with ${profile.model} at ${profile.effort}`,
        );

      tiers.add(tier);
    }

    const expected = models.get(model) ?? new Set<string>();
    expected.add(effort);
    models.set(model, expected);
  }

  if (tiers.size || isFile(join(root, "skills/playbook/references/roles.md")))
    for (const tier of armTiers) if (!tiers.has(tier)) report(path, 0, `missing ${tier} profile`);

  for (const { tokens } of invocations(text, codexInvocation))
    if (codexSubcommand(tokens) === "review") {
      const review = configValue(tokens, "model_reasoning_effort");
      if (review !== undefined) return { models, review };
    }

  report(path, 0, "review effort is missing");
  return;
}

function checkCodexEffort(path: string, text: string, efforts: Efforts, report: Report): void {
  for (const { line, tokens } of invocations(text, codexInvocation)) {
    const sub = codexSubcommand(tokens);
    if (sub === undefined) continue;

    const effort = configValue(tokens, "model_reasoning_effort");
    if (effort === undefined) {
      report(path, line, `codex ${sub} invocation does not pin model_reasoning_effort`);
      continue;
    }

    const model = codexModel(tokens);
    const expected =
      (model === undefined ? undefined : efforts.models.get(model)) ??
      (sub === "review" && model === undefined ? new Set([efforts.review]) : undefined);

    if (expected && !expected.has(effort))
      report(
        path,
        line,
        `codex ${sub} invocation pins ${effort}, but ${model || "review"} requires ${[...expected].sort(codePointOrder).join(" or ")}`,
      );
  }
}

function checkCommand(command: string, verbs: readonly Verb[], fenced: boolean): string[] {
  let tokens: string[];
  try {
    tokens = shlex(commandHead(command, true, fenced));
  } catch {
    return [];
  }

  while (tokens[0] === "--help" || tokens[0] === "--root")
    tokens = tokens.slice(tokens[0] === "--root" ? 2 : 1);

  if (tokens[0]?.startsWith("-") && tokens[0] !== "-")
    return [`renga does not accept ${tokens[0]}`];

  const words: string[] = [];
  for (const token of tokens) {
    if (!/^[a-z][a-z-]*$/.test(token)) break;
    words.push(token);
  }

  if (words.length === 0) return [];

  const matches = verbs
    .filter((verb) => verb.name.every((part, index) => part === words[index]))
    .sort((left, right) => right.name.length - left.name.length);

  const matched = matches[0];
  const namespace = verbs.filter((verb) => words.every((part, index) => part === verb.name[index]));
  if (!matched && namespace.length === 0) return [`unknown verb renga ${words.join(" ")}`];

  const name = matched ? matched.name.join(" ") : words.join(" ");
  const usage = matched ? matched.usage : namespace.map((verb) => verb.usage).join("\n");
  const flagUsage = usage.replace(/[[()\]|]/g, " ");

  const errors: string[] = [];
  for (const token of tokens.slice(matched ? matched.name.length : words.length))
    for (const part of token.replace(/[[()\],]/g, "").split("|")) {
      const flag = part.split("=")[0]!;
      if (flag === "--") return errors;
      if (flag.startsWith("-") && flag !== "-" && flag !== "--help" && !flagKnown(flag, flagUsage))
        errors.push(`renga ${name} does not accept ${flag}`);
    }

  return errors;
}

export function checkCommands(
  text: string,
  verbs: readonly Verb[],
): { line: number; message: string }[] {
  const errors: { line: number; message: string }[] = [];
  const lines = splitlines(text);

  let fence: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/u);
    if (marker) {
      if (fence === undefined) fence = marker[1]!;
      else if (
        marker[1]![0] === fence[0] &&
        marker[1]!.length >= fence.length &&
        marker[2]!.trim() === ""
      )
        fence = undefined;

      continue;
    }

    const starts: { start: number; command: string }[] = [];
    const bare = fence === undefined ? null : line.match(/^\s*(?:\$ )?renga ([a-z-][^\n]*)/u);
    if (bare) starts.push({ start: line.indexOf("renga "), command: bare[1]! });

    for (const match of line.matchAll(/`renga ([a-z-][^`\n]*)(?:`|(?<=\\)$)/gu))
      if ((line.slice(0, match.index).match(/`/g)?.length ?? 0) % 2 === 0)
        starts.push({ start: match.index, command: match[1]! });

    for (const match of line.matchAll(
      /(^|[\s`("])(?:["'](?:<[^>]+>|[^\s`"'])*bin\/renga["']|(?:<[^>]+>|[^\s`"'])*?bin\/renga)(?=\s|`|$)/gu,
    )) {
      const position = match.index + match[1]!.length;
      const quoted = line[position - 1] === '"';
      const inline = (line.slice(0, position).match(/`/g)?.length ?? 0) % 2 === 1;
      if (!fence && !inline && !quoted && line[position] !== '"') continue;

      let command = line.slice(match.index + match[0].length);
      if (quoted) command = command.split('"', 1)[0]!;

      starts.push({ start: position, command });
    }

    let last = index;
    for (const start of starts.sort((left, right) => left.start - right.start)) {
      let command = start.command;
      let next = index;
      while (command.trimEnd().endsWith("\\") && next + 1 < lines.length)
        command = `${command.trimEnd().slice(0, -1).trimEnd()} ${lines[++next]!.trim()}`;

      last = Math.max(last, next);

      for (const message of checkCommand(command, verbs, fence !== undefined))
        errors.push({ line: index + 1, message });
    }

    index = last;
  }

  return errors;
}

function checkScriptPaths(root: string, path: string, text: string, report: Report): void {
  for (const [index, line] of splitlines(text).entries())
    for (const match of line.matchAll(
      /(<[^>]+>|~\/\.agents\/skills)\/[^\s`"'(),;<>]+?\.(?:sh|py)(?![\p{L}\p{N}_/]|\.[\p{L}\p{N}_/])/gu,
    )) {
      const ref = match[0];
      const base = match[1];
      const directory =
        base === "<skill>"
          ? skillRoot(root, path)
          : base === "<playbook>"
            ? join(root, "skills/playbook")
            : base === "~/.agents/skills"
              ? join(root, "skills")
              : ["<renga checkout>", "<repo>", "<root>"].includes(base!)
                ? root
                : undefined;

      if (directory === undefined) continue;

      const target = resolve(directory, ref.slice(base!.length + 1));
      if (existsSync(target)) continue;

      const verb = retiredScripts.get(relative(root, target));
      report(
        path,
        index + 1,
        `script ${ref} does not exist${verb ? `, ported to renga ${verb}` : ""}`,
      );
    }
}

export function check(root: string, registry: Registry): string[] {
  root = resolve(root);
  helpFailureReported = false;
  for (const [sub, help] of helpCache) if (typeof help !== "string") helpCache.delete(sub);

  const errors: string[] = [];
  const report: Report = (path, line, message) => {
    errors.push(`${relative(root, path)}:${line ? `${line}:` : ""} ${message}`);
  };

  checkSkills(root, report);
  checkSkillCaps(root, report);
  checkNotice(root, report);
  const known = agentNames(root, report);
  const efforts = codexEfforts(root, report);
  for (const path of markdownFiles(root)) {
    const text = readText(path);
    checkPaths(root, path, text, report);
    checkAgents(path, text, known, report);
    checkDashes(path, text, report);
    checkDeliveryRestatements(root, path, text, report);

    checkCodex(path, text, report);
    checkCodexHooks(path, text, report);
    checkClaude(path, text, report);
    checkOpencode(path, text, report);
    if (efforts) checkCodexEffort(path, text, efforts, report);

    for (const { line, message } of checkCommands(text, registry.verbs))
      report(path, line, message);

    checkScriptPaths(root, path, text, report);
  }

  for (const path of walk(join(root, "evals"), [".md"]))
    for (const { line, message } of checkCommands(readText(path), registry.verbs))
      report(path, line, message);

  return errors;
}
