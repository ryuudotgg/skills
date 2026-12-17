import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const docs = join(import.meta.dir, "..");
const github = "https://github.com/ryuudotgg/skills.git";
const bunTargets = [
  "darwin-aarch64",
  "darwin-x64",
  "darwin-x64-baseline",
  "linux-aarch64",
  "linux-aarch64-musl",
  "linux-x64",
  "linux-x64-baseline",
  "linux-x64-musl",
  "linux-x64-musl-baseline",
];

let scratch: string;
let origin: string;
let stubs: string;
let fakeBunZip: string;

let endpoint: Endpoint;
let releaseCommit: string;
let mainTip: string;

type Endpoint = { contentType: string; body: string; proxiedForMarkdown: boolean };

type Sandbox = {
  home: string;
  state: string;
  repo: string;
  share: string;
  record: string;
  env: NodeJS.ProcessEnv;
};

type Run = { code: number; stderr: string };

function write(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

function sh(argv: string[], cwd: string, env?: Record<string, string>) {
  const result = Bun.spawnSync(argv, { cwd, env: env ?? process.env, stderr: "pipe" });
  if (result.exitCode !== 0)
    throw new Error(`${argv.join(" ")} failed: ${result.stderr.toString()}`);

  return result.stdout.toString().trim();
}

function git(repo: string, ...args: string[]) {
  return sh(
    ["git", "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", ...args],
    repo,
    { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  );
}

async function readEndpoint(): Promise<Endpoint> {
  const probe = `
    const { AsyncLocalStorage } = await import("node:async_hooks");
    // next/experimental/testing/server reads AsyncLocalStorage from globalThis, which only the Next runtime sets.
    globalThis.AsyncLocalStorage = AsyncLocalStorage;
    const { unstable_doesMiddlewareMatch } = await import("next/experimental/testing/server");
    const { config } = await import("./proxy.ts");
    const { GET } = await import("./app/install/route.ts");
    const response = await GET();
    console.log(JSON.stringify({
      contentType: response.headers.get("content-type"),
      body: await response.text(),
      proxiedForMarkdown: unstable_doesMiddlewareMatch({ config, url: "/install", headers: { accept: "text/markdown" } }),
    }));
  `;

  return JSON.parse(sh([process.execPath, "-e", probe], docs));
}

function commitRelease(version: string, source: string, bun = ">=1.4.0") {
  const pkg = { name: "renga", version, engines: { bun } };
  write(join(origin, "package.json"), JSON.stringify(pkg, null, 2));
  write(join(origin, "packages/cli/src/areas/install.ts"), source);

  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", `release ${version}`);
  return git(origin, "rev-parse", "HEAD");
}

function buildOrigin() {
  origin = join(scratch, "origin");
  mkdirSync(origin);
  git(origin, "init", "--quiet", "-b", "main");
  write(
    join(origin, "install.sh"),
    [
      "#!/bin/sh",
      "{",
      "  printf 'args%s\\n' \"${*:+ $*}\"",
      "  printf 'bun %s\\n' \"$(command -v bun)\"",
      "  if [ -t 0 ]; then echo 'stdin tty'; else printf 'stdin %s\\n' \"$(wc -c | tr -d ' ')\"; fi",
      '} >>"$RECORD"',
      "",
    ].join("\n"),
    0o755,
  );

  write(join(origin, "skills/playbook/bin/renga"), "#!/bin/sh\n", 0o755);

  commitRelease("2.4.0", "[--with <name>]...");
  git(origin, "tag", "v2.4.0");

  const source = readFileSync(join(docs, "../../packages/cli/src/areas/install.ts"), "utf8");
  releaseCommit = commitRelease("2.5.0", source);
  git(origin, "tag", "-a", "-m", "v2.5.0", "v2.5.0");
  mainTip = commitRelease("2.6.0", source, ">=99.0.0");
  git(origin, "tag", "v2.6.0");
}

function buildStubs() {
  stubs = join(scratch, "stubs");
  write(
    join(stubs, "curl"),
    [
      "#!/bin/sh",
      "out=",
      "url=",
      'while [ "$#" -gt 0 ]; do',
      "  case $1 in",
      "    -o) out=$2; shift 2 ;;",
      "    https://*) url=$1; shift ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      'printf \'%s\\n\' "$url" >>"$STATE/curl.log"',
      "case $url in",
      '  https://github.com/ryuudotgg/skills/releases/latest) [ -f "$STATE/tag" ] || exit 22; echo "https://github.com/ryuudotgg/skills/releases/tag/$(cat "$STATE/tag")" ;;',
      '  https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/*) cp "$STATE/bun.zip" "$out" ;;',
      "  *) exit 6 ;;",
      "esac",
      "",
    ].join("\n"),
    0o755,
  );

  const unpacked = join(scratch, "fake-bun");
  for (const target of bunTargets)
    write(join(unpacked, `bun-${target}/bun`), "#!/bin/sh\necho 1.4.4\n", 0o755);

  fakeBunZip = join(scratch, "bun.zip");
  sh(["zip", "-qr", fakeBunZip, "."], unpacked);
}

function sandbox(release = "v2.5.0"): Sandbox {
  const root = mkdtempSync(join(scratch, "run-"));
  const home = join(root, "home");
  const state = join(root, "state");
  const share = join(home, ".local/share/renga");

  mkdirSync(home);
  mkdirSync(join(state, "path"), { recursive: true });
  writeFileSync(join(state, "tag"), release);
  writeFileSync(join(state, "bun.zip"), readFileSync(fakeBunZip));

  return {
    home,
    state,
    share,
    repo: join(share, "repo"),
    record: join(state, "record"),
    env: {
      HOME: home,
      PATH: `${join(state, "path")}:${stubs}:/usr/bin:/bin:/usr/sbin:/sbin`,
      STATE: state,
      RECORD: join(state, "record"),
      NODE_ENV: "test",
      TMPDIR: scratch,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
      GIT_CONFIG_VALUE_0: github,
    },
  };
}

function useSystemBun(box: Sandbox) {
  symlinkSync(process.execPath, join(box.state, "path/bun"));
}

function pipedInstall(box: Sandbox, args: string[], script = endpoint.body): Promise<Run> {
  const child = spawn("sh", ["-s", "--", ...args], {
    env: box.env,
    detached: true,
    stdio: ["pipe", "ignore", "pipe"],
  });

  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(script);

  return new Promise((resolve) =>
    child.on("close", (code) => resolve({ code: code ?? -1, stderr })),
  );
}

function pipedInstallInTerminal(box: Sandbox, output = "", env: Record<string, string> = {}): Run {
  const script = join(box.state, "endpoint.sh");
  const stderr = join(box.state, "stderr");
  writeFileSync(script, endpoint.body);

  const command = `cat '${script}' | sh -s ${output} 2>'${stderr}'`;
  const argv =
    process.platform === "darwin"
      ? ["script", "-q", "/dev/null", "sh", "-c", command]
      : ["script", "-q", "-e", "-c", command, "/dev/null"];

  const { exitCode } = Bun.spawnSync(argv, {
    env: { ...box.env, ...env },
    stdin: "ignore",
    stdout: "ignore",
  });

  return { code: exitCode, stderr: readFileSync(stderr, "utf8") };
}

function record(box: Sandbox) {
  return existsSync(box.record) ? readFileSync(box.record, "utf8").trim().split("\n") : [];
}

function leftovers(box: Sandbox) {
  return existsSync(box.share) ? readdirSync(box.share).filter((name) => name.startsWith(".")) : [];
}

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "renga-bootstrap-")));
  buildOrigin();
  buildStubs();
  endpoint = await readEndpoint();
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("renga.ryuu.gg/install", () => {
  test("serves the script as plain text, even to clients that prefer markdown", () => {
    expect(endpoint.contentType).toBe("text/plain; charset=utf-8");
    expect(endpoint.body.startsWith("#!/bin/sh\n")).toBe(true);
    expect(endpoint.proxiedForMarkdown).toBe(false);
  });

  test("the pinned download supports the Bun version required by Renga", async () => {
    const { engines } = await Bun.file(join(docs, "../../package.json")).json();
    const pin = /^bun_version=(\S+)$/m.exec(endpoint.body)?.[1];
    expect(Bun.semver.satisfies(pin ?? "", engines.bun)).toBe(true);
  });

  test("checks out the latest release on main and forwards --agents without the piped script", async () => {
    const box = sandbox();
    useSystemBun(box);

    const run = await pipedInstall(box, ["--agents", "codex,claude"]);

    expect(run).toMatchObject({ code: 0 });

    expect(git(box.repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git(box.repo, "rev-parse", "HEAD")).toBe(releaseCommit);
    expect(git(box.repo, "rev-parse", "HEAD")).not.toBe(mainTip);
    expect(git(box.repo, "config", "--get-all", "remote.origin.url")).toBe(github);
    expect(git(box.repo, "status", "--porcelain", "--untracked-files=all")).toBe("");

    expect(record(box)).toEqual([
      "args --agents codex,claude",
      `bun ${join(box.share, "bin/bun")}`,
      "stdin 0",
    ]);

    expect(leftovers(box)).toEqual([]);
    expect(realpathSync(join(box.share, "bin/bun"))).toBe(realpathSync(process.execPath));
  });

  test("a rerun reuses the checkout, keeps local edits and does not upgrade", async () => {
    const box = sandbox();
    useSystemBun(box);
    expect(await pipedInstall(box, ["--agents", "codex"])).toMatchObject({ code: 0 });

    write(join(box.repo, "skills/playbook/bin/renga"), "#!/bin/sh\necho edited\n", 0o755);
    writeFileSync(join(box.state, "tag"), "v2.6.0");
    rmSync(join(box.state, "curl.log"));

    const run = await pipedInstall(box, ["--agents", "opencode"]);

    expect(run).toMatchObject({ code: 0 });
    expect(git(box.repo, "rev-parse", "HEAD")).toBe(releaseCommit);
    expect(readFileSync(join(box.repo, "skills/playbook/bin/renga"), "utf8")).toContain("edited");
    expect(existsSync(join(box.state, "curl.log"))).toBe(false);
    expect(record(box)).toContain("args --agents opencode");
  });

  test("refuses a release without --agents, leaves nothing behind, and succeeds on retry", async () => {
    const box = sandbox("v2.4.0");
    useSystemBun(box);

    const refused = await pipedInstall(box, ["--agents", "codex"]);

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("v2.4.0, predates this setup command");
    expect(existsSync(box.repo)).toBe(false);
    expect(leftovers(box)).toEqual([]);
    expect(record(box)).toEqual([]);

    writeFileSync(join(box.state, "tag"), "v2.5.0");
    const retried = await pipedInstall(box, ["--agents", "codex"]);

    expect(retried).toMatchObject({ code: 0 });
    expect(git(box.repo, "rev-parse", "HEAD")).toBe(releaseCommit);
  });

  test("refuses a foreign directory at the checkout path and leaves it untouched", async () => {
    const box = sandbox();
    useSystemBun(box);
    write(join(box.repo, "mine.txt"), "keep\n");

    const run = await pipedInstall(box, ["--agents", "codex"]);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain(`${box.repo} exists and is not a Renga checkout`);
    expect(readdirSync(box.repo)).toEqual(["mine.txt"]);
    expect(existsSync(join(box.state, "curl.log"))).toBe(false);
    expect(record(box)).toEqual([]);
  });

  test("leaves another installation's links alone and says where to rerun", async () => {
    const box = sandbox();
    useSystemBun(box);
    const other = join(box.home, "code/renga");

    write(join(other, "install.sh"), "#!/bin/sh\n", 0o755);
    write(join(other, "skills/playbook/bin/renga"), "#!/bin/sh\n", 0o755);

    const playbook = join(box.home, ".agents/skills/playbook");
    mkdirSync(dirname(playbook), { recursive: true });
    symlinkSync(join(other, "skills/playbook"), playbook);

    const run = await pipedInstall(box, ["--agents", "codex"]);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain(`Renga is already installed from ${other}`);
    expect(run.stderr).toContain(`Run ${other}/install.sh`);
    expect(existsSync(box.share)).toBe(false);
    expect(record(box)).toEqual([]);
  });

  test.each(["claude,claude", "codex,", "unknown"])(
    "rejects %s before a download",
    async (invalid) => {
      const box = sandbox();
      expect((await pipedInstall(box, ["--agents", invalid])).code).toBe(2);
      expect(existsSync(box.share)).toBe(false);
      expect(existsSync(join(box.state, "curl.log"))).toBe(false);
    },
  );

  test("a bare or --advanced piped install without a terminal refuses before any download", async () => {
    const box = sandbox();
    useSystemBun(box);

    const bare = await pipedInstall(box, []);
    const advanced = await pipedInstall(box, ["--advanced"]);

    expect(bare.code).toBe(1);
    expect(bare.stderr).toContain("sh -s -- --agents codex,claude,opencode");
    expect(advanced.code).toBe(1);
    expect(advanced.stderr).toContain("--advanced asks questions, but there is no terminal");
    expect(existsSync(box.share)).toBe(false);
  });

  test("a bare piped install hands the terminal to setup", () => {
    const box = sandbox();
    useSystemBun(box);

    expect(pipedInstallInTerminal(box)).toMatchObject({ code: 0 });
    expect(record(box)).toEqual(["args", `bun ${join(box.share, "bin/bun")}`, "stdin tty"]);
  });

  test("a bare piped install refuses when CI is set or its output is redirected", () => {
    const box = sandbox();
    useSystemBun(box);

    const ci = pipedInstallInTerminal(box, "", { CI: "" });
    const redirected = pipedInstallInTerminal(box, `>'${join(box.state, "stdout")}'`);

    expect(ci.code).toBe(1);
    expect(ci.stderr).toContain("but CI is set");
    expect(redirected.code).toBe(1);
    expect(redirected.stderr).toContain("but its output is not a terminal");

    expect(existsSync(box.share)).toBe(false);
    expect(record(box)).toEqual([]);
  });

  test("keeps an unrelated file at the private runtime path", async () => {
    const box = sandbox();
    const file = join(box.share, "bin/bun");
    write(file, "keep me");
    useSystemBun(box);

    const run = await pipedInstall(box, ["--agents", "claude"]);
    expect(run.code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("keep me");
    expect(record(box)).toEqual([]);
    expect(leftovers(box)).toEqual([]);
  });

  test("the release can require a newer Bun than the one running these tests", async () => {
    const box = sandbox("v2.6.0");
    useSystemBun(box);

    const run = await pipedInstall(box, ["--agents", "codex"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("downloading Bun");
    expect(record(box)).toEqual([]);
  });

  test("repairs a private link to a non-executable runtime without changing its target", async () => {
    const box = sandbox();
    useSystemBun(box);
    const target = join(box.state, "old-bun");
    const link = join(box.share, "bin/bun");

    write(target, "leave alone");
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link);

    const run = await pipedInstall(box, ["--agents", "codex"]);
    expect(run.code).toBe(0);
    expect(realpathSync(link)).toBe(realpathSync(process.execPath));
    expect(readFileSync(target, "utf8")).toBe("leave alone");
  });

  test("an incompatible private file blocks setup even with a working terminal Bun", async () => {
    const box = sandbox();
    useSystemBun(box);
    const file = join(box.share, "bin/bun");
    write(file, "#!/bin/sh\nexit 1\n", 0o755);

    const run = await pipedInstall(box, ["--agents", "claude"]);
    expect(run.code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("#!/bin/sh\nexit 1\n");
    expect(record(box)).toEqual([]);
  });

  test("discards a Bun download that misses its pinned checksum", async () => {
    const box = sandbox();

    const run = await pipedInstall(box, ["--agents", "codex"]);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain("does not match its pinned checksum");

    expect(existsSync(join(box.share, "bin/bun"))).toBe(false);
    expect(existsSync(box.repo)).toBe(false);
    expect(leftovers(box)).toEqual([]);
    expect(record(box)).toEqual([]);
  });

  test("places a verified private Bun when the one on PATH is too old", async () => {
    const box = sandbox();
    write(join(box.state, "path/bun"), "#!/bin/sh\nexit 1\n", 0o755);
    const digest = new Bun.CryptoHasher("sha256").update(readFileSync(fakeBunZip)).digest("hex");
    const pinned = endpoint.body.match(/\b[0-9a-f]{64}\b/g) ?? [];
    expect(pinned).toHaveLength(bunTargets.length);

    const script = endpoint.body.replaceAll(/\b[0-9a-f]{64}\b/g, digest);
    const run = await pipedInstall(box, ["--agents", "codex"], script);

    expect(run).toMatchObject({ code: 0 });
    expect(sh([join(box.share, "bin/bun"), "--version"], box.home)).toBe("1.4.4");
    expect(record(box)).toContain(`bun ${join(box.share, "bin/bun")}`);
    expect(leftovers(box)).toEqual([]);

    const runtime = join(box.share, "bin/bun");
    const binary = realpathSync(runtime);
    expect(binary).not.toBe(runtime);

    rmSync(runtime);
    expect((await pipedInstall(box, ["--agents", "codex"], script)).code).toBe(0);
    expect(realpathSync(runtime)).toBe(binary);

    write(binary, "#!/bin/sh\nexit 1\n", 0o755);
    const refused = await pipedInstall(box, ["--agents", "codex"], script);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("cannot replace");
    expect(readFileSync(binary, "utf8")).toBe("#!/bin/sh\nexit 1\n");

    rmSync(join(box.state, "path/bun"));
    useSystemBun(box);

    const retry = await pipedInstall(box, ["--agents", "codex"]);
    expect(retry.code).toBe(0);
    expect(realpathSync(runtime)).toBe(realpathSync(process.execPath));
    expect(sh([runtime, "--version"], box.home)).toBe(Bun.version);
  });
});
