import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import type { Suite } from "../registry.ts";
import { parseTestOptions } from "./command.ts";
import { createRepo, writeFixture } from "./fixtures.ts";
import { removeTemporary } from "./process.ts";
import { parseTimes } from "./report.ts";
import { runSuites } from "./runner.ts";

const junit = `<testsuites>
  <testsuite name="quick.test.ts" file="quick.test.ts" time="0.2">
    <testcase name="passes" file="quick.test.ts" line="1" />
  </testsuite>
  <testsuite name="nested/slow.test.ts" file="nested/slow.test.ts" time="12.5">
    <testsuite name="group" file="nested/slow.test.ts" line="1" time="12.4">
      <testcase name="passes" file="nested/slow.test.ts" line="2" />
    </testsuite>
  </testsuite>
</testsuites>`;

const failedOnce = junit.replace('line="1" />', 'line="1"><failure /></testcase>');

const fakeBun = `#!/bin/sh
for arg; do
  case "$arg" in
    --reporter-outfile=*) report=\${arg#--reporter-outfile=} ;;
  esac
done

if [ -e ran ]; then
  touch reran
  exec cp later.xml "$report"
fi

touch ran
cp first.xml "$report"
grep -q '<failure' first.xml || exit 0
printf ' 1 fail\\n' >&2
exit 1
`;

const repositories: string[] = [];
afterEach(async () => {
  await Promise.all(repositories.splice(0).map(removeTemporary));
});

async function timedRun(
  first: string,
  budget: number,
  clock?: (repo: string) => number,
): Promise<{ code: number; stdout: string }> {
  const repo = await createRepo();
  repositories.push(repo);

  await writeFixture(repo, "first.xml", first);
  await writeFixture(repo, "later.xml", junit);
  await writeFixture(repo, "bin/bun", fakeBun);
  await chmod(join(repo, "bin/bun"), 0o755);

  const suite: Suite = {
    name: "timed",
    argv: [join(repo, "bin/bun"), "test", "--isolate"],
    files: [],
    watch: [],
    seconds: 0,
  };

  let stdout = "";
  const code = await runSuites(repo, [suite], {
    budget,
    now: clock && (() => clock(repo)),
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
  });

  return { code, stdout };
}

test("a run past its budget fails and names its slowest files first", async () => {
  const { code, stdout } = await timedRun(junit, 5, (repo) =>
    existsSync(join(repo, "ran")) ? 10_000 : 0,
  );

  expect(code).toBe(1);
  expect(stdout).toMatch(
    /^ok timed \d+\.\ds\nok 1 suites\nFAIL budget 10\.0s, limit 5s\nslow 12\.5s nested\/slow\.test\.ts\nslow 0\.2s quick\.test\.ts\n$/,
  );
});

test("a run within its budget passes and prints no budget line", async () => {
  const { code, stdout } = await timedRun(junit, 3600);
  expect(code).toBe(0);
  expect(stdout).toMatch(/^ok timed \d+\.\ds\nok 1 suites\n$/);
});

test("the rerun of a flaky file stays outside the budget", async () => {
  const { code, stdout } = await timedRun(failedOnce, 5, (repo) =>
    existsSync(join(repo, "reran")) ? 60_000 : 0,
  );

  expect(code).toBe(0);
  expect(stdout).toMatch(
    /^ok timed \d+\.\ds\nflaky quick\.test\.ts: passes\nok 1 suites, 1 flaky\n$/,
  );
});

test("file times come from each top level testsuite, by absolute path", () => {
  expect([...parseTimes(junit, "/repo/packages/cli")]).toEqual([
    ["/repo/packages/cli/quick.test.ts", 0.2],
    ["/repo/packages/cli/nested/slow.test.ts", 12.5],
  ]);

  expect(parseTimes("<testsuites><testsuite>", "/repo").size).toBe(0);
});

test("--budget takes whole seconds and belongs to a run", () => {
  expect(parseTestOptions(["--all", "--budget", "330"]).budget).toBe(330);
  expect(parseTestOptions(["--all"]).budget).toBeUndefined();

  for (const args of [["--budget"], ["--budget", "0"], ["--budget", "1.5"]])
    expect(() => parseTestOptions(args)).toThrow("--budget needs");

  expect(() => parseTestOptions(["--list", "--budget", "5"])).toThrow(
    "--budget cannot be combined with --list",
  );
});
