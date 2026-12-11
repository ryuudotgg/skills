import { shellQuote } from "../shell.ts";
import { linkScript, sharedScript } from "./shared-script.ts";

const fakeOpenCodeAuth = `const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const args = process.argv.slice(2);
const standalone = args.includes("--standalone");
const [verb, ...rest] = args.filter((arg) => arg !== "--standalone");
const store = standalone ? join(process.env.XDG_DATA_HOME, "credentials.json") : process.env.EVAL_OPENCODE_STORE;
const read = () => (existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : []);
const write = (list) => {
  mkdirSync(dirname(store), { recursive: true });
  writeFileSync(store, JSON.stringify(list, null, 2) + "\\n");
};
const list = read();
const find = (id) => list.find((entry) => entry.id === id);
if (verb === "export") {
  process.stdout.write(JSON.stringify(list, null, 2) + "\\n");
} else if (verb === "import") {
  const text = readFileSync(0, "utf8");
  if (standalone) writeFileSync(join(dirname(dirname(process.env.XDG_CONFIG_HOME)), "opencode-imported.json"), text);
  else {
    if (process.env.EVAL_OPENCODE_IMPORT_READY) {
      writeFileSync(process.env.EVAL_OPENCODE_IMPORT_READY, "");
      const pause = new Int32Array(new SharedArrayBuffer(4));
      for (let waited = 0; !existsSync(process.env.EVAL_OPENCODE_IMPORT_READY + ".release"); waited++) {
        if (waited === 500) process.exit(1);
        Atomics.wait(pause, 0, 0, 20);
      }
    }
    const counter = store + ".imports";
    const count = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
    writeFileSync(counter, String(count));
    if ((process.env.EVAL_OPENCODE_IMPORT_FAILS ?? "").split(" ").includes(String(count))) {
      process.stderr.write("import refused\\n");
      process.exit(1);
    }
  }
  for (const entry of JSON.parse(text)) {
    if (find(entry.id)) continue;
    const active = !list.some((other) => other.integrationID === entry.integrationID);
    list.push({ ...entry, active });
    if (!standalone && entry.id === process.env.EVAL_OPENCODE_RENAME_ON_IMPORT) list.at(-1).label = "Renamed";
  }
  write(list);
} else if (verb === "logout" || verb === "switch") {
  const [integrationID, id] = rest;
  const entry = find(id);
  if (!entry || entry.integrationID !== integrationID) process.exit(1);
  if (verb === "switch" && !standalone && process.env.EVAL_OPENCODE_SWITCH_FAILS) process.exit(1);
  if (verb === "switch") for (const other of list) if (other.integrationID === integrationID) other.active = other === entry;
  if (verb === "logout") {
    list.splice(list.indexOf(entry), 1);
    const next = list.find((other) => other.integrationID === integrationID);
    if (entry.active && next) next.active = true;
  }
  write(list);
} else if (verb === "rename" || verb === "move") {
  if (verb === "rename") find(rest[0]).label = "Renamed";
  else find(rest[0]).integrationID = "other";
  write(list);
} else if (verb === "refresh" || verb === "change") {
  for (const id of rest[0].split(" ")) {
    const entry = find(id);
    entry.value = verb === "refresh"
      ? { ...entry.value, access: entry.value.access + "+", refresh: entry.value.refresh + "+" }
      : { ...entry.value, access: "operator", refresh: "operator" };
  }
  write(list);
}
`;

