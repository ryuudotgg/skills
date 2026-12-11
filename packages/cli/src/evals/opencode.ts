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
import { isDeepStrictEqual } from "node:util";
import { agentContent, installOpenCodeCommands, pluginStub } from "../install/opencode.ts";
import { osReason } from "../install/settings-file.ts";
import { isDirectory, isFile } from "../io.ts";
import { object, type RecordObject } from "../sessions/jsonl.ts";
import { shellQuote } from "../shell.ts";
import { heldSignals, leadHome, restoreOperator } from "./home.ts";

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
  interrupts: NodeJS.Signals[];
};

type Credential = { id: string; integrationID: string; entry: RecordObject };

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
): { exitCode: number; stdout: Buffer } {
  // No auth call may throw between a hand-back's logout and its import, or its recovery never runs.
  let result: { exitCode: number; stdout: Buffer; stderr: Buffer };
  try {
    result = Bun.spawnSync(argv, { cwd, env, stdin, stderr: "pipe" });
  } catch {
    return { exitCode: -1, stdout: Buffer.alloc(0) };
  }

  try {
    if (result.stderr.length) appendFileSync(join(lead.out, "stderr.log"), result.stderr);
  } catch {}

  return result;
}

function unreadable(exported: { exitCode: number }): string {
  return exported.exitCode === 0
    ? "opencode auth export printed no credential list"
    : `opencode auth export exited ${exported.exitCode}`;
}

function credentialList(text: Buffer): Credential[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.toString());
  } catch {
    return null;
  }

  if (!Array.isArray(parsed)) return null;

  const list: Credential[] = [];
  for (const entry of parsed) {
    if (
      !object(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.integrationID !== "string" ||
      !object(entry.value)
    )
      return null;

    list.push({ id: entry.id, integrationID: entry.integrationID, entry });
  }

  return list;
}

function sameTokens(a: Credential, b: Credential): boolean {
  return isDeepStrictEqual(a.entry.value, b.entry.value);
}

// Import ignores `active`, and a label is the operator's to rename, so neither is a change to the entry.
function sameEntry(a: Credential, b: Credential): boolean {
  return a.integrationID === b.integrationID && sameTokens(a, b);
}

function operatorAuth(lead: OpenCodeLead, args: string[], stdin?: Buffer) {
  // OpenCode records the directory of every command as a project, and the operator's home is already one.
  return quiet(lead, [lead.bin, "auth", ...args], lead.operator.HOME!, lead.operator, stdin);
}

function readOperator(lead: OpenCodeLead): Credential[] | null {
  const exported = operatorAuth(lead, ["export"]);
  return exported.exitCode === 0 ? credentialList(exported.stdout) : null;
}

function operatorSignIn(lead: OpenCodeLead): Buffer | null | string {
  const home = lead.operator.HOME;
  if (!home || !isDirectory(home)) return null;

  const exported = operatorAuth(lead, ["export"]);
  const list = exported.exitCode === 0 ? credentialList(exported.stdout) : null;
  if (!list) return `could not read your OpenCode sign-in: ${unreadable(exported)}`;

  return list.length ? exported.stdout : null;
}

type Prepared = { refused: string } | { carried: Buffer | null };

