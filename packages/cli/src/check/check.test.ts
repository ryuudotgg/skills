import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { areas } from "../cli.ts";
import { splitlines } from "../hooks/text.ts";
import { check, checkCommands, commandHead, playbookCap } from "./check.ts";
import { shlex } from "./shlex.ts";

const checkout = resolve(import.meta.dir, "../../../..");
const registry = { verbs: areas.flatMap((area) => area.verbs) };
const temporary = mkdtempSync(join(tmpdir(), "renga-check-"));
const clean = join(temporary, "clean");
const roots: string[] = [];

beforeAll(() => {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "-co", "--exclude-standard"], {
    cwd: checkout,
  });

  expect(listed.exitCode).toBe(0);

  for (const file of new Set(listed.stdout.toString().split("\0").filter(Boolean))) {
    if (
      file.startsWith("packages/cli/src/check/fixtures/") ||
      file.startsWith("scripts/fixtures/") ||
      !existsSync(join(checkout, file))
    )
      continue;

    mkdirSync(dirname(join(clean, file)), { recursive: true });
    cpSync(join(checkout, file), join(clean, file));
  }
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(temporary, { recursive: true, force: true });
});

function fixture(overlay?: string): string {
  const root = mkdtempSync(join(temporary, "case-"));
  roots.push(root);
  cpSync(clean, root, { recursive: true });
  if (overlay) cpSync(join(import.meta.dir, "fixtures", overlay), root, { recursive: true });

  return root;
}

const mirror = "policy:\n  allow_implicit_invocation: false\n";

function bareRoot(files: Record<string, string> = {}, overlay?: string): string {
  const root = mkdtempSync(join(temporary, "bare-"));
  roots.push(root);

  const base = {
    NOTICE: "",
    "skills/playbook/SKILL.md": "---\nname: playbook\ndescription: demo\n---\n",
    "skills/playbook/references/codex-arms.md":
      '| tier | -m | effort | use |\n| --- | --- | --- | --- |\n| small | model | low | demo |\n\ncodex -c sandbox_mode=\'"read-only"\' review -c model_reasoning_effort="low"\n',
  };

  function write(entries: Record<string, string>): void {
    for (const [local, text] of Object.entries(entries)) {
      mkdirSync(dirname(join(root, local)), { recursive: true });
      writeFileSync(join(root, local), text);
    }
  }

  write(base);
  if (overlay) cpSync(join(import.meta.dir, "fixtures", overlay), root, { recursive: true });
  write(files);

  return root;
}

const restatement = "Never commit it.";
const restated = "restates the owner delivery rule, point at references/delivery.md";

function ownerFixture(): { root: string; reported: string[] } {
  const root = fixture("delivery-restatement");
  const reported: string[] = [];

  function edit(local: string, change: (text: string) => string): void {
    const path = join(root, local);
    writeFileSync(path, change(readFileSync(path, "utf8")));
  }

  function ownSections(local: string, headings: readonly string[]): void {
    writeFileSync(
      join(root, local),
      headings.map((heading) => `${heading}\n\n${restatement}\n`).join("\n"),
    );
  }

  function appendSection(local: string, heading: string): void {
    edit(local, (text) => {
      const appended = `${text}${heading}\n${restatement}\n`;
      reported.push(`${local}:${appended.split("\n").length - 1}: ${restated}`);
      return appended;
    });
  }

  ownSections("skills/plans/references/do.md", [
    "## /plans do `[id]`",
    "## /plans do `<ctx-slug>`",
  ]);

  ownSections("skills/plans/references/review.md", ["## /plans review `<id>`"]);

  appendSection("skills/plans/references/do.md", "## Fixture");
  appendSection("skills/plans/references/review.md", "## Fixture");
  appendSection("skills/plans/references/new.md", "## /plans do");
  appendSection("skills/plans/SKILL.md", "## /plans do");

  return { root, reported };
}

function runCheck(root: string) {
  const result = Bun.spawnSync([join(checkout, "skills/playbook/bin/renga"), "check", root], {
    cwd: checkout,
    stdout: "pipe",
    stderr: "pipe",
  });

  expect(result.stderr.toString()).toBe("");
  return { code: result.exitCode, lines: splitlines(result.stdout.toString()) };
}

test("owner restatement fixture", () => {
  const { root, reported } = ownerFixture();
  const result = runCheck(root);
  expect(result.code).toBe(1);
  expect(result.lines.sort()).toEqual(
    [
      `skills/fixture-owner/SKILL.md:6: ${restated}`,
      `skills/fixture-owner/SKILL.md:8: ${restated}`,
      ...reported,
      "6 error(s)",
    ].sort(),
  );
});

test("shared model effort fixture", () => {
  expect(runCheck(bareRoot({}, "codex-effort"))).toEqual({
    code: 1,
    lines: [
      "skills/fixture-effort/SKILL.md:9: codex exec invocation pins low, but model-b requires high or medium",
      "skills/fixture-effort/SKILL.md:10: codex exec invocation pins high, but model-a requires low",
      "2 error(s)",
    ],
  });
});

