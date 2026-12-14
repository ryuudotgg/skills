import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultRoster,
  parseRoster,
  readArms,
  readOpencodeCatalog,
  rosterFrom,
  rewriteRoster,
  serializeRoster,
  validateRoster,
} from "./arms.ts";
import type { Candidate, Facts, Role, Route } from "./arm-facts.ts";
import { standaloneLaunch } from "./arm-launch.ts";
import { astra, candidate, facts, lead, opus, sol } from "./test/arm-facts.ts";
import { lineage } from "./arm-profiles.ts";
import { readRouting, resolveArm, selectQualifiedArm, type Choice } from "./arm-resolution.ts";
import { readDeliveryConfig } from "./delivery.ts";
import { removeTemporary, runCommand, startCommand, suiteEnvironment } from "./test/process.ts";

let temporary: string;
let conf: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  temporary = mkdtempSync(join(tmpdir(), "renga-arms-"));
  conf = join(temporary, "renga.conf");
  env = { ...suiteEnvironment(), HOME: temporary, RENGA_CONF: conf, PATH: "/usr/bin:/bin" };
});

afterEach(async () => {
  await removeTemporary(temporary);
});

function stubOpencode(body: string): void {
  const bin = join(temporary, "bin");
  mkdirSync(bin);
  const path = join(bin, "opencode");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);

  env.PATH = `${bin}:/usr/bin:/bin`;
}

async function arms() {
  return runCommand([process.execPath, resolve(import.meta.dir, "cli.ts"), "arms"], {
    cwd: temporary,
    env,
  });
}

test("no config resolves to Claude and Codex", () => {
  expect(rosterFrom(readDeliveryConfig(env))).toEqual({
    roster: defaultRoster,
    saved: false,
    notes: [],
  });
});

test("renga arms without a conf prints the default families and CLI availability", async () => {
  const result = await arms();
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("claude cli=no\ncodex cli=no\nimplementation=lead\n");
  expect(result.stderr).toBe("");
});

test("saved roster parses CRLF and serializes families and tiers in canonical order", () => {
  writeFileSync(
    conf,
    "ARMS_ROSTER=opencode codex claude astra=vendor/big#max sol=vendor/main#high luna=vendor/small terra=vendor/mid\r\n",
  );

  const result = rosterFrom(readDeliveryConfig(env));
  expect(result.saved).toBe(true);
  expect(result.notes).toEqual([]);
  expect(serializeRoster(result.roster)).toBe(
    "claude codex opencode luna=vendor/small terra=vendor/mid sol=vendor/main#high astra=vendor/big#max",
  );
});

test("model ids split on the first slash and last hash without restricting catalog names", () => {
  const { roster, notes } = parseRoster("opencode sol=vendor/model/path@1:tag#part#effort=high");
  expect(notes).toEqual([]);
  expect(roster.opencode.sol).toEqual({
    model: "vendor/model/path@1:tag#part",
    variant: "effort=high",
  });

  expect(() =>
    validateRoster(roster, [{ model: "vendor/model/path@1:tag#part", variants: ["effort=high"] }]),
  ).not.toThrow();
});

test("a malformed line elsewhere in the conf leaves the saved roster in force", async () => {
  writeFileSync(conf, "WITH=Greptile\nARMS_ROSTER=claude\n");

  const result = await arms();
  expect(result.stdout).toBe("claude cli=no\nimplementation=lead\n");
  expect(result.stderr).toBe(`arms: ${conf}: line 1: malformed\n`);
});

test("bad and repeated tokens skip only the token and repeated keys use the first row", () => {
  writeFileSync(
    conf,
    "ARMS_ROSTER=claude claude unknown opencode sol=vendor/main#high sol=vendor/other bad=vendor/no luna=bad\nARMS_ROSTER=codex\n",
  );

  const result = rosterFrom(readDeliveryConfig(env));
  expect(serializeRoster(result.roster)).toBe("claude opencode sol=vendor/main#high");
  expect(result.notes).toEqual([
    `${conf}: ARMS_ROSTER is set more than once, first row wins`,
    `${conf}: claude is repeated, skipped`,
    `${conf}: unknown is not an arm family or tier model, skipped`,
    `${conf}: sol is repeated, skipped`,
    `${conf}: bad=vendor/no is not an arm family or tier model, skipped`,
    `${conf}: luna=bad is not an arm family or tier model, skipped`,
  ]);
});

test.each(["/model", "provider/", "provider/model#", "provider/model=other"])(
  "malformed model %s does not discard another family",
  (model) => {
    const result = parseRoster(`claude opencode sol=${model}`);
    expect(result.roster).toEqual({ families: ["claude"], opencode: {} });
    expect(result.notes).toHaveLength(2);
    expect(result.notes[1]).toBe("opencode requires a sol model, skipped");
  },
);

test("tier tokens without OpenCode are noted and skipped", () => {
  expect(parseRoster("codex sol=vendor/main")).toEqual({
    roster: { families: ["codex"], opencode: {} },
    notes: ["sol requires opencode, skipped"],
  });
});

test("astra alone cannot supply the required OpenCode sol tier", () => {
  expect(parseRoster("opencode astra=vendor/big")).toEqual({
    roster: { families: [], opencode: {} },
    notes: ["opencode requires a sol model, skipped", "no arm families selected"],
  });
});

