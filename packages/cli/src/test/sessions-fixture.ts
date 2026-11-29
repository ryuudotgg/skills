import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  MACHINE_EVENT,
  POLICY_EVENT,
  SESSION_EVENT,
  TOOLS,
  type Facts,
  type SessionPolicy,
  type TranscriptRecord,
} from "skills-core";
import { importStore } from "../plans/import.ts";
import { settleRelocation, writePending } from "../plans/relocations.ts";
import { appendEvent, blobBytes, openStore, write, type Store } from "../plans/store.ts";
import { encodedName } from "../sessions/claude.ts";
import { SCAN_DB } from "../sessions/policy.ts";
import { scanSessions } from "../sessions/scan.ts";
import { hostDirs } from "../sessions/transcripts.ts";
import { removeTemporary, runCommand, suiteEnvironment } from "./process.ts";

const fixture = join(import.meta.dir, "../sessions/fixture");

export type SessionsMachine = {
  readonly root: string;
  readonly plans: string;
  readonly store: Store;
  readonly env: NodeJS.ProcessEnv;
  readonly claude: string;
  readonly close: () => void;
};

const AGED = new Date("2026-01-01T00:00:00Z");
export function age(path: string): void {
  utimesSync(path, AGED, AGED);
}

export function setPolicy(m: SessionsMachine, policy: SessionPolicy): void {
  write(m.store, () =>
    appendEvent(m.store, {
      kind: "stored",
      type: POLICY_EVENT,
      at: Date.now(),
      project: "Alpha",
      plan: "-",
      payload: { policy },
    }),
  );
}

export async function sessionsMachine(policy?: SessionPolicy): Promise<SessionsMachine> {
  const root = mkdtempSync(join(tmpdir(), "sessions-"));
  const plans = join(root, "plans");
  cpSync(join(fixture, "home"), join(root, "home"), { recursive: true });
  cpSync(join(fixture, "plans"), plans, { recursive: true });
  await importStore({ PLANS_DIR: plans });

  const store = openStore(join(plans, "plans.db"));
  write(store, () =>
    appendEvent(store, {
      kind: "stored",
      type: SESSION_EVENT,
      at: Date.now(),
      project: "Alpha",
      plan: "001",
      payload: {
        host: "claude",
        session: "claude-fixture",
        branch: "feat/one",
        plans: ["001"],
        source: "startup",
        started: "2026-11-07T10:00:00Z",
      },
    }),
  );

  const env = {
    HOME: join(root, "home"),
    CLAUDE_CONFIG_DIR: join(root, "home/.claude"),
    CODEX_HOME: join(root, "home/.codex"),
    PATH: process.env.PATH,
  };

  const claude = join(
    root,
    "home/.claude/projects/-tmp-sessions-fixture-checkout-Alpha/claude-fixture.jsonl",
  );

  const close = () => {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  };

  const m = { root, plans, store, env, claude, close };
  if (policy !== undefined) setPolicy(m, policy);

  age(claude);
  await scanSessions(plans, hostDirs(env));
  return m;
}

export type EnvSources = { readonly worktree: string; readonly checkout: string };

export async function envSources(
  m: SessionsMachine,
  line: string,
  checkoutLine = line,
): Promise<EnvSources> {
  const worktree = join(m.root, "worktree/Alpha");
  const checkout = join(m.root, "checkout/Alpha");
  for (const [directory, env] of [
    [worktree, line],
    [checkout, checkoutLine],
  ] as const) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, ".env"), `${env}\n`);
  }

  write(m.store, () =>
    appendEvent(m.store, {
      kind: "stored",
      type: MACHINE_EVENT,
      at: Date.now(),
      project: "-",
      plan: "-",
      payload: {
        label: "A",
        environment: null,
        os: { platform: "darwin", version: null },
        arch: "arm64",
        tools: Object.fromEntries(
          TOOLS.map((tool) => [tool, { absent: true, reason: "test" }]),
        ) as Facts["tools"],
        checkouts: { Alpha: { path: checkout, origin: null } },
        captured: new Date().toISOString(),
      },
    }),
  );

  await recordAt(m, worktree);
  return { worktree, checkout };
}

async function recordAt(m: SessionsMachine, cwd: string): Promise<void> {
  const recorded = readFileSync(m.claude, "utf8");
  writeFileSync(m.claude, recorded.replaceAll("/tmp/sessions-fixture/checkout/Alpha", cwd));
  age(m.claude);

  for (const suffix of ["", "-wal", "-shm"])
    rmSync(join(m.plans, SCAN_DB + suffix), { force: true });

  await scanSessions(m.plans, hostDirs(m.env));
}

