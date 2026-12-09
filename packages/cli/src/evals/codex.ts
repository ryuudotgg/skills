import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { hookTable } from "../install/hook-table.ts";
import { addEntries } from "../install/hooks-file.ts";
import type { JsonObject } from "../install/json.ts";
import { isFile } from "../io.ts";
import { object } from "../sessions/jsonl.ts";
import { shellQuote } from "../shell.ts";

export type CodexLead = {
  bin: string;
  repo: string;
  out: string;
  cli: readonly string[];
  instructions: string;
  env: NodeJS.ProcessEnv;
};

function codexHome(lead: CodexLead): string {
  const home = join(lead.out, "codex-home");
  mkdirSync(home);

  const { CODEX_HOME, HOME } = lead.env;
  const operator = CODEX_HOME || (HOME && join(HOME, ".codex"));
  if (operator && isFile(join(operator, "auth.json")))
    symlinkSync(resolve(operator, "auth.json"), join(home, "auth.json"));

  const prefix = [...(HOME ? [`HOME=${shellQuote(HOME)}`] : []), ...lead.cli.map(shellQuote)].join(
    " ",
  );

  const hooks: JsonObject = {};
  addEntries(
    hooks,
    hookTable.map((row) => ({
      event: row.event,
      matcher: row.matcher?.codex,
      command: `${prefix} ${row.target}`,
    })),
  );

  writeFileSync(join(home, "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`);
  return home;
}

export function prepareCodex(lead: CodexLead): { argv: string[]; env: NodeJS.ProcessEnv } {
  const home = join(lead.out, "home");
  mkdirSync(home);

  // A login bash reads its profile from HOME before any startup file can hand the operator's HOME back.
  if (lead.env.HOME)
    writeFileSync(
      join(home, ".bash_profile"),
      `export HOME=${shellQuote(lead.env.HOME)}\nfor file in .bash_profile .bash_login .profile; do\n  if [ -f "$HOME/$file" ]; then . "$HOME/$file"; break; fi\ndone\n`,
    );

  const instructions = lead.instructions
    ? ["-c", `developer_instructions=${JSON.stringify(lead.instructions)}`]
    : [];

  return {
    argv: [
      lead.bin,
      "exec",
      "--json",
      "--sandbox",
      "workspace-write",
      "--add-dir",
      "/tmp",
      // The sandbox keeps a workspace's .git read only unless .git is named as a root itself.
      "--add-dir",
      join(lead.repo, ".git"),
      "-c",
      'approval_policy="never"',
      "-c",
      "sandbox_workspace_write.network_access=true",
      "--disable",
      "plugins",
      "--dangerously-bypass-hook-trust",
      "--cd",
      lead.repo,
      ...instructions,
      "-",
    ],
    env: { ...lead.env, HOME: home, CODEX_HOME: codexHome(lead) },
  };
}

function threadId(events: string): string | null {
  for (const line of readFileSync(events, "utf8").split("\n")) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }

    if (object(record) && record.type === "thread.started" && typeof record.thread_id === "string")
      return record.thread_id;
  }

  return null;
}

export function saveRollout(out: string): void {
  const thread = isFile(join(out, "events.jsonl")) ? threadId(join(out, "events.jsonl")) : null;
  const sessions = join(out, "codex-home/sessions");

  let names: string[] = [];
  try {
    names = readdirSync(sessions, { recursive: true, encoding: "utf8" });
  } catch {}

  const name =
    thread === null ? undefined : names.find((path) => path.endsWith(`-${thread}.jsonl`));

  if (name !== undefined) copyFileSync(join(sessions, name), join(out, "transcript.jsonl"));
}