test.each(["", "unknown", "opencode", "sol=vendor/main"])(
  "empty saved roster %j never falls back to the defaults",
  async (value) => {
    writeFileSync(conf, `ARMS_ROSTER=${value}\n`);
    const result = await arms();

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("implementation=lead\n");
    expect(result.stderr).toContain("arms: ");
    expect(result.stderr).toContain("no arm families selected");
  },
);

test("an implementation family without a roster row reads against the default roster", async () => {
  writeFileSync(conf, "ARMS_IMPLEMENTATION=codex\n");

  const result = await arms();
  expect(result.stdout).toBe("claude cli=no\ncodex cli=no\nimplementation=codex\n");
  expect(result.stderr).toBe("");
});

test("an OpenCode implementation family prints after the roster lines", async () => {
  writeFileSync(
    conf,
    "ARMS_ROSTER=claude opencode sol=vendor/main#high\nARMS_IMPLEMENTATION=opencode\n",
  );

  const result = await arms();
  expect(result.stdout).toBe(
    "claude cli=no\nopencode cli=no sol=vendor/main#high\nimplementation=opencode\n",
  );
});

test.each([
  ["ARMS_IMPLEMENTATION=claude\n", "claude is not lead, codex or opencode"],
  ["ARMS_IMPLEMENTATION=\n", "an empty value is not lead, codex or opencode"],
  ["ARMS_ROSTER=claude codex\nARMS_IMPLEMENTATION=opencode\n", "opencode is not in the roster"],
])(
  "an implementation value the roster cannot take leaves the lead writing: %j",
  (content, note) => {
    writeFileSync(conf, content);

    const result = readArms(env);
    expect(result.implementation).toBe("lead");
    expect(result.notes).toEqual([`${conf}: ${note}, the lead writes the code`]);
  },
);

test("a repeated implementation key keeps its first row", () => {
  writeFileSync(conf, "ARMS_IMPLEMENTATION=codex\nARMS_IMPLEMENTATION=lead\n");

  expect(readArms(env)).toEqual({
    roster: defaultRoster,
    implementation: "codex",
    notes: [`${conf}: ARMS_IMPLEMENTATION is set more than once, first row wins`],
  });
});

test("rewrite keeps unrelated content and collapses repeated roster rows", () => {
  const content = "# keep\nARMS_ROSTER=opencode sol=vendor/main\nWITH=\nARMS_ROSTER=codex\n";
  const rewritten = rewriteRoster(content, defaultRoster);
  expect(rewritten).toBe("# keep\nARMS_ROSTER=claude codex\nWITH=\n");
  expect(rewriteRoster(rewritten, defaultRoster)).toBe(rewritten);
  expect(rewriteRoster("# keep\nWITH=\n", defaultRoster)).toBe("# keep\nWITH=\n");
});

test("catalog uses models membership and model.list variants, not extra API models", async () => {
  stubOpencode(`case "$*" in
models) printf 'vendor/model/path@1:tag#part\\nother/plain\\n' ;;
'api model.list') printf '%s\\n' '{"data":[{"providerID":"vendor","id":"model/path@1:tag#part","variants":[{"id":"effort=high"}]},{"providerID":"extra","id":"absent","variants":[]}]}' ;;
*) exit 1 ;;
esac`);

  expect(await readOpencodeCatalog(env)).toEqual([
    { model: "vendor/model/path@1:tag#part", variants: ["effort=high"] },
    { model: "other/plain", variants: [] },
  ]);
});

test.each([
  ["exit 1", "opencode models failed"],
  [
    'if [ "$1" = models ]; then echo vendor/model; else exit 2; fi',
    "opencode api model.list failed",
  ],
  ["echo vendor/model", "opencode api model.list returned invalid JSON"],
  ['if [ "$1" = models ]; then echo vendor/model; else echo "{}"; fi', "no data array"],
  [
    'if [ "$1" = models ]; then echo vendor/model; else echo \'{"data":[{}]}\'; fi',
    "invalid model",
  ],
  [
    'if [ "$1" = models ]; then exit 0; else echo \'{"data":[]}\'; fi',
    "opencode models returned no models",
  ],
])("catalog failures name the failed command: %s", async (body, error) => {
  stubOpencode(body);
  await expect(readOpencodeCatalog(env)).rejects.toThrow(error);
});

test("catalog reports a held pipe once opencode exits", async () => {
  const pid = join(temporary, "sleep.pid");
  stubOpencode(`if [ "$1" = models ]; then sleep 30 & echo $! > ${pid}; echo vendor/model; exit 0; fi
echo '{"data":[]}'`);

  try {
    await expect(readOpencodeCatalog(env)).rejects.toThrow(
      /^opencode models: .*kept its output open/,
    );
  } finally {
    process.kill(Number(readFileSync(pid, "utf8")));
  }
}, 20_000);

test("catalog refuses a missing OpenCode executable", async () => {
  await expect(readOpencodeCatalog(env)).rejects.toThrow("opencode is not on PATH");
});

test("validation rejects missing models and unknown variants", () => {
  const catalog = [{ model: "vendor/main", variants: ["high"] }];
  expect(() => validateRoster(parseRoster("opencode sol=vendor/missing").roster, catalog)).toThrow(
    "model vendor/missing is not in the catalog",
  );

  expect(() => validateRoster(parseRoster("opencode sol=vendor/main#low").roster, catalog)).toThrow(
    "variant vendor/main#low is not in the catalog",
  );

  expect(() =>
    validateRoster(parseRoster("opencode sol=vendor/main#high").roster, catalog),
  ).not.toThrow();
});