test("Claude reader examples keep the exact restricted argument list", () => {
  const reference = readFileSync(join(checkout, "skills/playbook/references/claude.md"), "utf8");
  const command = reference.split("```sh\n")[1]!.split("\n```")[0]!.replaceAll("\\\n", " ");
  const unsafe = [
    command.replace(' --tools ""', ""),
    command.replace('--tools ""', "--tools Bash"),
    command.replace("--strict-mcp-config", ""),
    command.replace('{"mcpServers":{}}', '{"mcpServers":{"extra":{}}}'),
    command.replace("--no-session-persistence", ""),
    command.replace("--effort high", ""),
    command.replace("claude-opus-5-5", "opus"),
    command + " --fallback-model sonnet",
    command + " --dangerously-skip-permissions",
    command + " --tools Read",
    command + " --resume session",
    command + " 'inline prompt'",
    "claude --print --model opus",
    "claude > log --print --tools Read",
    "claude 2>&1 --print --tools Read",
    command + " > log --tools Read",
    "claude --resume abc -p",
    "claude -p --tools '",
  ];

  const errors = check(bareRoot({ "README.md": [command, ...unsafe].join("\n") }), registry);
  expect(errors.filter((error) => error.includes("Claude"))).toEqual(
    unsafe.map((_, i) =>
      expect.stringMatching(new RegExp("^README.md:" + (i + 2) + ": (unsafe|malformed) Claude")),
    ),
  );
});

test("opencode run fixture", () => {
  expect(runCheck(bareRoot({}, "opencode-run"))).toEqual({
    code: 1,
    lines: [
      "skills/fixture-opencode/SKILL.md:8: opencode run takes no --variant, pin it as -m provider/model#variant",
      "skills/fixture-opencode/SKILL.md:8: opencode run invocation leaves its variant unpinned: provider/model is not provider/model#variant",
      "skills/fixture-opencode/SKILL.md:9: opencode run invocation leaves its variant unpinned: provider/model is not provider/model#variant",
      "skills/fixture-opencode/SKILL.md:10: opencode run invocation does not pin its model with -m",
      "skills/fixture-opencode/SKILL.md:11: opencode run invocation does not pin its permissions with OPENCODE_CONFIG_CONTENT",
      "skills/fixture-opencode/SKILL.md:12: opencode run invocation lacks --standalone, so OPENCODE_CONFIG_CONTENT never reaches its server",
      "skills/fixture-opencode/SKILL.md:13: opencode run invocation lacks --auto, so it waits on the operator",
      "skills/fixture-opencode/SKILL.md:18: opencode run invocation does not pin its model with -m",
      "skills/fixture-opencode/SKILL.md:18: opencode run invocation does not pin its permissions with OPENCODE_CONFIG_CONTENT",
      "skills/fixture-opencode/SKILL.md:18: opencode run invocation lacks --auto, so it waits on the operator",
      "skills/fixture-opencode/SKILL.md:19: opencode run invocation does not pin its permissions with OPENCODE_CONFIG_CONTENT",
      "skills/fixture-opencode/SKILL.md:20: opencode run invocation does not pin its model with -m",
      "skills/fixture-opencode/SKILL.md:20: opencode run invocation lacks --standalone, so OPENCODE_CONFIG_CONTENT never reaches its server",
      "skills/fixture-opencode/SKILL.md:20: opencode run invocation lacks --auto, so it waits on the operator",
      "skills/fixture-opencode/SKILL.md:21: opencode run invocation leaves its variant unpinned: provider/model# is not provider/model#variant",
      "skills/fixture-opencode/SKILL.md:22: opencode run invocation does not pin its permissions with OPENCODE_CONFIG_CONTENT",
      "16 error(s)",
    ],
  });
});

test("codex hooks prefix fixture", () => {
  expect(runCheck(bareRoot({}, "codex-hooks"))).toEqual({
    code: 1,
    lines: [
      "skills/fixture-hooks/SKILL.md:8: codex exec read-only invocation lacks the AGENT_HOOKS=0 prefix",
      "skills/fixture-hooks/SKILL.md:10: codex exec workspace-write invocation carries AGENT_HOOKS=0, which turns its edit hooks off",
      "skills/fixture-hooks/SKILL.md:13: codex exec read-only invocation lacks the AGENT_HOOKS=0 prefix",
      "skills/fixture-hooks/SKILL.md:15: codex exec workspace-write invocation carries AGENT_HOOKS=0, which turns its edit hooks off",
      "skills/fixture-hooks/SKILL.md:16: codex exec invocation does not pin its sandbox with -s",
      "skills/fixture-hooks/SKILL.md:17: codex exec workspace-write invocation carries AGENT_HOOKS=0, which turns its edit hooks off",
      "skills/fixture-hooks/SKILL.md:17: codex exec read-only invocation lacks the AGENT_HOOKS=0 prefix",
      "skills/fixture-hooks/SKILL.md:18: codex exec workspace-write invocation carries AGENT_HOOKS=0, which turns its edit hooks off",
      "skills/fixture-hooks/SKILL.md:19: codex exec workspace-write invocation carries AGENT_HOOKS=0, which turns its edit hooks off",
      "skills/fixture-hooks/SKILL.md:19: codex exec read-only invocation lacks the AGENT_HOOKS=0 prefix",
      "10 error(s)",
    ],
  });
});