export type RelocatedSources = { readonly old: string; readonly app: string };

export async function relocatedSources(
  m: SessionsMachine,
  line: string,
  old = join(m.root, "old/Alpha"),
): Promise<RelocatedSources> {
  const app = join(old, "app");

  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, ".env"), `${line}\n`);
  await recordAt(m, app);
  return { old, app };
}

export function relocate(m: SessionsMachine, from: string, to: string, at = Date.now()): string {
  mkdirSync(dirname(to), { recursive: true });
  const target = join(realpathSync(dirname(to)), basename(to));

  writePending(m.plans, [from], target);
  renameSync(from, to);
  settleRelocation(m.plans, target, at);
  return target;
}

const FIXTURE_CWD = "/tmp/sessions-fixture/checkout/Alpha";
export function claimClaudeFolder(home: string, checkout: string): string {
  const projects = join(home, ".claude/projects");
  const folder = join(projects, encodedName(checkout));
  renameSync(join(projects, encodedName(FIXTURE_CWD)), folder);

  for (const entry of readdirSync(folder, { recursive: true, encoding: "utf8" })) {
    if (!entry.endsWith(".jsonl")) continue;

    const path = join(folder, entry);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(FIXTURE_CWD, checkout));
    age(path);
  }

  return folder;
}

export async function gitCheckout(root: string, path: string): Promise<void> {
  const init = await runCommand(["git", "init", "-q", "-b", "feat/one", path], {
    cwd: root,
    env: suiteEnvironment(),
  });

  if (init.code !== 0) throw new Error(`git init: ${init.stderr}`);
}

export async function claimedMachine(
  m: SessionsMachine,
): Promise<{ readonly checkout: string; readonly claude: string }> {
  const checkout = join(realpathSync(m.root), "checkout/Alpha");
  await gitCheckout(m.root, checkout);
  const folder = claimClaudeFolder(m.env.HOME!, checkout);

  for (const suffix of ["", "-wal", "-shm"])
    rmSync(join(m.plans, SCAN_DB + suffix), { force: true });

  await scanSessions(m.plans, hostDirs(m.env));
  return { checkout, claude: join(folder, basename(m.claude)) };
}

export type LedgerMachine = {
  readonly root: string;
  readonly hooks: { readonly claude: string; readonly codex: string };
  readonly close: () => Promise<void>;
};

function hookPayload(session: string, transcript: string, cwd: string): string {
  const payload = {
    session_id: session,
    transcript_path: transcript,
    cwd,
    hook_event_name: "SessionStart",
    source: "startup",
  };

  return `${JSON.stringify(payload)}\n`;
}

export async function ledgerMachine(): Promise<LedgerMachine> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skills-sessions-")));
  try {
    return { root, hooks: await layOut(root), close: () => removeTemporary(root) };
  } catch (error) {
    await removeTemporary(root);
    throw error;
  }
}

async function layOut(root: string): Promise<LedgerMachine["hooks"]> {
  for (const part of ["home", "checkout", "plans"])
    cpSync(join(fixture, part), join(root, part), { recursive: true });

  const alpha = join(root, "checkout/Alpha");
  rmSync(join(alpha, ".gitkeep"));
  await gitCheckout(root, alpha);

  const home = join(root, "home");
  for (const entry of readdirSync(home, { recursive: true, encoding: "utf8" }))
    if (entry.endsWith(".jsonl")) age(join(home, entry));

  const claude = join(home, ".claude/projects/-tmp-sessions-fixture-checkout-Alpha");
  const codex = join(home, ".codex/sessions/2026/11/07");
  return {
    claude: hookPayload("claude-fixture", join(claude, "claude-fixture.jsonl"), alpha),
    codex: hookPayload(
      "codex-fixture",
      join(codex, "rollout-2026-11-07T10-00-00-codex-fixture.jsonl"),
      alpha,
    ),
  };
}

export function transcripts(store: Store): TranscriptRecord[] {
  const rows = store.db
    .query("SELECT payload FROM events WHERE type = 'transcript' ORDER BY seq")
    .all() as { payload: string }[];

  return rows.map((row) => JSON.parse(row.payload) as TranscriptRecord);
}

export function blobText(store: Store, sha256: string): string {
  return new TextDecoder().decode(blobBytes(store.db, sha256));
}