function request(input: string, ...args: string[]) {
  const { child, result } = startCommand(
    [process.execPath, resolve(import.meta.dir, "cli.ts"), "arms", "resolve", ...args],
    { cwd: temporary, env, input: true },
  );

  child.stdin!.end(input);
  return result;
}

async function review(session: Facts) {
  const response = await request(JSON.stringify(session), "review", "--facts");
  expect(response.code).toBe(0);
  expect(response.stderr).toBe("");
  return JSON.parse(response.stdout);
}

test("review follows a lead switch and the actual writer regardless of catalog order", async () => {
  const first = await review(facts);
  expect(first).toEqual({
    role: "review",
    family: "claude",
    target: { ...opus, transport: "delegate_task" },
    launch: expect.objectContaining({ tool: "delegate_task" }),
    effort: "high",
    options: { effort: "high" },
    reason: expect.any(String),
    independence: "other-family",
    excluded: [],
  });

  const switched = { ...facts, lead: opus };
  expect(await review(switched)).toMatchObject({
    family: "gpt",
    target: { ...sol, transport: "delegate_task" },
    effort: "high",
    options: { reasoningEffort: "high" },
    independence: "other-family",
  });

  expect(await review({ ...switched, writers: [sol] })).toEqual(first);
  expect(await review({ ...facts, candidates: facts.candidates.toReversed() })).toEqual(first);
});