function prepare(lead: OpenCodeLead, state: string, env: NodeJS.ProcessEnv): Prepared {
  const config = join(state, "config/opencode");
  mkdirSync(join(config, "plugins"), { recursive: true });

  const untranslated = translateAgents(lead, config);
  if (untranslated) return { refused: untranslated };

  const skipped = installOpenCodeCommands(config, lead.skills, lead.names).find((line) =>
    line.startsWith("skip"),
  );

  if (skipped) return { refused: `could not write the OpenCode commands: ${skipped}` };
  if (lead.instructions) writeFileSync(join(config, "AGENTS.md"), `${lead.instructions}\n`);

  const cli = join(state, "renga");
  writeFileSync(
    cli,
    `#!/bin/sh\n${restoreOperator(lead.operator)}exec ${lead.cli.map(shellQuote).join(" ")} "$@"\n`,
    { mode: 0o755 },
  );

  if (!pluginLoads(lead, cli))
    return { refused: `the OpenCode plugin at ${lead.plugin} does not load` };

  writeFileSync(
    join(config, "plugins/renga.ts"),
    pluginStub(lead.plugin, { cli, reports: join(lead.out, "reply-guard.jsonl") }),
  );

  const carried = operatorSignIn(lead);
  if (typeof carried === "string") return { refused: carried };
  if (!carried) return { carried };

  const imported = quiet(
    lead,
    [lead.bin, "auth", "import", "--standalone"],
    lead.repo,
    env,
    carried,
  );

  return imported.exitCode === 0
    ? { carried }
    : { refused: "could not copy your OpenCode sign-in into the run" };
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

type Holding = "refreshed" | "carried" | "absent" | "other" | "unread";

function holding(
  list: Credential[] | null,
  id: string,
  refreshed: Credential,
  carried: Credential,
): Holding {
  if (!list) return "unread";

  const found = list.find((credential) => credential.id === id);
  if (!found) return "absent";
  if (sameEntry(found, refreshed)) return "refreshed";
  return sameEntry(found, carried) ? "carried" : "other";
}

function activeId(list: Credential[], integrationID: string): string | undefined {
  return list.find(
    (credential) => credential.integrationID === integrationID && credential.entry.active === true,
  )?.id;
}

function keepActive(
  lead: OpenCodeLead,
  list: Credential[] | null,
  integrationID: string,
  active: string | undefined,
): boolean {
  if (active === undefined || (list && activeId(list, integrationID) === active)) return true;
  return operatorAuth(lead, ["switch", integrationID, active]).exitCode === 0;
}

type Replaced = "handed" | "kept" | { failed: string; landed?: true };

function replace(lead: OpenCodeLead, carried: Credential, fresh: Credential): Replaced {
  const { id, integrationID } = carried;
  const before = readOperator(lead);
  if (!before) return { failed: `could not read your OpenCode sign-in before replacing ${id}` };

  const current = before.find((credential) => credential.id === id);
  if (!current || !sameEntry(current, carried)) return "kept";

  const active = current.entry.active === true ? id : undefined;
  const refreshed = { ...current, entry: { ...current.entry, value: fresh.entry.value } };

  operatorAuth(lead, ["logout", integrationID, id]);
  operatorAuth(lead, ["import"], Buffer.from(JSON.stringify([refreshed.entry])));

  const handed = (list: Credential[] | null): Replaced =>
    keepActive(lead, list, integrationID, active)
      ? "handed"
      : { failed: `${id} is no longer your active ${integrationID} account`, landed: true };

  const after = readOperator(lead);
  const landed = holding(after, id, refreshed, current);
  if (landed === "refreshed") return handed(after);
  if (landed === "carried") return { failed: `your entry for ${id} is as it was before the trial` };
  if (landed === "other")
    return { failed: `your entry for ${id} changed meanwhile, left as it is` };

  operatorAuth(lead, ["import"], Buffer.from(JSON.stringify([current.entry])));

  const back = readOperator(lead);
  const putBack = holding(back, id, refreshed, current);
  if (putBack === "refreshed") return handed(back);
  if (putBack === "carried")
    return {
      failed: keepActive(lead, back, integrationID, active)
        ? `your entry for ${id} is put back as it was before the trial`
        : `your entry for ${id} is put back, but it is no longer your active ${integrationID} account`,
    };

  if (putBack === "absent")
    return { failed: `putting it back failed too, so your OpenCode entry ${id} is gone` };

  return { failed: `putting it back could not be confirmed, so check your OpenCode entry ${id}` };
}

type Unreturned = { message: string; keep: boolean };

function handBack(lead: OpenCodeLead, env: NodeJS.ProcessEnv, carried: Buffer): Unreturned | null {
  const exported = quiet(lead, [lead.bin, "auth", "export", "--standalone"], lead.repo, env);
  const run = exported.exitCode === 0 ? credentialList(exported.stdout) : null;
  if (!run?.length) {
    const reason = run ? "it holds no credential" : unreadable(exported);
    return {
      message: `could not read the run's OpenCode sign-in after the trial: ${reason}; it is kept in ${join(lead.out, "opencode-home/data")}`,
      keep: true,
    };
  }

  const before = new Map(credentialList(carried)!.map((credential) => [credential.id, credential]));
  const refreshed = run.filter((credential) => {
    const was = before.get(credential.id);
    return was?.integrationID === credential.integrationID && !sameTokens(was, credential);
  });

  const handed: string[] = [];
  for (const [index, fresh] of refreshed.entries()) {
    const replaced = replace(lead, before.get(fresh.id)!, fresh);
    if (replaced === "handed") {
      handed.push(fresh.id);
      continue;
    }

    if (replaced === "kept") {
      process.stderr.write(
        `sign in kept: your OpenCode credential ${fresh.id} changed during the run, so it stays as you left it\n`,
      );

      continue;
    }

    if (replaced.landed) handed.push(fresh.id);

    const untried = refreshed.slice(index + 1).map((credential) => credential.id);
    const message = [
      `could not hand the refreshed OpenCode sign-in back: handed back ${handed.join(" ") || "none"}, failed on ${fresh.id}`,
      ...(untried.length ? [`not tried ${untried.join(" ")}`] : []),
      replaced.failed,
      `the run's sign-in is kept in ${join(lead.out, "opencode-home/data")}`,
    ].join("; ");

    return { message, keep: true };
  }

  return null;
}

// Bun hands a signal to its listener only on a later event loop pass, so one caught during a sync CLI call waits for this.
function signalsDelivered(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

type Serve = Bun.Subprocess<"ignore", "pipe">;
type Address = { url: string; password: string };

function spawnServer(lead: OpenCodeLead, env: NodeJS.ProcessEnv): Serve {
  return Bun.spawn([lead.bin, "serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: lead.repo,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: Bun.file(join(lead.out, "server.log")),
  });
}

async function listening(serve: Serve, out: string): Promise<Address | string> {
  const silent = setTimeout(() => serve.kill("SIGKILL"), 60_000);
  const reader = serve.stdout.getReader();
  const decoder = new TextDecoder();

  let printed = "";
  for (;;) {
    const url = /listening on (http:\/\/\S+)\s*\n/i.exec(printed)?.[1];
    const password = /password (\S+)\s*\n/.exec(printed)?.[1];
    if (url && password) {
      clearTimeout(silent);
      void (async () => {
        while (!(await reader.read().catch(() => ({ done: true }))).done);
      })();

      return { url, password };
    }

    const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }));
    if (chunk.done) {
      clearTimeout(silent);
      return `opencode serve did not start listening, see ${join(out, "server.log")}`;
    }

    printed += decoder.decode(chunk.value, { stream: true });
  }
}

