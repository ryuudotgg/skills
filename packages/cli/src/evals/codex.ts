import {
  accessSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { hookTable } from "../install/hook-table.ts";
import { addEntries } from "../install/hooks-file.ts";
import { osReason, writeAtomic } from "../install/settings-file.ts";
import type { JsonObject } from "../install/json.ts";
import { isFile } from "../io.ts";
import { object } from "../sessions/jsonl.ts";
import { shellQuote } from "../shell.ts";
import { leadHome } from "./home.ts";

export type CodexLead = {
  bin: string;
  repo: string;
  out: string;
  cli: readonly string[];
  instructions: string;
  rules: Buffer | null;
  env: NodeJS.ProcessEnv;
};

export type SignIn = { configured: string; operator: string; run: string; bytes: Buffer };

export type Handback =
  | { kind: "unchanged" }
  | { kind: "written" }
  | { kind: "kept"; reason: "changed" | "foreign" }
  | { kind: "failed"; reason: string };

function operatorCodexHome(env: NodeJS.ProcessEnv): string | undefined {
  const { CODEX_HOME, HOME } = env;
  return CODEX_HOME || (HOME ? join(HOME, ".codex") : undefined);
}

export function installedRules(env: NodeJS.ProcessEnv): Buffer | null | string {
  const dir = operatorCodexHome(env);
  if (!dir) return null;

  const path = resolve(dir, "rules/renga.rules");
  try {
    if (!statSync(path).isFile())
      return `cannot read the installed Codex rules ${path} (not a file)`;

    return readFileSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    return `cannot read the installed Codex rules ${path} (${osReason(error)})`;
  }
}

export function keyringSignIn(env: NodeJS.ProcessEnv): string | null {
  const dir = operatorCodexHome(env);
  if (!dir || env.CODEX_API_KEY?.trim()) return null;

  const path = resolve(dir, "config.toml");

  let store: unknown;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(descriptor).isFile()) return null;

    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(descriptor));
    store = (Bun.TOML.parse(text) as Record<string, unknown>).cli_auth_credentials_store;
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }

  // Codex names its keyring entry after the canonical CODEX_HOME, so a run home never finds it.
  const keyring = store === "keyring" || (store === "auto" && !isFile(join(dir, "auth.json")));
  if (!keyring) return null;

  return `an eval run cannot reach a Codex sign in kept in the keyring (cli_auth_credentials_store = "${store}" in ${path}): set it to "file" and run codex login`;
}

export type SystemConfigRoots = { etc: string; managedPreferences: string };

export const systemConfigRoots: SystemConfigRoots = {
  etc: "/etc/codex",
  managedPreferences: "/Library/Managed Preferences",
};

const preferenceDomains = ["com.openai.codex"];

function unreadable(path: string, error: unknown): string {
  return `${path}: unreadable (${osReason(error)})\n`;
}

function etcFiles(dir: string): string[] | null {
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })) return null;

    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => `${join(entry.parentPath, entry.name)}\n`)
      .sort();
  } catch (error) {
    return [unreadable(dir, error)];
  }
}

function absent(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
}

function preferenceDirs(root: string): string[] {
  try {
    return [root, join(root, userInfo().username)];
  } catch {
    return [root];
  }
}

function preferenceFile(dir: string, domain: string): string[] {
  const path = join(dir, `${domain}.plist`);

  let file: boolean;
  try {
    file = statSync(path).isFile();
  } catch (error) {
    if (absent(error)) return [];
    return [unreadable((error as NodeJS.ErrnoException).code === "EACCES" ? dir : path, error)];
  }

  if (!file) return [];

  try {
    accessSync(path, constants.R_OK);
    return [`${path}\n`];
  } catch (error) {
    return [unreadable(path, error)];
  }
}

export function recordSystemConfig(roots: SystemConfigRoots, out: string): boolean {
  const etc = etcFiles(roots.etc);
  const preferences = preferenceDirs(roots.managedPreferences).flatMap((dir) =>
    preferenceDomains.flatMap((domain) => preferenceFile(dir, domain)),
  );

  if (!etc && !preferences.length) return false;

  writeFileSync(join(out, "system-config.txt"), [...(etc ?? []), ...preferences].join(""));
  return true;
}

function linkSignIn(lead: CodexLead, home: string): SignIn | null {
  const dir = operatorCodexHome(lead.env);
  if (!dir || !isFile(join(dir, "auth.json"))) return null;

  const configured = resolve(dir, "auth.json");
  const run = join(home, "auth.json");
  symlinkSync(configured, run);

  const operator = realpathSync(configured);
  return { configured, operator, run, bytes: readFileSync(operator) };
}

const runLimit = 1024 * 1024;

function credentials(bytes: Buffer): { identity: string; tokens: string } | null {
  let auth: unknown;
  try {
    auth = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }

  if (!object(auth) || !object(auth.tokens)) return null;

  const { id_token, access_token, refresh_token, account_id } = auth.tokens;
  const tokens = [id_token, access_token, refresh_token, account_id];
  if (!tokens.every((token) => typeof token === "string" && token)) return null;

  return {
    identity: JSON.stringify([auth.auth_mode ?? null, auth.OPENAI_API_KEY ?? null, account_id]),
    tokens: JSON.stringify(tokens),
  };
}