test("resolve validates the command and facts before any launch or write", async () => {
  const saved = "ARMS_ROSTER=opencode sol=vendor/main#high\n";
  writeFileSync(conf, saved);
  stubOpencode("touch launched");

  for (const args of [["review"], ["not-a-role", "--facts"], ["review", "--facts", "extra"]]) {
    const result = await request("", ...args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("renga arms resolve <role> --facts");
    expect(result.stdout).toBe("");
  }

  for (const input of [
    "{",
    "[]",
    "{}",
    JSON.stringify({ ...facts, approved: true }),
    JSON.stringify({ ...facts, writers: [{ ...lead, model: false }] }),
    JSON.stringify({ ...facts, candidates: [{ ...candidate(sol), options: { effort: [1] } }] }),
  ]) {
    const result = await request(input, "review", "--facts");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("facts");
    expect(result.stdout).toBe("");
  }

  const empty = await request(JSON.stringify({ ...facts, candidates: [] }), "review", "--facts");
  expect(empty.code).toBe(0);
  expect(JSON.parse(empty.stdout)).toEqual({
    role: "review",
    family: "unknown",
    target: null,
    launch: null,
    effort: null,
    options: {},
    reason: expect.any(String),
    independence: "none",
    excluded: [],
  });

  expect(readFileSync(conf, "utf8")).toBe(saved);
  expect(await Bun.file(join(temporary, "launched")).exists()).toBe(false);
});

const terra = { ...sol, model: "gpt-6.1-terra" };
const luna = { ...sol, model: "gpt-6-luna" };
const gemini = { provider: "antigravity", instance: "g", model: "gemini-3.1-pro" };
const pool = [astra, sol, terra, luna].map(candidate);

function guideExample(host: Facts["host"]): Facts {
  const guide = readFileSync(
    resolve(import.meta.dir, "../../../apps/docs/content/docs/workflow/models.mdx"),
    "utf8",
  );

  for (const [, input] of guide.matchAll(/```json\r?\n([\s\S]*?)```/g)) {
    const session: Facts = JSON.parse(input!);
    if (session.host === host) return session;
  }

  throw new Error(`Missing ${host} example in the models guide`);
}

test("the models guide previews T3 lead switches, delegated edits and disabled providers", async () => {
  const session = guideExample("t3");
  const claude = { target: opus, effort: "high", independence: "other-family" };
  const gpt = { target: sol, effort: "high", independence: "other-family" };

  expect(await review(session)).toMatchObject(claude);
  expect(await review({ ...session, lead: opus })).toMatchObject(gpt);
  expect(await review({ ...session, lead: gemini })).toMatchObject(claude);
  expect(await review({ ...session, writers: [opus] })).toMatchObject(gpt);

  const candidates = session.candidates.map((c) => ({ ...c, enabled: c.provider !== "claude" }));
  expect(await review({ ...session, candidates })).toMatchObject({
    ...gpt,
    independence: "same-family",
    excluded: [{ route: opus, reason: "disabled provider" }],
  });

  const disabled = session.candidates.map((c) => ({ ...c, enabled: false }));
  expect(await review({ ...session, candidates: disabled })).toMatchObject({
    target: null,
    launch: null,
    independence: "none",
  });
});

test("the models guide previews a standalone gateway with a family grant or an exact pin", async () => {
  const session = guideExample("codex");
  const gateway = session.candidates[0]!;
  const other = { ...gateway, model: "vendor/" + opus.model };
  const expected = {
    target: { provider: "opencode", model: "vendor/gpt-6.2-sol", transport: "cli" },
    family: "gpt",
    independence: "same-family",
    options: { variant: "high" },
  };

  expect((await review(session)).target).toBeNull();

  writeFileSync(conf, "ARMS_ROSTER=opencode:gpt\n");
  expect(await review(session)).toMatchObject(expected);
  expect((await review({ ...session, candidates: [other] })).target).toBeNull();

  writeFileSync(conf, "ARMS_ROSTER=opencode sol=vendor/gpt-6.2-sol#high\n");
  expect(await review(session)).toMatchObject(expected);
  expect((await review({ ...session, candidates: [other] })).target).toBeNull();
  const missing = { ...gateway, options: { variant: ["low"] } };
  expect((await review({ ...session, candidates: [missing] })).target).toBeNull();
});

function decide(role: Role, changes: Partial<Facts> = {}) {
  return resolveArm(role, { ...facts, ...changes }, readRouting(env));
}

test("strong roles require both a reasoning model and high effort", () => {
  const weak = { ...candidate(opus), options: { effort: ["medium"] } };
  for (const role of [
    "review",
    "second-review",
    "validate",
    "dismiss",
    "design",
    "explain",
    "synthesize",
    "panel",
  ] as const) {
    const decision = decide(role, { lead: opus, candidates: [...pool, weak] });
    expect(decision.target?.model).toBe(sol.model);
    expect(decision.effort).toBe("high");
    expect(decision.excluded).toHaveLength(4);
    expect(decide(role, { lead: opus, candidates: pool, critical: true }).target?.model).toBe(
      astra.model,
    );
  }

  expect(decide("review", { candidates: [candidate(astra)] }).reason).toContain("critical");
  expect(decide("review", { lead: opus, critical: true }).reason).toContain("sol");
  expect(decide("review", { candidates: [candidate(lead)] }).target).toBeNull();
});

test("exploration and comments use their own floors, even on a critical plan", () => {
  expect(decide("explore", { candidates: pool, critical: true })).toMatchObject({
    target: luna,
    effort: "low",
  });

  expect(decide("comments", { candidates: pool, critical: true })).toMatchObject({
    target: terra,
    effort: "medium",
  });

  expect(decide("comments", { candidates: [candidate(luna)] }).target).toBeNull();
  expect(decide("explore", { candidates: [candidate(terra)] }).effort).toBe("medium");
});

test("only implementation takes scoped write access and respects the configured provider", () => {
  writeFileSync(conf, "ARMS_IMPLEMENTATION=codex\n");
  const candidates = [candidate(opus), ...pool].map((c) => ({
    ...c,
    access: "scoped-write" as const,
  }));

  expect(decide("review", { candidates }).target).toBeNull();
  expect(decide("implement").target).toBeNull();

  for (const [difficulty, critical, model, effort] of [
    ["trivial", false, luna, "low"],
    ["normal", false, terra, "medium"],
    ["hard", false, sol, "high"],
    ["trivial", true, astra, "high"],
  ] as const)
    expect(decide("implement", { candidates, difficulty, critical })).toMatchObject({
      target: model,
      effort,
    });

  expect(decide("implement", { candidates: candidates.slice(0, 1) }).target).toBeNull();

  const missing = decide("implement", { candidates: [] });
  expect(missing.reason).toContain("Configured codex writer unavailable");
  expect(missing.reason).toContain("Preflight fallback: the lead writes code and tests");
  expect(missing.reason).toContain("Never retry a partial edit");
  expect(missing.launch).toBeNull();
});

test("native and delegated workers keep the same access and minimum effort", () => {
  for (const [role, profile, effort, access] of [
    ["design", sol, "high", "read"],
    ["explore", luna, "low", "read"],
    ["comments", terra, "medium", "read"],
    ["implement", terra, "medium", "scoped-write"],
  ] as const)
    for (const transport of ["native", "delegate_task"] as const) {
      const worker = {
        ...candidate(profile),
        transport,
        access,
        options: { reasoningEffort: [effort], serviceTier: ["default"] },
      };

      expect(decide(role, { candidates: [worker] })).toMatchObject({
        target: { ...profile, transport },
        launch: { tool: transport === "native" ? "spawn_agent" : "delegate_task" },
        effort,
      });

      const wrong = access === "read" ? "scoped-write" : "read";
      expect(decide(role, { candidates: [{ ...worker, access: wrong }] }).launch).toBeNull();
    }
});

test("standalone writers require a reachable instance and a supported write transport", () => {
  const writer: Candidate = {
    ...candidate(terra),
    transport: "cli",
    access: "scoped-write",
    instance: "codex",
  };

  const choose = (c: Candidate) => decide("implement", { host: "claude", candidates: [c] }).target;

  expect(choose(writer)?.model).toBe(terra.model);
  expect(choose({ ...writer, instance: "other" })).toBeNull();
  expect(choose({ ...writer, ...opus, instance: "claude", enforcement: "permissions" })).toBeNull();

  writeFileSync(conf, "ARMS_ROSTER=opencode sol=vendor/model#high\nARMS_IMPLEMENTATION=opencode\n");

  const pinned: Candidate = {
    ...writer,
    provider: "opencode",
    instance: "opencode",
    model: "vendor/model",
    options: { variant: ["high"] },
    enforcement: "permissions",
  };

  expect(choose(pinned)?.model).toBe("vendor/model");
  expect(choose({ ...pinned, enforcement: "prompt" })).toBeNull();

  const reader: Facts = { ...facts, host: "claude", candidates: [{ ...pinned, access: "read" }] };
  const launch = standaloneLaunch(decide("design", reader), reader);
  expect(launch?.transport === "cli" && launch.argv.slice(-2)).toEqual(["-m", "vendor/model#high"]);

  writeFileSync(
    conf,
    "ARMS_ROSTER=opencode sol=vendor/model#part#high\nARMS_IMPLEMENTATION=opencode\n",
  );

  const invalid = { ...pinned, model: "vendor/model#part" };
  expect(choose(invalid)).toBeNull();
  expect(
    decide("design", { host: "claude", candidates: [{ ...invalid, access: "read" }] }).target,
  ).toBeNull();
});

test("a native Claude worker can use the verified general purpose agent without an alias", () => {
  const worker: Candidate = {
    ...candidate(opus),
    transport: "native",
    enforcement: "prompt",
    options: { effort: ["high"], fastMode: [false], subagent_type: ["general-purpose"] },
  };

  const session = { lead: opus, candidates: [worker] };
  expect(decide("design", session).launch).toMatchObject({
    tool: "Agent",
    args: { subagent_type: "general-purpose", run_in_background: false },
  });

  worker.options.subagent_type = ["unknown"];
  expect(decide("design", session).launch).toBeNull();
});

test("only code review compares to writers, and unknown authors cannot prove diversity", () => {
  for (const role of ["design", "dismiss", "validate"] as const)
    expect(decide(role, { writers: [opus] }).target?.model).toBe(opus.model);

  expect(decide("review", { writers: [sol, opus] }).independence).toBe("same-family");
  expect(decide("review", { writers: [{ ...opus, model: null }, opus] })).toMatchObject({
    target: sol,
    independence: "unknown",
  });

  expect(decide("review", { lead: null })).toMatchObject({ target: opus, independence: "unknown" });
  expect(decide("review", { lead: gemini }).target?.model).toBe(opus.model);
});

test("validation follows the lead model and only accepts a fresh reader", () => {
  expect(decide("validate", { lead: gemini })).toMatchObject({
    target: opus,
    independence: "other-family",
  });

  expect(decide("validate", { lead: { ...opus, model: "unlisted" } })).toMatchObject({
    independence: "unknown",
  });

  writeFileSync(conf, "ARMS_ROSTER=claude\n");
  expect(decide("validate", { lead: opus })).toMatchObject({
    target: opus,
    independence: "same-family",
  });

  const candidates = [{ ...candidate(opus), fresh: false }];
  expect(decide("validate", { lead: opus, candidates })).toMatchObject({
    target: null,
    launch: null,
    independence: "none",
  });
});

test("dismiss follows the lead and requires a fresh reader even with one family", () => {
  expect(decide("dismiss")).toMatchObject({ target: opus, independence: "other-family" });
  expect(decide("dismiss", { lead: opus, writers: [sol] })).toMatchObject({
    target: sol,
    independence: "other-family",
  });

  const only = candidate(opus);
  expect(decide("dismiss", { lead: opus, candidates: [only] })).toMatchObject({
    target: opus,
    independence: "same-family",
  });

  expect(decide("dismiss", { lead: opus, candidates: [{ ...only, fresh: false }] })).toMatchObject({
    target: null,
    launch: null,
    independence: "none",
  });
});

test("family follows the model across drivers and provider prefixes", () => {
  const gateway = candidate({ provider: "claude", instance: "c", model: "openai/" + sol.model });
  gateway.enforcement = "permissions";
  const other = candidate({ ...sol, model: opus.model });
  writeFileSync(conf, "ARMS_ROSTER=codex:gpt,claude claude:gpt\n");
  expect(decide("review", { candidates: [gateway, other] })).toMatchObject({
    target: { ...sol, model: opus.model },
    family: "claude",
    independence: "other-family",
  });

  expect(decide("review", { candidates: [gateway] })).toMatchObject({
    family: "gpt",
    independence: "same-family",
  });

  const claude = candidate({ ...opus, provider: "claudeAgent" });
  writeFileSync(conf, "ARMS_ROSTER=claude codex:gpt,claude\n");
  expect(decide("review", { candidates: [other, claude] }).target?.instance).toBe(opus.instance);

  writeFileSync(conf, "ARMS_ROSTER=codex\n");
  expect(decide("review", { candidates: [other] }).target).toBeNull();
});

test("panel and second review fill missing families first, then distinct models", () => {
  const selected: Route[] = [{ ...opus, transport: "delegate_task" }];
  const candidates = [...facts.candidates, candidate(gemini)];
  writeFileSync(conf, "ARMS_ROSTER=claude codex antigravity:gemini\n");

  for (const role of ["panel", "second-review"] as const) {
    expect(decide(role, { selected, candidates })).toMatchObject({
      target: gemini,
      family: "gemini",
    });

    expect(decide(role, { selected })).toMatchObject({ target: sol, independence: "same-family" });
    expect(decide(role, { selected, candidates: [candidate(opus)] }).target?.model).toBe(
      opus.model,
    );

    expect(
      decide(role, {
        selected: [{ ...astra, transport: "delegate_task" }],
        critical: true,
        candidates: pool,
      }).target?.model,
    ).toBe(sol.model);
  }

  expect(
    decide("review", { candidates: [{ ...candidate(gemini), enabled: false }] }).reason,
  ).toContain("disabled");
});

test("panel ranking covers four synthetic qualified families before repeating a model", () => {
  const choices = [
    opus,
    sol,
    { ...sol, provider: "claude", instance: "alias" },
    gemini,
    { provider: "opencode", instance: "oc", model: "vendor/glm-test" },
  ].map((identity): Choice => ({
    target: { ...identity, transport: "delegate_task" },
    family: lineage(identity.model),
    tier: "sol",
    effort: "high",
    options: {},
    mode: "auto",
  }));

  for (const catalog of [choices, choices.toReversed()]) {
    const selected: Route[] = [];
    const families = [];
    for (let i = 0; i < 4; i++) {
      const next = selectQualifiedArm(catalog, {
        role: "panel",
        authors: [lead],
        lead,
        selected,
        requested: "sol",
      })!;

      selected.push(next.target);
      families.push(next.family);
    }

    expect(families).toEqual(["claude", "gemini", "glm", "gpt"]);
  }
});

test("a full panel covers all supported strong families before reusing a seat", () => {
  writeFileSync(conf, "ARMS_ROSTER=claude codex antigravity:gemini\n");
  const candidates = [...facts.candidates, candidate(gemini)];
  const selected: Route[] = [];
  for (const family of ["claude", "gemini", "gpt", "claude"] as const) {
    const result = decide("panel", { candidates, selected });
    expect(result.family).toBe(family);
    selected.push(result.target!);
  }

  expect(decide("panel", { candidates, selected }).target).toBeNull();
});

test("panel assignments use only available fresh children in either catalog order", () => {
  const gateway = candidate({ ...sol, provider: "claude", instance: "gateway" });
  const candidates = [...facts.candidates, gateway, candidate(terra)];
  writeFileSync(conf, "ARMS_ROSTER=claude:claude,gpt codex\n");

  for (const catalog of [candidates, candidates.toReversed()]) {
    const unavailable: Route[] = [{ ...opus, transport: "delegate_task" }];
    for (const [failed, expected] of [
      [[], [opus.model, sol.model, opus.model, opus.model]],
      [unavailable, [sol.model, sol.model, sol.model, sol.model]],
    ] satisfies [Route[], string[]][]) {
      const selected: Route[] = [];
      for (let i = 0; i < 4; i++) {
        const decision = decide("panel", {
          candidates: catalog,
          selected,
          unavailable: failed,
        });

        selected.push(decision.target!);
      }

      expect(selected.map((seat) => seat.model)).toEqual(expected);
    }

    const stale = catalog.map((c) => ({ ...c, fresh: c.model !== sol.model }));
    expect(decide("panel", { candidates: stale, unavailable }).target).toBeNull();
  }
});

test("an exact opaque pin can supply a distinct panel model without family credit", () => {
  writeFileSync(conf, "ARMS_ROSTER=codex opencode sol=vendor/main#high\n");
  const pinned = {
    ...candidate({ provider: "opencode", instance: "opencode", model: "vendor/main" }),
    transport: "cli" as const,
    enforcement: "permissions" as const,
    options: { variant: ["high"] },
  };

  const candidates = [pinned, { ...candidate(sol), transport: "native" as const }];
  for (const role of ["panel", "second-review"] as const) {
    const first = decide(role, { host: "codex", candidates });
    expect(first.family).toBe("gpt");
    expect(decide(role, { host: "codex", candidates, selected: [first.target!] })).toMatchObject({
      target: { model: pinned.model },
      family: "unknown",
      independence: "unknown",
    });
  }
});

test("same family prefers a distinct model, then a fresh native child on the same model", () => {
  const native = {
    ...candidate(sol),
    transport: "native" as const,
    options: { reasoningEffort: ["high"], serviceTier: ["default"] },
  };

  expect(
    decide("review", { lead: sol, critical: true, candidates: [native, candidate(astra)] }).target
      ?.model,
  ).toBe(astra.model);

  expect(decide("review", { lead: sol, candidates: [candidate(sol), native] })).toMatchObject({
    target: { ...sol, transport: "native" },
    independence: "same-family",
  });

  expect(
    decide("review", { lead: sol, candidates: [{ ...native, fresh: false }] }).target,
  ).toBeNull();

  expect(
    decide("review", {
      lead: sol,
      candidates: [native],
      unavailable: [{ ...sol, transport: "native" }],
    }).reason,
  ).toContain("unavailable");
});

test("host restrictions and unavailable routes are filtered before ranking in either catalog order", async () => {
  const candidates: Candidate[] = [
    ...[
      { enabled: false },
      { child: false },
      { crossProvider: false },
      { fresh: false },
      { checkout: false },
      { access: "none" as const },
      { runtimeModes: [] },
      { interactionModes: [] },
      { options: {} },
      { model: null },
      { transport: "cli" as const },
      { transport: "native" as const },
    ].map((change, i) => ({ ...candidate(opus), instance: String(i), ...change })),
    candidate(sol),
  ];

  const run = async (catalog: Candidate[]) =>
    (await request(JSON.stringify({ ...facts, candidates: catalog }), "review", "--facts")).stdout;

  const output = await run(candidates);
  expect(await run(candidates.toReversed())).toBe(output);
  const result = JSON.parse(output);
  expect(result.target.model).toBe(sol.model);
  expect(result.excluded).toHaveLength(candidates.length - 1);

  const cli = { ...candidate(sol), instance: "codex", transport: "cli" as const };
  expect(
    decide("review", { host: "claude", lead: opus, candidates: [candidate(sol), cli] }).target
      ?.transport,
  ).toBe("cli");

  expect(
    decide("review", {
      host: "claude",
      lead: opus,
      candidates: [{ ...cli, enforcement: "prompt" }],
    }).target,
  ).toBeNull();
});

test("saved grants stay narrow and invalid or conflicting tokens grant no access", () => {
  for (const roster of [
    "",
    "bad",
    "codex:*",
    "codex:gpt,",
    "codex:unknown",
    "codex:gpt,gpt",
    "codex:gpt codex:gpt",
    "codex:future codex:gpt",
    "codex:gpt codex:",
    "codex codex:*",
    "codex:gpt codex:claude",
    "codex codex:claude",
    "opencode sol=vendor/main opencode:gpt",
  ]) {
    writeFileSync(conf, `ARMS_ROSTER=${roster}\nARMS_ROSTER=codex\n`);
    expect(decide("review").target).toBeNull();
  }

  writeFileSync(conf, "ARMS_ROSTER=codex:gpt,unknown claude\n");
  expect(decide("review", { lead: opus })).toMatchObject({
    target: opus,
    independence: "same-family",
  });

  env.RENGA_CONF = temporary;
  expect(decide("review").target).toBeNull();
});

test("a family grant applies only on its provider, including after a lead switch", () => {
  const gateway = (model: string): Candidate => ({
    ...candidate({ provider: "claude", instance: "other", model }),
    enforcement: "permissions",
  });

  const gpt = gateway("vendor/" + sol.model);
  const allowed = candidate(gemini);
  const denied = [
    candidate(sol),
    gateway(gemini.model),
    candidate({ ...gemini, model: sol.model }),
  ];

  const candidates = [...denied, allowed, gpt];
  writeFileSync(conf, "ARMS_ROSTER=claude:gpt antigravity:gemini\n");
  expect(decide("review", { candidates })).toMatchObject({ target: gemini, effort: "high" });
  expect(decide("review", { candidates, lead: gemini })).toMatchObject({
    target: { instance: gpt.instance, model: gpt.model },
    effort: "high",
  });

  expect(decide("review", { candidates: denied }).target).toBeNull();
  expect(decide("review", { candidates: [{ ...allowed, enabled: false }] }).target).toBeNull();
  expect(decide("review", { candidates: [gateway("vendor/gpt-future")] }).reason).toContain(
    "unsupported model profile",
  );

  for (const conflict of [
    "opencode:gpt sol=bad",
    "opencode:gpt sol=vendor/main",
    "opencode sol=vendor/main opencode:*",
    "opencode:gpt opencode:gemini",
  ]) {
    writeFileSync(conf, `ARMS_ROSTER=${conflict} antigravity:gemini\n`);
    expect(serializeRoster(readArms(env).roster)).toBe("antigravity:gemini");
  }
});

function standalone(role: Role, candidates: Candidate[], critical = false) {
  return decide(role, {
    host: "codex",
    critical,
    candidates: candidates.map((c) => ({ ...c, transport: "cli", instance: "opencode" })),
  });
}

test("a recognized family without an automatic profile stays inactive with a reason", async () => {
  writeFileSync(conf, "ARMS_ROSTER=opencode:glm\n");
  const result = await arms();
  expect(result.stdout).toContain("grant=opencode:glm");
  expect(result.stderr).toContain("opencode:glm inactive");
  const glm: Candidate = {
    ...candidate({ provider: "opencode", instance: "oc", model: "vendor/glm-5.3" }),
    enforcement: "permissions",
  };

  expect(standalone("review", [glm]).target).toBeNull();
});

test("a legacy pin requires its exact model, advertised variant, quality and permission set", () => {
  writeFileSync(conf, "ARMS_ROSTER=opencode sol=vendor/main#high luna=vendor/small#low\n");
  const pinned: Candidate = {
    ...candidate({ provider: "opencode", model: "vendor/main", instance: "oc" }),
    enforcement: "permissions",
    options: { variant: ["high", "low"] },
  };

  expect(standalone("review", [pinned])).toMatchObject({
    family: "unknown",
    effort: "high",
    independence: "unknown",
    options: { variant: "high" },
  });

  expect(standalone("comments", [pinned]).effort).toBe("high");
  expect(standalone("explore", [pinned]).target).toBeNull();

  for (const change of [
    { model: "vendor/other" },
    { options: { variant: ["low"] } },
    { enforcement: "prompt" as const },
  ])
    expect(standalone("review", [{ ...pinned, ...change }]).target).toBeNull();

  writeFileSync(conf, "ARMS_ROSTER=opencode sol=vendor/main#low\n");
  expect(standalone("review", [pinned]).target).toBeNull();
});

test("fast options use local settings and never turn on by default", () => {
  const c = candidate(opus);
  c.options.fastMode = [true, false];
  const g = candidate(sol);
  g.options.serviceTier = ["default", "priority"];

  expect(decide("review", { candidates: [c] }).options.fastMode).toBe(false);
  expect(decide("review", { candidates: [g] }).options.serviceTier).toBe("default");

  writeFileSync(conf, "CODEX_FAST_MODE=yes\nCLAUDE_FAST_MODE=yes\n");
  expect(decide("review", { candidates: [c] }).options.fastMode).toBe(true);
  expect(decide("review", { candidates: [g] }).options.serviceTier).toBe("priority");
});

test("the installed facts example resolves using the default roster", async () => {
  const reference = readFileSync(
    resolve(import.meta.dir, "../../../skills/playbook/references/roles.md"),
    "utf8",
  );

  const example = reference.split("```json\n")[1]!.split("```")[0]!;
  const result = await request(example, "review", "--facts");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    target: { instance: "reader", model: opus.model },
    options: { effort: "high", fastMode: false },
  });
});