test("codex policy fixture", () => {
  expect(runCheck(bareRoot({}, "codex-policy"))).toEqual({
    code: 1,
    lines: [
      "skills/fixture-flag/SKILL.md:4: disable-model-invocation: true without agents/openai.yaml",
      "skills/fixture-mirror/agents/openai.yaml: mirror without disable-model-invocation: true in SKILL.md",
      "2 error(s)",
    ],
  });
});

test("quoted flag pairs with its mirror", () => {
  const root = bareRoot({ "skills/fixture-flag/agents/openai.yaml": mirror }, "codex-policy");
  const path = join(root, "skills/fixture-flag/SKILL.md");
  writeFileSync(path, readFileSync(path, "utf8").replace(": true", ': "true"'));
  rmSync(join(root, "skills/fixture-mirror/agents"), { recursive: true });

  expect(runCheck(root)).toEqual({ code: 0, lines: ["ok"] });
});

test.each([
  ["empty", ""],
  ["malformed", "policy: [\n"],
  ["missing policy", "interface:\n  display_name: Playbook\n"],
  ["enabled", "policy:\n  allow_implicit_invocation: true\n"],
  ["extra key", "policy:\n  allow_implicit_invocation: false\n  products: [codex]\n"],
])("%s mirror fails beside its flag", (_, text) => {
  const root = bareRoot({
    "skills/playbook/SKILL.md":
      "---\nname: playbook\ndescription: demo\ndisable-model-invocation: true\n---\n",
    "skills/playbook/agents/openai.yaml": text,
  });

  expect(runCheck(root)).toEqual({
    code: 1,
    lines: [
      "skills/playbook/agents/openai.yaml: mirror must hold only policy with allow_implicit_invocation: false",
      "1 error(s)",
    ],
  });
});

test("playbook cap fixture", () => {
  expect(
    runCheck(bareRoot({ "skills/playbook/agents/openai.yaml": mirror }, "playbook-cap")),
  ).toEqual({
    code: 1,
    lines: [
      `skills/playbook/SKILL.md: 16538 bytes, cap ${playbookCap}: move detail to references/ or cut`,
      "1 error(s)",
    ],
  });
});

test("plans skill cap fixture", () => {
  const root = fixture();
  const path = join(root, "skills/plans/SKILL.md");
  const original = readFileSync(path, "utf8");
  function padTo(size: number): void {
    writeFileSync(path, `${original}${"\n".repeat(size - Buffer.byteLength(original))}`);
  }

  padTo(22000);
  expect(runCheck(root)).toEqual({ code: 0, lines: ["ok"] });

  padTo(22001);
  expect(runCheck(root)).toEqual({
    code: 1,
    lines: [
      "skills/plans/SKILL.md: 22001 bytes, cap 22000: move detail to references/ or cut",
      "1 error(s)",
    ],
  });
});

test("real repository", () => {
  expect(runCheck(checkout)).toEqual({ code: 0, lines: ["ok"] });
});

function noticeLine(root: string, line: string, replacement = line): number {
  const path = join(root, "NOTICE");
  const lines = readFileSync(path, "utf8").split("\n");
  const index = lines.indexOf(line);
  expect(index).not.toBe(-1);

  lines[index] = replacement;
  writeFileSync(path, lines.join("\n"));

  return index + 1;
}

test("NOTICE path that does not exist", () => {
  const root = fixture();
  const line = noticeLine(root, "    skills/greptile", "    skills/greploop");

  expect(runCheck(root)).toEqual({
    code: 1,
    lines: [`NOTICE:${line}: greploop names skills/greploop, which does not exist`, "1 error(s)"],
  });
});

test("missing NOTICE", () => {
  const root = fixture();
  rmSync(join(root, "NOTICE"));
  expect(runCheck(root)).toEqual({ code: 1, lines: ["NOTICE: no NOTICE file", "1 error(s)"] });
});

test("missing NOTICE license text", () => {
  const root = fixture();
  const line = noticeLine(root, "  License Text: third-party/Apache-2.0.txt");
  rmSync(join(root, "third-party/Apache-2.0.txt"));

  expect(runCheck(root)).toEqual({
    code: 1,
    lines: [
      `NOTICE:${line}: Impeccable names third-party/Apache-2.0.txt, which does not exist`,
      "1 error(s)",
    ],
  });
});

test("NOTICE path outside the repository", () => {
  const root = fixture();
  const line = noticeLine(root, "    skills/greptile", "    ../case-outside");
  writeFileSync(join(dirname(root), "case-outside"), "");

  expect(runCheck(root)).toEqual({
    code: 1,
    lines: [
      `NOTICE:${line}: greploop names ../case-outside, which is outside the repository`,
      "1 error(s)",
    ],
  });
});