function resolved(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function read(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function readRun(path: string): Buffer | null {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return null;
    throw error;
  }

  try {
    if (!fstatSync(descriptor).isFile()) return null;

    const buffer = Buffer.alloc(runLimit + 1);

    let length = 0;
    for (let chunk = 1; chunk > 0 && length < buffer.length; length += chunk)
      chunk = readSync(descriptor, buffer, length, buffer.length - length, length);

    return length > runLimit ? null : buffer.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}

export function handBack(signIn: SignIn): Handback {
  const { configured, operator, run, bytes } = signIn;
  try {
    const stat = lstatSync(run, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return { kind: "unchanged" };
    if (!stat.isFile()) return { kind: "kept", reason: "foreign" };

    const refreshed = readRun(run);
    if (!refreshed) return { kind: "kept", reason: "foreign" };
    if (refreshed.equals(bytes)) return { kind: "unchanged" };

    const before = credentials(bytes);
    const after = credentials(refreshed);
    if (!before || !after || after.identity !== before.identity)
      return { kind: "kept", reason: "foreign" };

    if (after.tokens === before.tokens) return { kind: "unchanged" };
    if (resolved(configured) !== operator) return { kind: "kept", reason: "changed" };

    const current = read(operator);
    if (current?.equals(refreshed)) return { kind: "unchanged" };

    const metadata = statSync(operator, { throwIfNoEntry: false });
    if (!metadata || !current?.equals(bytes)) return { kind: "kept", reason: "changed" };

    const mode = metadata.mode & 0o7777;
    const untouched = () => {
      if (resolved(configured) !== operator || !read(operator)?.equals(bytes)) return false;
      const now = statSync(operator, { throwIfNoEntry: false });
      return now !== undefined && (now.mode & 0o7777) === mode;
    };

    return writeAtomic(operator, refreshed, mode, operator, untouched)
      ? { kind: "written" }
      : { kind: "kept", reason: "changed" };
  } catch (error) {
    return { kind: "failed", reason: osReason(error) };
  }
}

function codexHome(lead: CodexLead): { home: string; signIn: SignIn | null } {
  const home = join(lead.out, "codex-home");
  mkdirSync(home);

  const { HOME } = lead.env;
  const signIn = linkSignIn(lead, home);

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

  if (lead.rules) {
    mkdirSync(join(home, "rules"));
    writeFileSync(join(home, "rules/renga.rules"), lead.rules, { mode: 0o600 });
  }

  return { home, signIn };
}

export function prepareCodex(lead: CodexLead): {
  argv: string[];
  env: NodeJS.ProcessEnv;
  signIn: SignIn | null;
} {
  const home = leadHome(lead.out, lead.env);
  const codex = codexHome(lead);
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
      "-c",
      "skills.bundled.enabled=false",
      "--disable",
      "plugins",
      "--dangerously-bypass-hook-trust",
      "--cd",
      lead.repo,
      ...instructions,
      "-",
    ],
    env: { ...lead.env, HOME: home, CODEX_HOME: codex.home },
    signIn: codex.signIn,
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

export type SubagentMeta = {
  thread: string;
  parent: string;
  nickname: string | null;
  path: string | null;
  start: number | null;
};

export function subagentRollout(thread: string): string {
  return `subagent-${thread}.jsonl`;
}

const threadName = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

export function subagentMeta(record: unknown): SubagentMeta | null {
  if (!object(record) || record.type !== "session_meta" || !object(record.payload)) return null;

  const meta = record.payload;
  const subagent = object(meta.source) ? meta.source.subagent : null;
  const spawn = object(subagent) ? subagent.thread_spawn : null;
  if (!object(spawn)) return null;

  const thread = text(meta.id);
  const parent = text(spawn.parent_thread_id);
  if (thread === null || parent === null || !threadName.test(thread)) return null;

  const start = meta.subagent_history_start_ordinal;
  return {
    thread,
    parent,
    nickname: text(spawn.agent_nickname) ?? text(meta.agent_nickname),
    path: text(spawn.agent_path) ?? text(meta.agent_path),
    start: typeof start === "number" ? start : null,
  };
}

const metaLimit = 4 * 1024 * 1024;
function firstRecord(path: string): unknown {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }

  try {
    if (!fstatSync(descriptor).isFile()) return null;

    const buffer = Buffer.alloc(metaLimit);

    let length = 0;
    let end = -1;
    for (let chunk = 1; chunk > 0 && end === -1 && length < buffer.length; length += chunk) {
      chunk = readSync(descriptor, buffer, length, buffer.length - length, length);
      end = buffer.subarray(length, length + chunk).indexOf(10);
      if (end !== -1) end += length;
    }

    return JSON.parse(buffer.subarray(0, end === -1 ? length : end).toString("utf8"));
  } catch {
    return null;
  } finally {
    closeSync(descriptor);
  }
}

export function saveRollout(out: string): void {
  const thread = isFile(join(out, "events.jsonl")) ? threadId(join(out, "events.jsonl")) : null;
  const sessions = join(out, "codex-home/sessions");

  let names: string[] = [];
  try {
    names = readdirSync(sessions, { recursive: true, encoding: "utf8" });
  } catch {}

  if (thread === null) return;

  const name = names.find((path) => path.endsWith(`-${thread}.jsonl`));
  if (name !== undefined) copyFileSync(join(sessions, name), join(out, "transcript.jsonl"));

  const children = new Map<string, { thread: string; name: string }[]>();
  for (const name of names.filter((path) => path.endsWith(".jsonl")).sort()) {
    const meta = subagentMeta(firstRecord(join(sessions, name)));
    if (meta === null) continue;

    children.set(meta.parent, [
      ...(children.get(meta.parent) ?? []),
      { thread: meta.thread, name },
    ]);
  }

  const saved = new Set([thread]);
  const pending = [thread];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop())
    for (const child of children.get(parent) ?? []) {
      if (saved.has(child.thread)) continue;

      saved.add(child.thread);
      pending.push(child.thread);

      try {
        copyFileSync(join(sessions, child.name), join(out, subagentRollout(child.thread)));
      } catch {}
    }
}