async function stopServer(serve: Serve): Promise<void> {
  serve.kill("SIGTERM");
  const stuck = setTimeout(() => serve.kill("SIGKILL"), 5_000);
  await serve.exited;
  clearTimeout(stuck);
}

function settledIdles(path: string, session: string): Set<string> {
  const idles = new Set<string>();

  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {}

  for (const line of text.split("\n")) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }

    if (object(record) && record.sessionID === session && typeof record.idle === "string")
      idles.add(record.idle);
  }

  return idles;
}

type Idle = { id: string; outcome: unknown; rewrite: boolean };

async function lastIdle(address: Address, session: string): Promise<Idle | string | undefined> {
  let response: Response;
  try {
    response = await fetch(`${address.url}/api/session/${session}/context`, {
      headers: { authorization: `Basic ${btoa(`opencode:${address.password}`)}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return undefined;
  }

  if (!response.ok)
    return `opencode serve answered the session read with status ${response.status}`;

  const text = await response.text().catch(() => undefined);
  if (text === undefined) return undefined;

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}

  if (!object(body) || !Array.isArray(body.data))
    return "opencode serve answered the session read with no message list";

  const last = body.data.at(-1);
  if (!object(last) || last.type !== "idle" || typeof last.id !== "string") return;

  const idles = body.data.filter((message) => object(message) && message.type === "idle");
  return { id: last.id, outcome: last.outcome, rewrite: idles.length > 1 };
}

export type Clock = { now(): number; sleep(ms: number): Promise<void> };

const systemClock: Clock = { now: () => performance.now(), sleep: (ms) => Bun.sleep(ms) };
export const guardLimit = 120_000;
export const guardStep = 1_000;
async function guardSettled(
  lead: OpenCodeLead,
  serve: Serve,
  address: Address,
  session: string,
  clock: Clock,
): Promise<string | null> {
  const reports = join(lead.out, "reply-guard.jsonl");
  const deadline = clock.now() + guardLimit;
  while (!lead.interrupts.length) {
    const settled = settledIdles(reports, session);
    const idle = await lastIdle(address, session);
    if (typeof idle === "string") return idle;
    if (idle && idle.outcome !== "succeeded")
      return idle.rewrite ? `the lead's rewrite turn ended ${String(idle.outcome)}` : null;

    if (idle && settled.has(idle.id)) return null;
    if (serve.exitCode !== null || serve.signalCode !== null)
      return "opencode serve exited before the reply guard settled";

    if (clock.now() >= deadline)
      return `the reply guard had not settled ${guardLimit / 1_000} seconds after the lead's session went idle`;

    await clock.sleep(guardStep);
  }

  return null;
}

export async function runOpenCode(
  lead: OpenCodeLead,
  clock: Clock = systemClock,
): Promise<number | string> {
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

  let serve: Serve | undefined;
  let child: Bun.Subprocess | undefined;
  const hold = (signal: NodeJS.Signals) => {
    lead.interrupts.push(signal);
    child?.kill(signal);
    serve?.kill(signal);
  };

  for (const signal of heldSignals) process.on(signal, hold);

  let keep = false;
  try {
    const prepared = prepare(lead, state, env);
    if ("refused" in prepared) return prepared.refused;

    await signalsDelivered();
    if (lead.interrupts.length) return 1;

    serve = spawnServer(lead, env);

    const address = await listening(serve, lead.out);
    if (lead.interrupts.length) return 1;
    if (typeof address === "string") return address;

    child = Bun.spawn([lead.bin, "run", "--server", address.url, "--auto", "--format", "json"], {
      cwd: lead.repo,
      env: { ...env, OPENCODE_SERVER_PASSWORD: address.password },
      stdin: new Blob([lead.prompt]),
      stdout: Bun.file(join(lead.out, "events.jsonl")),
      stderr: Bun.file(join(lead.out, "stderr.log")),
    });

    const code = await child.exited;
    keep = prepared.carried !== null;

    const events = join(lead.out, "events.jsonl");
    const session = isFile(events) ? leadSession(events) : null;
    const unsettled =
      session === null ? null : await guardSettled(lead, serve, address, session, clock);

    await stopServer(serve);
    serve = undefined;

    const unreturned = prepared.carried && handBack(lead, env, prepared.carried);
    keep = unreturned?.keep ?? false;

    let unsaved: string | null;
    try {
      unsaved = saveSessions(lead, env);
    } catch (error) {
      unsaved = `could not save the OpenCode transcript: ${osReason(error)}`;
    }

    const failures = [unsettled, unreturned?.message, unsaved].filter((failure) => failure);
    return failures.length ? failures.join("; ") : code;
  } finally {
    if (serve) await stopServer(serve);
    await signalsDelivered();
    for (const signal of heldSignals) process.off(signal, hold);
    if (!keep) rmSync(join(state, "data"), { recursive: true, force: true });
  }
}
