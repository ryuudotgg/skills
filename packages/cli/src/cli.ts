import { dirname, join, resolve } from "node:path";
import { hooks } from "./areas/hooks.ts";
import { syncAbandoned } from "./hub/abandoned.ts";
import { projectArguments } from "./plans/project-arguments.ts";
import { plansDir } from "./plans/paths.ts";
import type { Area, Context } from "./registry.ts";

const entryArgs = process.argv.slice(2);
const hookArgs = entryArgs[0] === "--root" ? entryArgs.slice(2) : entryArgs;
const preToolEntry = import.meta.main && hookArgs[0] === "hook" && hookArgs[1] === "pre-tool-use";

export const areas: readonly Area[] = preToolEntry
  ? [hooks]
  : await Promise.all([
      import("./areas/plans.ts").then((area) => area.plans),
      import("./areas/round.ts").then((area) => area.round),
      import("./areas/review.ts").then((area) => area.review),
      import("./areas/pr.ts").then((area) => area.pr),
      import("./areas/stack.ts").then((area) => area.stack),
      Promise.resolve(hooks),
      import("./areas/dash.ts").then((area) => area.dash),
      import("./areas/hub.ts").then((area) => area.hub),
      import("./areas/sessions.ts").then((area) => area.sessions),
      import("./areas/install.ts").then((area) => area.install),
      import("./areas/tools.ts").then((area) => area.tools),
    ]);

export const suites = areas.flatMap((area) => area.suites);
const verbs = areas.flatMap((area) => area.verbs);
const repo = resolve(import.meta.dir, "../../..");

function usage(): string {
  return `usage: renga [--root <skills dir>] <verb>\n\n${verbs.map((verb) => verb.usage).join("\n")}\n`;
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = [...argv];

  let root = join(repo, "skills");
  if (args[0] === "--root") {
    args.shift();

    const value = args.shift();
    if (!value || value.startsWith("--")) {
      process.stderr.write(`--root needs a skills directory\n${usage()}`);
      return 2;
    }

    root = resolve(value);
  }

  if (args[0] === "--help") {
    process.stdout.write(usage());
    return 0;
  }

  const verb = verbs.find((entry) => entry.name.every((word, index) => args[index] === word));
  if (!verb) {
    process.stderr.write(usage());
    return 2;
  }

  const rest = args.slice(verb.name.length);
  if (rest.length === 1 && rest[0] === "--help" && verb.ownsHelp !== true) {
    process.stdout.write(`${verb.usage}\n`);
    return 0;
  }

  const ctx: Context = {
    root,
    repo: dirname(root),
    bin: join(repo, "skills/playbook/bin/renga"),
    verbs,
    suites,
  };

  let code: number;
  try {
    code = await verb.run(projectArguments(plansDir(), verb.name, rest), ctx);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    code = 1;
  }

  if (verb.sync === true) await syncAfterWrite();
  return code;
}

async function syncAfterWrite(): Promise<void> {
  try {
    const { hubSetting } = await import("./hub/network.ts");
    if (hubSetting(process.env, "HUB_URL") === undefined) return;

    const { shortSyncWithin } = await import("./hub/sync.ts");
    await shortSyncWithin(process.env);
  } catch {}
}

if (import.meta.main) {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });

  process.exitCode = await main(process.argv.slice(2));
  if (syncAbandoned()) process.exit(process.exitCode);
}