const fakeOpenCodeLead = `const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { pathToFileURL } = require("node:url");
const [mode, url] = process.argv.slice(2);
const out = dirname(dirname(process.env.XDG_CONFIG_HOME));
const sessions = join(process.env.XDG_DATA_HOME, "sessions");
const lead = process.env.EVAL_OPENCODE_LEAD || "plain";
const model = lead === "nomodel" ? {} : { model: { id: "stub-model", providerID: "opencode" } };

async function run() {
  const response = await fetch(url + "/fake/run", {
    method: "POST",
    headers: { authorization: "Basic " + btoa("opencode:" + process.env.OPENCODE_SERVER_PASSWORD) },
    body: readFileSync(join(out, "opencode-stdin.txt"), "utf8"),
  });
  if (!response.ok) process.exit(5);
  const { sessionID } = await response.json();
  for (const type of ["step_start", "step_finish"]) console.log(JSON.stringify({ type, sessionID }));
  process.exit(Number(process.env.EVAL_AGENT_EXIT || 0));
}

async function serve() {
  const password = "fake-" + process.pid;
  const replies = JSON.parse(process.env.EVAL_OPENCODE_REPLIES || '["done"]');
  const held = process.env.EVAL_OPENCODE_GUARD === "slow";
  const sessionID = process.env.EVAL_OPENCODE_SESSION || "ses_lead";
  const messages = [];
  const queue = [];
  const pending = [];
  const quiet = [];
  let subscribed = false;
  let waiting = false;
  let wake;
  let turns = 0;
  let count = 0;

  const settle = () => {
    if (!subscribed || (waiting && !queue.length)) for (const done of quiet.splice(0)) done();
  };
  const deliver = (event) => {
    queue.push(event);
    wake?.();
  };
  async function* events(signal) {
    while (!signal.aborted) {
      if (!queue.length) {
        waiting = true;
        settle();
        await new Promise((accept) => {
          wake = accept;
          signal.addEventListener("abort", () => accept(), { once: true });
        });
        waiting = false;
        wake = undefined;
        continue;
      }
      yield queue.shift();
    }
  }

  const turn = (text) => {
    const reply = replies[Math.min(turns, replies.length - 1)];
    const tools = turns++ === 0 ? [
      { type: "tool", id: "c1", name: "read", state: { status: "completed", input: { path: ".agents/skills/playbook/SKILL.md" }, content: [{ type: "text", text: "name: playbook" }] } },
      { type: "tool", id: "c2", name: "subagent", state: { status: "completed", input: { agent: "playbook-agent" }, content: [], metadata: { sessionID: "ses_child" } } },
    ] : [];
    messages.push({ id: "msg_" + ++count, type: "user", text });
    const outcome = reply === null ? "failed" : "succeeded";
    const error = reply === null ? { error: { message: "provider error" } } : {};
    messages.push({ id: "msg_" + ++count, type: "assistant", ...model, ...error, time: { completed: 1 }, content: [...tools, { type: "text", text: reply ?? "" }] });
    messages.push({ id: "msg_" + ++count, type: "idle", outcome });
    writeFileSync(join(sessions, sessionID + ".json"), JSON.stringify({ info: { id: sessionID }, messages }) + "\\n");
    const event = { type: "session.execution." + outcome, data: { sessionID } };
    if (held) pending.push(event);
    else deliver(event);
  };

  const ctx = {
    location: { directory: process.cwd() },
    tool: { async hook() {} },
    session: {
      async hook() {},
      async get() { return {}; },
      async context() { return messages.slice(); },
      async prompt({ text }) { turn(text); },
    },
    event: { subscribe: ({ signal }) => { subscribed = true; return events(signal); } },
  };

  mkdirSync(sessions, { recursive: true });
  const loaded = await import(pathToFileURL(join(process.env.XDG_CONFIG_HOME, "opencode/plugins/renga.ts")).href);
  await loaded.default.setup(ctx);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Basic " + btoa("opencode:" + password)) return new Response("", { status: 401 });
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname === "/fake/run") {
        if (lead !== "nochild")
          writeFileSync(join(sessions, "ses_child.json"), JSON.stringify({ info: { id: "ses_child" }, messages: [{ type: "assistant", ...model, content: [{ type: "text", text: "child done" }] }] }) + "\\n");
        turn(await request.text());
        if (!held) await new Promise((accept) => { quiet.push(accept); settle(); });
        return Response.json({ sessionID });
      }
      if (request.method === "GET" && pathname === "/api/session/" + sessionID + "/context") {
        const body = JSON.stringify({ data: messages });
        for (const event of pending.splice(0)) deliver(event);
        return new Response(body, { headers: { "content-type": "application/json" } });
      }
      return new Response("", { status: 404 });
    },
  });

  console.log("server listening on http://127.0.0.1:" + server.port);
  console.log("server password " + password);
}

if (mode === "run") run();
else serve();
`;

