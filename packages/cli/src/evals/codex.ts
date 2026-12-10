import {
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

export const systemConfigDir = "/etc/codex";

export function recordSystemConfig(dir: string, out: string): boolean {
  let listing: string;
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })) return false;

    listing = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => `${join(entry.parentPath, entry.name)}\n`)
      .sort()
      .join("");
  } catch (error) {
    listing = `${dir}: ${osReason(error)}\n`;
  }

  writeFileSync(join(out, "system-config.txt"), listing);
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
