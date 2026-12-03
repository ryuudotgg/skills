import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const bin = "/playbook/bin/renga";
const formerBin = "/playbook/bin/skills";
const formerRulesHeader = "# Written by skills install. Edits are replaced on the next run.";

export function formerConfIn(home: string): string {
  return `${home}/.agents/skills.conf`;
}

export function formerConfPath(path: string): string | undefined {
  return path.endsWith("/renga.conf")
    ? `${path.slice(0, -"renga.conf".length)}skills.conf`
    : undefined;
}

export function settled(current: string, former: string): string {
  return !existsSync(current) && existsSync(former) ? former : current;
}

export function renamedConfKeys(content: string): string {
  return content.replace(/^AGENT_RULES_SKILLS_(CONF|GIT_CONFIG|CLI)=/gm, (line, group) =>
    new RegExp(`^AGENT_RULES_RENGA_${group}=`, "m").test(content)
      ? line
      : `AGENT_RULES_RENGA_${group}=`,
  );
}

export function respelledCodexRules(content: string, header: string): string | undefined {
  const [first, ...rest] = content.split("\n");
  if (first !== formerRulesHeader) return undefined;
  return [header, ...rest]
    .join("\n")
    .replaceAll(`${formerBin}"`, `${bin}"`)
    .replaceAll('"skills"', '"renga"');
}

export function formerSpelling(text: string): string | undefined {
  const spelled = text.replaceAll(bin, formerBin).replace(/^Bash\(renga /, "Bash(skills ");
  return spelled === text ? undefined : spelled;
}

export function formerEntries<Values extends { conf: string }>(
  entry: string,
  values: Values,
): [string, Values][] {
  const spelled = formerSpelling(entry);
  if (spelled) return [[spelled, values]];

  const conf = entry.includes("{conf}") ? formerConfPath(values.conf) : undefined;
  return conf ? [[entry, { ...values, conf }]] : [];
}

export function isFormerCliLink(target: string): boolean {
  return target.endsWith(formerBin);
}

export function formerKey(key: string): string {
  if (key.startsWith("renga.")) return `skills.${key.slice("renga.".length)}`;
  const last = key.lastIndexOf(".renga-");
  return `${key.slice(0, last)}.skills-${key.slice(last + ".renga-".length)}`;
}

export function currentKey(key: string): string {
  return key.startsWith("skills.") ? `renga.${key.slice("skills.".length)}` : key;
}

export function formerLauncher(launcher: string): string {
  return join(dirname(launcher), "skills");
}