test("reviewer module fixture", () => {
  const { root } = ownerFixture();
  rmSync(join(root, "skills/coderabbit/reviewer.ts"));
  const result = runCheck(root);
  expect(result.code).toBe(1);
  expect(result.lines).toContain("skills/coderabbit/reviewer.conf: no reviewer.ts");
});

test("reviewer TypeScript fixture", () => {
  const root = fixture();
  expect(runCheck(root)).toEqual({ code: 0, lines: ["ok"] });

  rmSync(join(root, "skills/greptile/reviewer.ts"));
  const result = runCheck(root);
  expect(result.code).toBe(1);
  expect(result.lines).toContain("skills/greptile/reviewer.conf: no reviewer.ts");
});

test.each([
  ["cli-flag", "skills/fixture-flag/SKILL.md:6: renga plans frontier does not accept --bogus"],
  ["cli-verb", "skills/fixture-verb/SKILL.md:6: unknown verb renga nosuchverb"],
  [
    "script-path",
    "skills/fixture-script/SKILL.md:6: script <skill>/scripts/frontier.sh does not exist",
  ],
])("acceptance 2 %s fixture", (overlay, message) => {
  expect(runCheck(bareRoot({}, overlay))).toEqual({ code: 1, lines: [message, "1 error(s)"] });
});

describe("shlex", () => {
  test("unclosed quote", () => {
    expect(() => shlex("one 'two")).toThrow("No closing quotation");
    expect(() => shlex('one "two')).toThrow("No closing quotation");
  });

  test("trailing backslash", () => {
    expect(() => shlex("one \\")).toThrow("No escaped character");
    expect(() => shlex('"one\\')).toThrow("No escaped character");
  });

  test("double quote escapes", () => {
    expect(shlex(String.raw`"a\"b\\c\$d\qe"`)).toEqual(['a"b\\c\\$d\\qe']);
    expect(shlex('"a\\\nb"')).toEqual(["a\\\nb"]);
    expect(shlex("one\\ two 'three\\four' \"\" a'b'c # literal")).toEqual([
      "one two",
      "three\\four",
      "",
      "abc",
      "#",
      "literal",
    ]);
  });
});