test("the roster round trips provider grants without broadening legacy access", async () => {
  const mixed = "claude codex opencode:claude,gpt antigravity:gemini";
  expect(serializeRoster(parseRoster(mixed).roster)).toBe(mixed);

  const value = "claude codex:claude,gpt opencode:gemini";
  writeFileSync(conf, `ARMS_ROSTER=${value}\nARMS_IMPLEMENTATION=codex\n`);
  const saved = readArms(env);
  expect(serializeRoster(saved.roster)).toBe(value);
  expect((await arms()).stdout).toBe(
    "claude cli=no\ncodex cli=no\ngrant=codex:claude,gpt\ngrant=opencode:gemini\nimplementation=codex\n",
  );
});

test("a config lookup failure or an invalid writer cannot grant a substitute writer", () => {
  writeFileSync(conf, "ARMS_ROSTER=claude\nARMS_IMPLEMENTATION=codex\n");
  const candidates: Candidate[] = [{ ...candidate(opus), access: "scoped-write" }];
  expect(decide("implement", { candidates }).target).toBeNull();

  env.RENGA_CONF = join(conf, "unreachable");
  expect(decide("review").target).toBeNull();
});

test("the native child wins a tie across names for the same driver", () => {
  const native: Candidate = {
    ...candidate(opus),
    provider: "claudeAgent",
    transport: "native",
    options: { effort: ["high"], fastMode: [false] },
  };

  expect(
    decide("review", { lead: opus, candidates: [native, candidate(opus)] }).target?.transport,
  ).toBe("native");
});

