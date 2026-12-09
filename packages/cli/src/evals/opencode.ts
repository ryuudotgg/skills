import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { agentContent, installOpenCodeCommands, pluginStub } from "../install/opencode.ts";
import { isDirectory, isFile } from "../io.ts";
import { object, type RecordObject } from "../sessions/jsonl.ts";
import { shellQuote } from "../shell.ts";
import { leadHome, restoreOperator } from "./home.ts";

export type OpenCodeLead = {
  bin: string;
  repo: string;
  out: string;
  cli: readonly string[];
  plugin: string;
  skills: string;
  agents: string;
  names: readonly string[];
  instructions: string;
  prompt: string;
  env: NodeJS.ProcessEnv;
  operator: NodeJS.ProcessEnv;
};

let carried: Buffer | null | undefined;
export function forgetSignIn(): void {
  carried = undefined;
}

function pluginLoads(lead: OpenCodeLead, cli: string): boolean {
  const plugin = lead.plugin;
  if (!isFile(plugin)) return false;

  const check = `const loaded = await import(${JSON.stringify(pathToFileURL(plugin).href)});\nconst plugin = loaded.createPlugin({ cli: ${JSON.stringify(cli)} });\nprocess.exit(typeof plugin?.setup === "function" ? 0 : 1);\n`;
  return quiet(lead, [process.execPath, "-e", check], lead.out, lead.env).exitCode === 0;
}

function translateAgents(lead: OpenCodeLead, config: string): string | null {
  mkdirSync(join(config, "agents"), { recursive: true });
  if (!isDirectory(lead.agents)) return null;

  for (const name of readdirSync(lead.agents).sort()) {
    if (name.startsWith(".") || !name.endsWith(".md")) continue;

    try {
      const content = agentContent(readFileSync(join(lead.agents, name), "utf8"));
      writeFileSync(join(config, "agents", name), content);
    } catch (error) {
      return `agents/${name} does not translate for OpenCode: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  return null;
}

function quiet(
  lead: OpenCodeLead,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  stdin?: Buffer,
) {
  const result = Bun.spawnSync(argv, { cwd, env, stdin, stderr: "pipe" });
  if (result.stderr.length) appendFileSync(join(lead.out, "stderr.log"), result.stderr);
  return result;
}

function credentialList(text: Buffer): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(text.toString());
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function operatorSignIn(lead: OpenCodeLead): Buffer | null | string {
  const home = lead.operator.HOME;
  if (!home || !isDirectory(home)) return null;

  // OpenCode records the directory of every command as a project, and the operator's home is already one.
  const exported = quiet(lead, [lead.bin, "auth", "export"], home, lead.operator);
  const list = exported.exitCode === 0 ? credentialList(exported.stdout) : null;
  if (!list)
    return `could not read your OpenCode sign-in: opencode auth export exited ${exported.exitCode}`;

  return list.length ? exported.stdout : null;
}

function prepare(lead: OpenCodeLead, state: string, env: NodeJS.ProcessEnv): string | null {
  const config = join(state, "config/opencode");
  mkdirSync(join(config, "plugins"), { recursive: true });

  const untranslated = translateAgents(lead, config);
  if (untranslated) return untranslated;

  const skipped = installOpenCodeCommands(config, lead.skills, lead.names).find((line) =>
    line.startsWith("skip"),
  );

  if (skipped) return `could not write the OpenCode commands: ${skipped}`;
  if (lead.instructions) writeFileSync(join(config, "AGENTS.md"), `${lead.instructions}\n`);

  const cli = join(state, "renga");
  writeFileSync(
    cli,
    `#!/bin/sh\n${restoreOperator(lead.operator)}exec ${lead.cli.map(shellQuote).join(" ")} "$@"\n`,
    { mode: 0o755 },
  );

  if (!pluginLoads(lead, cli)) return `the OpenCode plugin at ${lead.plugin} does not load`;

  writeFileSync(join(config, "plugins/renga.ts"), pluginStub(lead.plugin, cli));

  if (carried === undefined) {
    const signIn = operatorSignIn(lead);
    if (typeof signIn === "string") return signIn;
    carried = signIn;
  }

  if (!carried) return null;

  const imported = quiet(
    lead,
    [lead.bin, "auth", "import", "--standalone"],
    lead.repo,
    env,
    carried,
  );

  return imported.exitCode === 0 ? null : "could not copy your OpenCode sign-in into the run";
}

function leadSession(events: string): string | null {
  for (const line of readFileSync(events, "utf8").split("\n")) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }

    if (object(record) && typeof record.sessionID === "string") return record.sessionID;
  }

  return null;
}