describe("command scanner", () => {
  test("CLI paths count only in code and spans open on even backticks", () => {
    expect(
      checkCommands(
        "Run skills/playbook/bin/renga to see the verbs.\n`echo`renga nosuchverb`\n",
        registry.verbs,
      ),
    ).toEqual([]);

    expect(
      checkCommands(
        "```sh\nbin/renga nosuchverb\n```\n~~~sh\nbin/renga nosuchverb\n~~~\nRun bin/renga nosuchverb",
        registry.verbs,
      ),
    ).toEqual([
      { line: 2, message: "unknown verb renga nosuchverb" },
      { line: 5, message: "unknown verb renga nosuchverb" },
    ]);
  });

  test("JSON hook commands stop at the closing double quote", () => {
    expect(
      checkCommands(
        '"command": "~/.agents/skills/playbook/bin/renga hook nosuch" }]',
        registry.verbs,
      ),
    ).toEqual([{ line: 1, message: "unknown verb renga hook nosuch" }]);
  });

  test("backslash continuations report the first command line", () => {
    expect(
      checkCommands("```sh\nbin/renga plans frontier \\\n  --bogus\n```", registry.verbs),
    ).toEqual([{ line: 2, message: "renga plans frontier does not accept --bogus" }]);

    expect(checkCommands("`renga plans frontier \\\n  --bogus`", registry.verbs)).toEqual([
      { line: 1, message: "renga plans frontier does not accept --bogus" },
    ]);
  });

  test("fenced description columns end the command", () => {
    expect(
      checkCommands("~~~sh\nbin/renga plans frontier  --description\n~~~", registry.verbs),
    ).toEqual([]);

    expect(
      checkCommands('```sh\nbin/renga plans frontier "two  spaces" --bogus\n```', registry.verbs),
    ).toEqual([{ line: 2, message: "renga plans frontier does not accept --bogus" }]);
  });

  test("flag alternatives, terminators and leading root assignments", () => {
    expect(checkCommands("`renga plans frontier [--next|--bogus]`", registry.verbs)).toEqual([
      { line: 1, message: "renga plans frontier does not accept --bogus" },
    ]);

    expect(
      checkCommands("`renga plans frontier [--next|--stacks-on <id>] -- --bogus`", registry.verbs),
    ).toEqual([]);

    expect(checkCommands("`bin/renga --root=<root> nosuchverb`", registry.verbs)).toEqual([
      { line: 1, message: "renga does not accept --root=<root>" },
    ]);
  });

  test("leading options other than --root and --help are refused whole", () => {
    expect(checkCommands("`bin/renga --bogus nosuchverb`", registry.verbs)).toEqual([
      { line: 1, message: "renga does not accept --bogus" },
    ]);

    expect(checkCommands("`renga --bogus plans frontier`", registry.verbs)).toEqual([
      { line: 1, message: "renga does not accept --bogus" },
    ]);

    expect(checkCommands("`bin/renga --root=<root> plans frontier`", registry.verbs)).toEqual([
      { line: 1, message: "renga does not accept --root=<root>" },
    ]);

    expect(checkCommands("```sh\nrenga --root <root> plans bogus\n```", registry.verbs)).toEqual([
      { line: 2, message: "unknown verb renga plans bogus" },
    ]);

    expect(checkCommands("`renga --help`", registry.verbs)).toEqual([]);
  });

  test("verbs with flagless usage reject unknown flags", () => {
    expect(checkCommands("`renga check --bogus`", registry.verbs)).toEqual([
      { line: 1, message: "renga check does not accept --bogus" },
    ]);
  });

  test.each(["```", "~~~"])(
    "bare renga invocations in %s fences check verbs and flags",
    (fence) => {
      expect(
        checkCommands(
          `${fence}sh\n  renga round gate <pr> --bogus\n\trenga nosuch\n${fence}\nrenga nosuch`,
          registry.verbs,
        ),
      ).toEqual([
        { line: 2, message: "renga round gate does not accept --bogus" },
        { line: 3, message: "unknown verb renga nosuch" },
      ]);
    },
  );

  test("fenced shell prompt lines check like bare ones", () => {
    expect(checkCommands("```sh\n$ renga plans bogus --nope\n```", registry.verbs)).toEqual([
      { line: 2, message: "unknown verb renga plans bogus" },
    ]);

    expect(checkCommands("```sh\n$ renga plans frontier --next\n```", registry.verbs)).toEqual([]);

    expect(checkCommands("$ renga plans bogus --nope", registry.verbs)).toEqual([]);
  });

  test.each([
    "bin/renga",
    "<playbook>/bin/renga",
    "../bin/renga",
    "../playbook/bin/renga",
    "skills/playbook/bin/renga",
    "~/.agents/skills/playbook/bin/renga",
    '"$root/playbook/bin/renga"',
    "'<renga checkout>/skills/playbook/bin/renga'",
  ])("scans %s", (path) => {
    expect(checkCommands(`Run \`${path} nosuchverb\`.`, registry.verbs)).toEqual([
      { line: 1, message: "unknown verb renga nosuchverb" },
    ]);
  });

  test("backticked renga spans", () => {
    expect(checkCommands("`renga nosuchverb` and `renga test --all`", registry.verbs)).toEqual([
      { line: 1, message: "unknown verb renga nosuchverb" },
    ]);
  });

  test("namespace flags use the union of usages", () => {
    expect(
      checkCommands("`renga plans --help --next` and `renga round --wait`", registry.verbs),
    ).toEqual([]);

    expect(checkCommands("`renga plans --bogus`", registry.verbs)).toEqual([
      { line: 1, message: "renga plans does not accept --bogus" },
    ]);

    expect(checkCommands("`renga plans nosuchverb`", registry.verbs)).toEqual([
      { line: 1, message: "unknown verb renga plans nosuchverb" },
    ]);
  });

  test("--root and --help skip only leading global options", () => {
    expect(
      checkCommands(
        "`bin/renga --help --root '/tmp/space root' plans frontier --help`",
        registry.verbs,
      ),
    ).toEqual([]);

    expect(checkCommands("`bin/renga --root <root> --help nosuchverb`", registry.verbs)).toEqual([
      { line: 1, message: "unknown verb renga nosuchverb" },
    ]);

    expect(checkCommands("`bin/renga plans frontier --root <root>`", registry.verbs)).toEqual([
      { line: 1, message: "renga plans frontier does not accept --root" },
    ]);

    expect(checkCommands("`bin/renga --root`", registry.verbs)).toEqual([]);
  });

  test("longest verb wins and flags use token boundaries", () => {
    expect(checkCommands("`bin/renga plans frontier --bogus=value`", registry.verbs)).toEqual([
      { line: 1, message: "renga plans frontier does not accept --bogus" },
    ]);

    expect(checkCommands("`renga pr watch -m`", registry.verbs)).toEqual([
      { line: 1, message: "renga pr watch does not accept -m" },
    ]);

    expect(
      checkCommands(
        "`renga pr watch [--pretty], (--allow-draft) --timeout=4 -- -`",
        registry.verbs,
      ),
    ).toEqual([]);
  });

  test("bracket alternatives and quoted operators stay inside the command", () => {
    expect(checkCommands("`renga plans frontier [--next | --bogus]`", registry.verbs)).toEqual([
      { line: 1, message: "renga plans frontier does not accept --bogus" },
    ]);

    expect(
      checkCommands(
        '`bin/renga plans frontier "/tmp/a;b" --bogus; echo --another`',
        registry.verbs,
      ),
    ).toEqual([{ line: 1, message: "renga plans frontier does not accept --bogus" }]);

    expect(commandHead('codex exec -C "/tmp/a;b"; echo')).toBe('codex exec -C "/tmp/a;b"');
  });

  test("invalid quotes and empty commands are skipped", () => {
    expect(checkCommands('`bin/renga plans frontier "unclosed`', registry.verbs)).toEqual([]);
    expect(checkCommands("```sh\nbin/renga plans frontier \\", registry.verbs)).toEqual([]);
    expect(checkCommands("`bin/renga`", registry.verbs)).toEqual([]);
  });
});