test("legacy GLM mappings keep their tier and critical fallback reports the mapped tier", () => {
  writeFileSync(conf, "ARMS_ROSTER=opencode terra=opencode/glm-5.3#high sol=vendor/main#high\n");
  const mapped: Candidate = {
    ...candidate({ provider: "opencode", instance: "oc", model: "opencode/glm-5.3" }),
    enforcement: "permissions",
    options: { variant: ["high"] },
  };

  expect(standalone("comments", [mapped])).toMatchObject({
    family: "glm",
    effort: "high",
  });

  expect(standalone("review", [{ ...mapped, model: "vendor/main" }], true).reason).toContain("sol");
});

test("an automatic Claude grant on Codex cannot send the legacy writer to GPT", async () => {
  writeFileSync(conf, "ARMS_ROSTER=codex:claude\nARMS_IMPLEMENTATION=codex\n");
  expect((await arms()).stdout).toBe("grant=codex:claude\nimplementation=lead\n");

  const candidates: Candidate[] = [sol, { ...sol, model: opus.model }].map((identity) => ({
    ...candidate(identity),
    access: "scoped-write",
  }));

  expect(decide("implement", { candidates })).toMatchObject({
    family: "claude",
    target: { model: opus.model },
  });
});

test("known authors still establish a same-family match and resolved Claude aliases keep lineage", () => {
  const authors = [
    { ...opus, model: null },
    { ...opus, model: "us.anthropic.claude-opus-5-5-v1:0" },
  ];

  const alias = candidate({ ...opus, model: opus.model + "[1m]" });
  expect(decide("review", { writers: authors, candidates: [alias] }).independence).toBe(
    "same-family",
  );

  const writer = { ...opus, model: "us.anthropic.claude-opus-4-6-v1" };
  expect(decide("review", { writers: [writer], candidates: [alias] }).independence).toBe(
    "same-family",
  );

  const judgment = candidate({ ...opus, model: "claude-fable-5-2" });
  expect(decide("design", { candidates: [judgment] })).toMatchObject({
    family: "claude",
    effort: "high",
  });

  expect(decide("review", { candidates: [judgment, candidate(opus)] }).target?.model).toBe(
    opus.model,
  );
});

test("a model-only pin can select an advertised OpenCode variant at the exact effort", () => {
  writeFileSync(conf, "ARMS_ROSTER=opencode sol=openai/gpt-6.2-sol\n");
  const c: Candidate = {
    ...candidate({ provider: "opencode", instance: "oc", model: "openai/gpt-6.2-sol" }),
    enforcement: "permissions",
    options: { variant: ["low", "high"] },
  };

  expect(standalone("review", [c])).toMatchObject({
    target: { model: c.model },
    options: { variant: "high" },
  });

  expect(standalone("review", [{ ...c, options: { variant: ["low"] } }]).target).toBeNull();
});

test("scoped work prefers its requested tier before switching family", () => {
  const candidates = [candidate(opus), ...pool];
  expect(decide("explore", { candidates }).target?.model).toBe(luna.model);
  expect(decide("comments", { candidates }).target?.model).toBe(terra.model);

  const workers: Candidate[] = candidates.map((c) => ({ ...c, access: "scoped-write" }));
  expect(decide("implement", { candidates: workers }).target?.model).toBe(terra.model);
  expect(decide("review", { candidates, critical: true }).target?.model).toBe(opus.model);
});