const fakeOpenCode = `#!/bin/sh
set -eu
log=\${EVAL_OPENCODE_LOG:-/dev/null}
auth() { ${shellQuote(process.execPath)} ${shellQuote(sharedScript(fakeOpenCodeAuth))} "$@"; }
lead() { exec ${shellQuote(process.execPath)} ${shellQuote(sharedScript(fakeOpenCodeLead))} "$@"; }
if [ "$1" = auth ] && [ -n "\${EVAL_OPENCODE_STORE:-}" ]; then
  printf '%s\\n' "$*" >> "$log"
  shift
  auth "$@"
  exit
fi
if [ "$1" = auth ] && [ "$2" = export ]; then
  printf 'export pwd=%s data=%s\\n' "$(pwd -P)" "\${XDG_DATA_HOME:-unset}" >> "$log"
  if [ "\${EVAL_OPENCODE_SIGNIN:-stored}" = broken ]; then exit 3; fi
  if [ "\${3:-}" = --standalone ] && [ "\${EVAL_OPENCODE_CARRY:-ok}" = broken ]; then exit 4; fi
  if [ "\${EVAL_OPENCODE_SIGNIN:-stored}" = none ]; then printf '[]\\n'; else printf '%s\\n' '[{"id":"cred_stub","integrationID":"opencode","label":"Personal","value":{"type":"oauth"}}]'; fi
  exit 0
fi
if [ "$1" = auth ] && [ "$2" = import ]; then
  printf 'import %s\\n' "$*" >> "$log"
  cat > "$(dirname "$(dirname "$XDG_CONFIG_HOME")")/opencode-imported.json"
  exit 0
fi
sessions="$XDG_DATA_HOME/sessions"
if [ "$1" = session ] && [ "$2" = export ]; then
  printf 'session %s\\n' "$*" >> "$log"
  cat "$sessions/$4.json"
  exit 0
fi
out=$(dirname "$(dirname "$XDG_CONFIG_HOME")")
if [ "$1" = serve ]; then
  printf '%s\\n' "$@" > "$out/opencode-serve-argv.txt"
  {
    printf 'pwd=%s\\n' "$(pwd -P)"
    printf 'home=%s\\n' "$HOME"
    printf 'config=%s\\n' "$XDG_CONFIG_HOME"
    printf 'data=%s\\n' "$XDG_DATA_HOME"
    printf 'state=%s\\n' "$XDG_STATE_HOME"
    printf 'cache=%s\\n' "$XDG_CACHE_HOME"
    printf 'config_dir=%s\\n' "\${OPENCODE_CONFIG_DIR:-unset}"
    printf 'password=%s\\n' "\${OPENCODE_SERVER_PASSWORD:-unset}"
    printf 'dirty=%s\\n' "$(git status --porcelain | wc -l | tr -d ' ')"
    printf 'shell_home=%s\\n' "$("$SHELL" -c 'printf %s "$HOME"')"
    printf 'login_home=%s\\n' "$("$SHELL" -l -c 'printf %s "$HOME"')"
    printf 'shell_config=%s\\n' "$("$SHELL" -c 'printf %s "\${XDG_CONFIG_HOME:-unset}"')"
    printf 'login_data=%s\\n' "$("$SHELL" -l -c 'printf %s "\${XDG_DATA_HOME:-unset}"')"
  } > "$out/opencode-env.txt"
  for root in "$(pwd)/.agents/skills" "$(pwd)/.opencode/skills" "$(pwd)/.claude/skills" "$HOME/.agents/skills" "$HOME/.claude/skills" "$XDG_CONFIG_HOME/opencode/skills"; do
    for skill in "$root"/*/SKILL.md; do
      if [ -f "$skill" ]; then printf '%s\\n' "$skill"; fi
    done
  done > "$out/opencode-skills.txt"
  for root in "$XDG_CONFIG_HOME/opencode/agents" "$(pwd)/.opencode/agents"; do
    for agent in "$root"/*.md; do
      if [ -f "$agent" ]; then printf '%s\\n' "$agent"; fi
    done
  done > "$out/opencode-agents.txt"
  lead serve
fi
[ "$1" = run ] && [ "$2" = --server ]
printf '%s\\n' "$@" > "$out/opencode-argv.txt"
cat > "$out/opencode-stdin.txt"
if [ -n "\${EVAL_OPENCODE_REFRESH:-}" ]; then auth refresh "$EVAL_OPENCODE_REFRESH" --standalone; fi
if [ -n "\${EVAL_OPENCODE_CHANGE:-}" ]; then auth change "$EVAL_OPENCODE_CHANGE"; fi
if [ -n "\${EVAL_OPENCODE_RENAME:-}" ]; then auth rename "$EVAL_OPENCODE_RENAME"; fi
if [ -n "\${EVAL_OPENCODE_MOVE:-}" ]; then auth move "$EVAL_OPENCODE_MOVE"; fi
if [ -n "\${EVAL_OPENCODE_EMPTY:-}" ]; then printf '[]' > "$XDG_DATA_HOME/credentials.json"; fi
if [ -n "\${EVAL_RENGA_CHECK:-}" ]; then
  { .agents/skills/playbook/bin/renga check; printf 'exit=%s\\n' "$?"; } > "$out/check.txt" 2>&1 || true
fi
if [ -n "\${EVAL_OPENCODE_READY:-}" ]; then
  trap 'exit 130' INT
  : > "$EVAL_OPENCODE_READY"
  while :; do sleep 0.1; done
fi
if [ "\${EVAL_OPENCODE_LEAD:-plain}" = nosession ]; then exit "\${EVAL_AGENT_EXIT:-0}"; fi
lead run "$3"
`;

export function linkOpenCode(path: string): void {
  linkScript(path, fakeOpenCode);
}

export const reportingPlugin = `export function createPlugin(options = {}) {
  return {
    id: "stub",
    async setup(ctx) {
      const controller = new AbortController();
      void (async () => {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const last = (await ctx.session.context({ sessionID: event.data.sessionID })).at(-1);
          if (last?.type === "idle") options.settled?.(event.data.sessionID, last.id);
        }
      })();
      return () => controller.abort();
    },
  };
}
`;

export const silentPlugin =
  'export function createPlugin() {\n  return { id: "stub", async setup() {} };\n}\n';