function children(session: RecordObject): string[] {
  const found: string[] = [];
  for (const message of Array.isArray(session.messages) ? session.messages : []) {
    if (!object(message)) continue;

    if (object(message.metadata) && typeof message.metadata.childID === "string")
      found.push(message.metadata.childID);

    for (const part of Array.isArray(message.content) ? message.content : [])
      if (object(part) && object(part.state) && object(part.state.metadata)) {
        const child = part.state.metadata.sessionID;
        if (typeof child === "string") found.push(child);
      }
  }

  return found;
}

function exportSession(lead: OpenCodeLead, id: string, env: NodeJS.ProcessEnv) {
  const result = quiet(lead, [lead.bin, "session", "export", "--standalone", id], lead.repo, env);
  if (result.exitCode !== 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.toString());
  } catch {
    return null;
  }

  if (!object(parsed) || !object(parsed.info) || parsed.info.id !== id) return null;

  return Array.isArray(parsed.messages) ? parsed : null;
}

function saveSessions(lead: OpenCodeLead, env: NodeJS.ProcessEnv): string | null {
  const events = join(lead.out, "events.jsonl");
  const first = isFile(events) ? leadSession(events) : null;
  if (first === null) return null;

  const seen = new Set([first]);
  const queue = [first];
  const lines: string[] = [];
  const failed: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    const session = exportSession(lead, id, env);
    if (!session) {
      if (id === first) return null;
      failed.push(id);
      continue;
    }

    lines.push(`${JSON.stringify(session)}\n`);

    for (const child of children(session))
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
  }

  if (!failed.length) {
    writeFileSync(join(lead.out, "transcript.jsonl"), lines.join(""));
    return null;
  }

  writeFileSync(join(lead.out, "transcript.partial.jsonl"), lines.join(""));
  return `could not export the OpenCode sessions ${failed.join(" ")}, partial transcript in transcript.partial.jsonl`;
}

function carryForward(lead: OpenCodeLead, env: NodeJS.ProcessEnv): string | null {
  if (!carried) return null;

  const exported = quiet(lead, [lead.bin, "auth", "export", "--standalone"], lead.repo, env);
  const list = exported.exitCode === 0 ? credentialList(exported.stdout) : null;
  if (list?.length) {
    carried = exported.stdout;
    return null;
  }

  carried = undefined;
  return `could not read the run's OpenCode sign-in after the trial: opencode auth export exited ${exported.exitCode}`;
}

export async function runOpenCode(lead: OpenCodeLead): Promise<number | string> {
  const state = join(lead.out, "opencode-home");
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(lead.out, "stderr.log"), "");

  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(lead.env).filter(([name]) => !name.startsWith("OPENCODE_")),
  );

  Object.assign(env, {
    HOME: leadHome(lead.out, lead.operator),
    XDG_CONFIG_HOME: join(state, "config"),
    XDG_DATA_HOME: join(state, "data"),
    XDG_STATE_HOME: join(state, "state"),
    XDG_CACHE_HOME: join(state, "cache"),
  });

  try {
    const refused = prepare(lead, state, env);
    if (refused) return refused;

    const child = Bun.spawn([lead.bin, "run", "--standalone", "--auto", "--format", "json"], {
      cwd: lead.repo,
      env,
      stdin: new Blob([lead.prompt]),
      stdout: Bun.file(join(lead.out, "events.jsonl")),
      stderr: Bun.file(join(lead.out, "stderr.log")),
    });

    const code = await child.exited;
    const unsaved = saveSessions(lead, env);
    const uncarried = carryForward(lead, env);
    return unsaved ?? uncarried ?? code;
  } finally {
    rmSync(join(state, "data"), { recursive: true, force: true });
  }
}