describe("repository contracts", () => {
  test("sentence periods do not hide script paths", () => {
    const root = bareRoot({
      "skills/playbook/SKILL.md":
        "---\nname: playbook\ndescription: demo\n---\n\nRun <skill>/scripts/frontier.sh.\n<skill>/scripts/frontier.sh.extra <skill>/scripts/frontier.sh/child\n",
    });

    expect(check(root, registry)).toEqual([
      "skills/playbook/SKILL.md:6: script <skill>/scripts/frontier.sh does not exist",
    ]);
  });

  test("directory walks and skill listings skip symlinked directories", () => {
    const root = fixture();
    const outside = mkdtempSync(join(temporary, "linked-"));
    roots.push(outside);

    writeFileSync(join(outside, "bad.md"), "`renga nosuchverb`\n");
    symlinkSync(outside, join(root, "skills/linked"));
    symlinkSync(outside, join(root, "evals/linked"));
    symlinkSync(outside, join(root, "apps/docs/content/linked"));

    expect(check(root, registry)).toEqual([]);
  });

  test("CRLF SKILL frontmatter passes", () => {
    const root = bareRoot({
      "skills/demo/SKILL.md": "---\r\nname: demo\r\ndescription: demo\r\n---\r\n",
    });

    expect(check(root, registry)).toEqual([]);
  });

  test.each([
    ["optional: false", 4, "optional must be true"],
    ["requires : prs", 4, "requires needs optional: true"],
    ['optional: true\n"requires": [prs, other]', 5, "an optional skill's requires must be prs"],
  ])("extension metadata %j", (metadata, line, message) => {
    const root = bareRoot({
      "skills/demo/SKILL.md": `---\nname: demo\ndescription: demo\n${metadata}\n---\n`,
    });

    expect(check(root, registry)).toEqual([`skills/demo/SKILL.md:${line}: ${message}`]);
  });

  test.each([
    [
      "name: demo\nname: other\ndescription: demo",
      1,
      "frontmatter does not parse: duplicate key name",
    ],
    ["name: demo\ndescription: demo\noptional: false", 4, "optional must be true"],
  ])("indented frontmatter %j", (metadata, line, message) => {
    const rows = metadata.split("\n").map((row) => `  ${row}`);
    const root = bareRoot({ "skills/demo/SKILL.md": `---\n${rows.join("\n")}\n---\n` });
    expect(check(root, registry)).toEqual([`skills/demo/SKILL.md:${line}: ${message}`]);
  });

  test("optional description containing requires passes", () => {
    const root = bareRoot({
      "skills/demo/SKILL.md":
        "---\nname: demo\ndescription: requires a token\noptional: true\n---\n",
    });

    expect(check(root, registry)).toEqual([]);
  });

  test("delivery restatements use Unicode word boundaries", () => {
    const root = bareRoot({ "README.md": "éNever commit it.\nNever commit it.\n" });
    expect(check(root, registry)).toEqual([
      "README.md:2: restates the owner delivery rule, point at references/delivery.md",
    ]);
  });

  test("release notes and AGENTS.md get the prose checks", () => {
    const root = bareRoot({
      ".tegami/2026-10-30-demo.md": "### ✨ Demo \u2014 `renga nosuchverb`\n",
      "AGENTS.md": "Releases \u2013 notes.\n",
    });

    expect(check(root, registry).toSorted()).toEqual([
      ".tegami/2026-10-30-demo.md:1: em dash",
      ".tegami/2026-10-30-demo.md:1: unknown verb renga nosuchverb",
      "AGENTS.md:1: en dash",
    ]);
  });

  test("a release that consumes every note keeps the docs passing", () => {
    const root = fixture();
    for (const name of readdirSync(join(root, ".tegami")))
      if (name.endsWith(".md")) rmSync(join(root, ".tegami", name));

    writeFileSync(join(root, ".tegami/publish-lock.yaml"), "");
    expect(check(root, registry)).toEqual([]);
  });

  function checkWithStubCodex(help: string[], readme: string) {
    const root = bareRoot({ "README.md": readme });
    const bin = join(root, "codex-bin");

    mkdirSync(bin);
    writeFileSync(
      join(bin, "codex"),
      `#!/bin/sh\nprintf "%s\\n" ${help.map((line) => `" ${line}"`).join(" ")} >&2\n`,
    );

    chmodSync(join(bin, "codex"), 0o755);

    const result = Bun.spawnSync([join(checkout, "skills/playbook/bin/renga"), "check", root], {
      cwd: checkout,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });

    expect(result.stderr.toString()).toBe("");
    return { code: result.exitCode, lines: splitlines(result.stdout.toString()) };
  }

  test("codex help flags printed only on stderr are known", () => {
    expect(
      checkWithStubCodex(
        ["-s <sandbox>", "-c <config>", "--stderr-only <value>"],
        "AGENT_HOOKS=0 codex exec -s read-only -c model_reasoning_effort=low --stderr-only value\n",
      ),
    ).toEqual({ code: 0, lines: ["ok"] });
  });

  test("codex review flags are checked past option values that hold spaces", () => {
    expect(
      checkWithStubCodex(
        ["-C <dir>", "-c <config>"],
        'codex -C <abs working directory> -c sandbox_mode=\'"read-only"\' review -c model_reasoning_effort="low" --uncommitted\n',
      ),
    ).toEqual({
      code: 1,
      lines: ["README.md:1: codex review does not accept --uncommitted", "1 error(s)"],
    });
  });

  test("codex review sandbox must be pinned read only by its last override", () => {
    const readme = [
      'codex -c sandbox_mode=\'"read-only"\' review -c model_reasoning_effort="low"',
      'codex review -c model_reasoning_effort="low"',
      'codex -c sandbox_mode=\'"workspace-write"\' review -c model_reasoning_effort="low"',
      'codex -c sandbox_mode=\'"read-only"\' review -c sandbox_mode=danger-full-access -c model_reasoning_effort="low"',
    ];

    expect(checkWithStubCodex(["-c <config>"], `${readme.join("\n")}\n`)).toEqual({
      code: 1,
      lines: [
        "README.md:2: codex review invocation does not pin its sandbox with -c sandbox_mode",
        "README.md:3: codex review invocation pins sandbox_mode workspace-write, a review arm runs read-only",
        "README.md:4: codex review invocation pins sandbox_mode danger-full-access, a review arm runs read-only",
        "3 error(s)",
      ],
    });
  });

  test("config overrides alone pin a codex invocation, the last one winning", () => {
    const readme = [
      "AGENT_HOOKS=0 codex exec -m model -s read-only -- model_reasoning_effort=low",
      "AGENT_HOOKS=0 codex exec -m model model_reasoning_effort=low -s read-only",
      "AGENT_HOOKS=0 codex exec -m model -s read-only -c model_reasoning_effort=low -c model_reasoning_effort=high",
      "AGENT_HOOKS=0 codex exec -m model -s read-only --config model_reasoning_effort=low",
      "AGENT_HOOKS=0 codex exec -s read-only -c model=model -c model_reasoning_effort=high -- -m other",
      "AGENT_HOOKS=0 codex exec -m model -c model_reasoning_effort=low -- -s read-only",
      "codex review -c -- -c sandbox_mode=read-only -c model_reasoning_effort=low",
    ];

    expect(
      checkWithStubCodex(
        ["-m <model>", "-s <sandbox>", "-c, --config <key=value>"],
        `${readme.join("\n")}\n`,
      ),
    ).toEqual({
      code: 1,
      lines: [
        "README.md:6: codex exec invocation does not pin its sandbox with -s",
        "README.md:7: codex review invocation does not pin its sandbox with -c sandbox_mode",
        "README.md:1: codex exec invocation does not pin model_reasoning_effort",
        "README.md:2: codex exec invocation does not pin model_reasoning_effort",
        "README.md:3: codex exec invocation pins high, but model requires low",
        "README.md:5: codex exec invocation pins high, but model requires low",
        "README.md:7: codex review invocation does not pin model_reasoning_effort",
        "7 error(s)",
      ],
    });
  });

  test.each([
    ["", "no frontmatter"],
    ["---\nname: demo\n", "frontmatter never closes"],
    ["---\n- name\n---\n", "frontmatter is not a mapping"],
    ["---\nnull\n---\n", "frontmatter is not a mapping"],
    ["---\nplain\n---\n", "frontmatter is not a mapping"],
  ])("frontmatter %j", (text, message) => {
    const root = bareRoot({ "skills/demo/SKILL.md": text });
    expect(check(root, registry)).toEqual([`skills/demo/SKILL.md:1: ${message}`]);
  });

  test("YAML 1.2 keeps yes as a name and renders mismatches as JSON", () => {
    const root = bareRoot({ "skills/yes/SKILL.md": "---\nname: yes\ndescription: demo\n---\n" });
    expect(check(root, registry)).toEqual([]);

    writeFileSync(join(root, "skills/yes/SKILL.md"), "---\nname: true\ndescription: demo\n---\n");
    expect(check(root, registry)).toEqual([
      "skills/yes/SKILL.md:1: frontmatter missing name",
      'skills/yes/SKILL.md:1: name is true, directory says "yes"',
    ]);
  });

  test.each([
    [undefined, "reference file is missing"],
    ["# reference\n", "tier effort table is missing"],
    [
      "| tier | -m | effort | use |\n| --- | --- | --- | --- |\n| small | model | low | small |\n",
      "review effort is missing",
    ],
  ])("effort reference %s", (text, message) => {
    const root = bareRoot();
    const path = join(root, "skills/playbook/references/codex-arms.md");
    if (text === undefined) rmSync(path);
    else writeFileSync(path, text);

    expect(check(root, registry)).toContain(`skills/playbook/references/codex-arms.md: ${message}`);
  });

  test("the tier table agrees with resolver models and efforts", () => {
    const root = bareRoot();
    const file = "skills/playbook/references/codex-arms.md";
    const reference = readFileSync(join(checkout, file), "utf8");
    writeFileSync(
      join(root, file),
      reference.replace("gpt-6.2-sol", "other-model").replace("`medium`", "`low`"),
    );

    const output = check(root, registry).join("\n");
    expect(output).toContain("expected one sol row");
    expect(output).toContain("expected one terra row");

    writeFileSync(join(root, "skills/playbook/references/roles.md"), "# Roles\n");
    writeFileSync(join(root, file), reference.replace(/^\| (luna|terra|sol|astra) .*$/gm, ""));
    expect(check(root, registry)).toContain(`${file}: missing sol profile`);
  });

  test.each(["| short |", "| short | model | low |"])(
    "short tier effort row %s reports its line and continues checking",
    (row) => {
      const root = bareRoot({
        "skills/playbook/references/codex-arms.md": `# Codex arms\n\n| tier | -m | effort | use |\n| --- | --- | --- | --- |\n${row}\n| small | model | low | small |\n\ncodex -c sandbox_mode='"read-only"' review -c model_reasoning_effort="low"\n`,
        "README.md":
          '`renga nosuch`\nAGENT_HOOKS=0 codex exec -s read-only -m model -c model_reasoning_effort="high"\n',
      });

      expect(check(root, registry)).toEqual([
        "skills/playbook/references/codex-arms.md:5: tier effort row needs four cells",
        "README.md:2: codex exec invocation pins high, but model requires low",
        "README.md:1: unknown verb renga nosuch",
      ]);
    },
  );

  test("script placeholders resolve against the tree and report retired ports", () => {
    const root = fixture();
    const path = join(root, "skills/playbook/playbooks/prototype.md");
    const text = readFileSync(path, "utf8");
    const line = splitlines(text).length + 1;

    const plansPath = join(root, "skills/plans/SKILL.md");
    const plansText = readFileSync(plansPath, "utf8");
    const plansLine = splitlines(plansText).length + 1;

    for (const script of [
      "scripts/validate.py",
      "skills/plans/scripts/frontier.sh",
      "skills/playbook/scripts/frontier.sh",
      "skills/playbook/scripts/delivery-mode.sh",
      "skills/playbook/scripts/lease-rebase.sh",
    ]) {
      rmSync(join(root, script), { force: true });
      expect(existsSync(join(root, script))).toBe(false);
    }

    writeFileSync(plansPath, `${plansText}<skill>/scripts/frontier.sh\n`);
    writeFileSync(
      path,
      `${text}<skill>/scripts/frontier.sh <repo>/scripts/validate.py <playbook>/scripts/delivery-mode.sh <playbook>/scripts/lease-rebase.sh <unknown>/no.sh ~/.claude/hooks/old.py <playbook>/no.py ~/.agents/skills/playbook/no.sh\n`,
    );

    expect(check(root, registry).toSorted()).toEqual(
      [
        `skills/plans/SKILL.md:${plansLine}: script <skill>/scripts/frontier.sh does not exist, ported to renga plans frontier`,
        `skills/playbook/playbooks/prototype.md:${line}: script <skill>/scripts/frontier.sh does not exist`,
        `skills/playbook/playbooks/prototype.md:${line}: script <repo>/scripts/validate.py does not exist, ported to renga check`,
        `skills/playbook/playbooks/prototype.md:${line}: script <playbook>/scripts/delivery-mode.sh does not exist, ported to renga delivery`,
        `skills/playbook/playbooks/prototype.md:${line}: script <playbook>/scripts/lease-rebase.sh does not exist, ported to renga lease-rebase`,
        `skills/playbook/playbooks/prototype.md:${line}: script <playbook>/no.py does not exist`,
        `skills/playbook/playbooks/prototype.md:${line}: script ~/.agents/skills/playbook/no.sh does not exist`,
      ].toSorted(),
    );
  });

  test("eval markdown checks commands only", () => {
    const root = fixture();
    writeFileSync(
      join(root, "evals/prose.md"),
      "`renga nosuchverb` \u2014 Never commit it. `codex-missing` `<repo>/no.sh`\n",
    );

    expect(check(root, registry)).toEqual(["evals/prose.md:1: unknown verb renga nosuchverb"]);
  });

  test("CLI defaults to its checkout and accepts an explicit root", () => {
    const bin = join(checkout, "skills/playbook/bin/renga");
    const result = Bun.spawnSync([bin, "check"], { cwd: temporary });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("ok\n");
    expect(result.stderr.toString()).toBe("");

    expect(runCheck(fixture())).toEqual({ code: 0, lines: ["ok"] });
  });
});
