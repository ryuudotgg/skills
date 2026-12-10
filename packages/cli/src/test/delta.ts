type Count = { added: number; removed: number };

export type Delta = { cases: Count; testLines: Count; sourceLines: Count };

const scripts = "(?:[cm]?[jt]s|[jt]sx)";
const source = new RegExp(`\\.(?:${scripts}|sh)$`);
const testScript = new RegExp(`\\.test\\.${scripts}$`);
const testFile = /\.test\.[^/]+$/;
const testFolder = /(?:^|\/)(?:tests?|fixtures?|stubs)\//;

const testCase = /^\s*(?:test|it)(?:\.\w+)*\s*[(<]/;

function git(cwd: string, args: readonly string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  if (result.exitCode !== 0)
    throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);

  return result.stdout.toString();
}

// Git ends a header path that holds a space with a tab, and quotes one that holds a control character.
function headerPath(header: string): string {
  const path = header
    .slice(4)
    .replace(/\t$/, "")
    .replace(/^"(.*)"$/, "$1");

  return path === "/dev/null" ? "" : path.slice(2);
}

function tally(delta: Delta, path: string, sign: keyof Count, text: string): void {
  if (testFile.test(path) || testFolder.test(path)) delta.testLines[sign] += 1;
  else if (source.test(path)) delta.sourceLines[sign] += 1;

  if (testScript.test(path) && testCase.test(text)) delta.cases[sign] += 1;
}

function countPatch(patch: string): Delta {
  const delta = {
    cases: { added: 0, removed: 0 },
    testLines: { added: 0, removed: 0 },
    sourceLines: { added: 0, removed: 0 },
  };

  let before = "";
  let after = "";
  let hunk = false;
  for (const text of patch.split("\n"))
    if (text.startsWith("diff --git ")) hunk = false;
    else if (text.startsWith("@@")) hunk = true;
    else if (!hunk && text.startsWith("--- ")) before = headerPath(text);
    else if (!hunk && text.startsWith("+++ ")) after = headerPath(text);
    else if (hunk && text.startsWith("+")) tally(delta, after, "added", text.slice(1));
    else if (hunk && text.startsWith("-")) tally(delta, before, "removed", text.slice(1));

  return delta;
}

export function measure(cwd: string, base: string, head: string): Delta {
  return countPatch(
    git(cwd, [
      "-c",
      "core.quotePath=false",
      "diff",
      "-U0",
      "-M",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=all",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      base,
      head,
      "--",
    ]),
  );
}

function signed({ added, removed }: Count): string {
  return `+${added} -${removed}`;
}

export function deltaLine({ cases, testLines, sourceLines }: Delta): string {
  return `${signed(cases)} test cases, ${signed(testLines)} test lines, ${signed(sourceLines)} source lines`;
}

if (import.meta.main) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error("usage: delta.ts <base> <head>");
    process.exit(2);
  }

  console.log(deltaLine(measure(process.cwd(), base, head)));
}
