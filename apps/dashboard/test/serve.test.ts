import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { chromium, type Browser, type Request } from "playwright";
import { parseFeed } from "@renga/core";
import { buildDashboard } from "../build.ts";
import { startDash, stopDash, type Dash } from "./dash.ts";

const repo = resolve(import.meta.dir, "../../..");
const skills = join(repo, "skills/playbook/bin/renga");
const header = "id\tslug\tstatus\tpri\teffort\tblocked_by\tctx\tbranch\tupdated\tnote\n";

type Env = Record<string, string>;

let temporary: string;
let env: Env;

let browser: Browser;
let dist: string;
let dash: Dash;

function plansIn(root: string, projects: readonly string[]): Env {
  const plans = join(root, "plans");
  mkdirSync(join(root, "home"));

  for (const project of projects) {
    mkdirSync(join(plans, project), { recursive: true });
    writeFileSync(join(plans, project, "index.tsv"), header);
  }

  return {
    PATH: process.env.PATH ?? "",
    HOME: join(root, "home"),
    PLANS_DIR: plans,
    RENGA_CONF: join(root, "renga.conf"),
    TMPDIR: root,
  };
}

async function output(environment: Env, args: readonly string[]): Promise<string> {
  const child = Bun.spawn([skills, ...args], {
    cwd: repo,
    env: environment,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [code, text, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  if (code !== 0) throw new Error(`skills ${args.join(" ")}: ${error}`);
  return text;
}

async function run(...args: string[]): Promise<void> {
  await output(env, args);
}

function serve(environment: Env): Promise<Dash> {
  return startDash({ dist, cwd: repo, env: environment });
}

beforeAll(async () => {
  temporary = mkdtempSync(join(tmpdir(), "dash-serve-"));
  env = plansIn(temporary, ["Alpha"]);

  await run("plans", "add", "Alpha", "shell", "P1", "S", "-", "-");
  await run("plans", "log", "Alpha", "001", "start", "check");

  dist = await buildDashboard(join(temporary, "dist"));
  dash = await serve(env);
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  if (dash) await stopDash(dash);
  rmSync(temporary, { recursive: true, force: true });
});

test("renga dash prints one URL on 127.0.0.1 with a token of 32 or more URL safe characters", () => {
  expect(dash.url).toMatch(/^http:\/\/127\.0\.0\.1:[0-9]+\/#token=[A-Za-z0-9_-]{32,}$/);
});

test("the page polls the feed with a growing cursor and sees a new event without a reload", async () => {
  const page = await browser.newPage();
  const isFeed = (request: Request) => new URL(request.url()).pathname === "/feed";
  const cursorOf = (request: Request) => new URL(request.url()).searchParams.get("after");
  const lastId = (body: string) => {
    const id = parseFeed(body).at(-1)?.id;
    if (id === undefined) throw new Error("the feed answered no line");
    return id;
  };

  const first = page.waitForResponse((response) => isFeed(response.request()));
  await page.goto(dash.url);
  const opened = await first;
  expect(cursorOf(opened.request())).toBeNull();
  const held = lastId(await opened.text());

  await page.waitForRequest((request) => isFeed(request) && cursorOf(request) === held);
  const handback = page.waitForResponse(
    async (response) =>
      isFeed(response.request()) && (await response.text()).includes('"handback"'),
    { timeout: 10_000 },
  );

  await run("plans", "log", "Alpha", "001", "handback", "check");
  const arrived = await handback;
  expect(cursorOf(arrived.request())).toBe(held);
  expect((await arrived.text()).trim().split("\n")).toHaveLength(1);

  const next = lastId(await arrived.text());
  await page.waitForRequest((request) => isFeed(request) && cursorOf(request) === next, {
    timeout: 10_000,
  });

  await page.getByRole("status").filter({ hasText: "3 events" }).waitFor();
  await page.close();
}, 30_000);

test("setting the time travel control rewrites the URL to carry the cut", async () => {
  const page = await browser.newPage();
  await page.goto(dash.url);

  await page.getByLabel("Time travel").fill("2026-11-03T12:00:00Z");
  await page.getByLabel("Time travel").press("Enter");

  await page.waitForURL((current) => current.search === "?at=2026-11-03T12:00:00Z");
  expect(page.url()).toContain("#token=");
  await page.getByText("Showing the store as of 2026-11-03T12:00:00Z").waitFor();

  await page.getByRole("link", { name: "Stats" }).click();
  await page.waitForURL(
    (current) => current.pathname === "/stats" && current.search === "?at=2026-11-03T12:00:00Z",
  );

  await page.getByText("no stats").waitFor();
  await page.close();
}, 30_000);

test("a page opened without the fragment gets 401 on the feed", async () => {
  const page = await browser.newPage();
  const statuses: number[] = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname === "/feed") statuses.push(response.status());
  });

  await page.goto(dash.url.slice(0, dash.url.indexOf("#")));
  await page.getByRole("status").filter({ hasText: "no access" }).waitFor({ timeout: 10_000 });
  expect(statuses).toEqual([401]);
  await page.close();
}, 30_000);

test("the plan page retries a blob it could not read and fetches a revision once picked", async () => {
  const file = join(temporary, "plans", "Alpha", "001-shell.md");
  const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
  const versions = [
    "---\nid: 001\nslug: shell\nproject: Alpha\nsurface: the shell, private\n---\n\n# 001 shell\n\n## Outcome\n\nFirst text.\n",
  ];

  versions.push(`${versions[0]}\n## Notes\n\nSecond text.\n`);
  versions.push(`${versions[1]}\n## Landed\n\nBranch feat/shell, not merged yet.\n`);

  for (const text of versions) {
    writeFileSync(file, text);
    await run("plans", "lint", "Alpha", "001");
  }

  const page = await browser.newPage();
  const refused = new Set<string>();
  const fetched: string[] = [];
  await page.route("**/blobs/*", async (route) => {
    const sha = new URL(route.request().url()).pathname.slice("/blobs/".length);
    fetched.push(sha);
    if (refused.has(sha)) return route.continue();

    refused.add(sha);
    return route.fulfill({ status: 404, body: "not here\n" });
  });

  await page.goto(dash.url.replace("/#", "/plan/Alpha/001#"));
  await page.getByText("revision text not available yet, trying again").first().waitFor();
  await page.getByRole("heading", { name: "Landed" }).waitFor({ timeout: 15_000 });

  const [first = "", second = "", third = ""] = versions.map(sha256);
  expect(new Set(fetched)).toEqual(new Set([second, third]));

  await page.getByLabel("From").selectOption({ index: 0 });
  await page.getByLabel("Diff of r1 against r3").waitFor({ timeout: 15_000 });

  expect(fetched).toContain(first);
  await page.close();
}, 45_000);

function readyIds(frontier: string): string[] {
  const lines = frontier.split("\n");
  const end = lines.indexOf("", 1);
  return lines.slice(1, end === -1 ? undefined : end).map((line) => line.split(" ")[0] ?? "");
}

test("the frontier view's ready ids match renga plans frontier for each project", async () => {
  const page = await browser.newPage();
  const root = mkdtempSync(join(tmpdir(), "plans-262-"));
  const local = plansIn(root, ["Alpha", "Beta"]);
  const skillsIn = (...args: string[]) => output(local, args);
  const live = await serve(local);

  const selector = (project: string) =>
    `section[data-project="${project}"] ol[data-list="ready"] > li`;

  const shown = (project: string) =>
    page
      .locator(selector(project))
      .evaluateAll((items) => items.map((item) => item.getAttribute("data-row") ?? ""));

  const matches = async () => {
    for (const project of ["Alpha", "Beta"]) {
      const printed = readyIds(await skillsIn("plans", "frontier", project));
      const settled = ({ css, ids }: { css: string; ids: string[] }) =>
        JSON.stringify(
          [...document.querySelectorAll(css)].map((item) => item.getAttribute("data-row")),
        ) === JSON.stringify(ids);

      await page
        .waitForFunction(settled, { css: selector(project), ids: printed }, { timeout: 15_000 })
        .catch(() => undefined);

      expect(await shown(project)).toEqual(printed);
    }
  };

  const filed = [
    ["plans", "add", "Alpha", "shell", "P1", "S", "-", "-"],
    ["plans", "add", "Alpha", "feed", "P1", "M", "-", "-"],
    ["plans", "add", "Alpha", "board", "P2", "M", "002", "-"],
    ["plans", "add", "Alpha", "lint", "P2", "S", "-", "-"],
    ["plans", "add", "Beta", "sync", "P1", "L", "-", "-"],
    ["issues", "file", "Beta", "needs sync API", "--blocks", "Alpha/003"],
    ["issues", "link", "Beta#1", "001"],
  ];

  const moved = [
    ["Alpha", "001", "DONE", "feat/shell"],
    ["Alpha", "002", "DOING", "feat/feed"],
    ["Alpha", "004", "REVIEW", "feat/lint"],
    ["Beta", "001", "DOING", "feat/sync"],
  ];

  try {
    for (const args of filed) await skillsIn(...args);

    await page.goto(live.url.replace("/#", "/frontier#"));
    await matches();
    expect(await shown("Alpha")).toEqual(["002", "001", "004"]);

    for (const args of moved) await skillsIn("plans", "set-row", ...args);

    await page.locator('section[data-project="Alpha"] ol[data-list="review"] > li').waitFor({
      timeout: 15_000,
    });

    await matches();
    expect(await shown("Alpha")).toEqual([]);
    await page.getByText("waits on 002, Beta#1").waitFor();
  } finally {
    await page.close();
    await stopDash(live);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

function claudeTurn(cwd: string, session: string, prompt: string, turn: number): string {
  const placed = { cwd, sessionId: session, version: "2.3.1", gitBranch: "feat/feed" };
  const minute = String(turn).padStart(2, "0");
  const records = [
    {
      ...placed,
      type: "user",
      message: { role: "user", content: prompt },
      uuid: `00000000-0000-4000-8000-000000000${minute}1`,
      timestamp: `2026-11-07T10:${minute}:00.000Z`,
    },
    {
      ...placed,
      type: "assistant",
      message: {
        model: "claude-opus-5-5",
        role: "assistant",
        content: [{ type: "text", text: "The sessions page lists every session." }],
        usage: { input_tokens: 40, output_tokens: 60 },
      },
      uuid: `00000000-0000-4000-8000-000000000${minute}2`,
      timestamp: `2026-11-07T10:${minute}:05.000Z`,
    },
  ];

  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

function transcriptPath(home: string, session: string): string {
  return join(home, ".claude/projects/-checkout-Alpha", `${session}.jsonl`);
}

function claudeTranscript(home: string, cwd: string, session: string, prompt: string): void {
  const file = transcriptPath(home, session);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, claudeTurn(cwd, session, prompt, 0));
  utimesSync(file, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
}

function alphaCheckout(): string {
  const checkout = join(temporary, "checkout", "Alpha");
  mkdirSync(checkout, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", "-b", "feat/feed", checkout]);
  return checkout;
}

test("a session from this machine serves its digest behind the token and renders its prompt", async () => {
  const prompt = "Draw the sessions page from the digest";
  const checkout = alphaCheckout();

  claudeTranscript(env.HOME!, checkout, "s-2", prompt);
  await run("sessions", "scan");

  const shown = await output(env, ["sessions", "show", "s-2", "--digest"]);
  const digestUrl = `${dash.origin}/sessions/s-2/digest`;

  expect((await fetch(digestUrl)).status).toBe(401);

  const answered = await fetch(digestUrl, { headers: { Authorization: `Bearer ${dash.token}` } });
  const digest = await answered.text();
  expect(answered.status).toBe(200);
  expect(digest).toStartWith(`Prompt: ${prompt}\n`);
  expect(shown.endsWith(digest)).toBe(true);

  const page = await browser.newPage();
  await page.goto(dash.url.replace("/#", "/sessions/s-2#"));
  await page.getByText(prompt).waitFor({ timeout: 15_000 });
  await page.close();
}, 45_000);

test("an open session page shows a prompt added after the page opened once its transcript grows", async () => {
  const first = "Open the session page before the second prompt";
  const second = "Show the prompt written after the page opened";
  const checkout = alphaCheckout();

  claudeTranscript(env.HOME!, checkout, "s-3", first);
  await run("sessions", "scan");

  const page = await browser.newPage();
  try {
    await page.goto(dash.url.replace("/#", "/sessions/s-3#"));
    await page.getByText(first).waitFor({ timeout: 15_000 });

    appendFileSync(transcriptPath(env.HOME!, "s-3"), claudeTurn(checkout, "s-3", second, 1));
    await page.getByText(second).waitFor({ timeout: 15_000 });
  } finally {
    await page.close();
  }
}, 45_000);

async function recordEval(
  host: string | undefined,
  at: number,
  extra: { case?: string; systemConfig?: true } = {},
): Promise<void> {
  const payload = {
    case: "host-pick",
    models: ["opus"],
    roster: "",
    exit: 0,
    verdict: "pass",
    grade: "PASS 1/1",
    duration: at,
    ...(host === undefined ? {} : { host }),
    ...extra,
  };

  const record = join(repo, "packages/cli/src/plans/record.ts");
  const script = `const { recordEvent } = await import(${JSON.stringify(record)});
await recordEvent("eval", ${JSON.stringify(payload)}, { project: "-", plan: "-" }, process.env);`;

  const child = Bun.spawn(["bun", "-e", script], { cwd: repo, env, stderr: "pipe" });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
}

test("picking a host in the evals filter lists only that host's runs", async () => {
  await recordEval("opencode", 1_000);
  await recordEval("codex", 2_000);
  await recordEval(undefined, 3_000);

  const page = await browser.newPage();
  const hosts = page.locator('section[data-case="host-pick"] tbody tr td:nth-child(2)');
  try {
    await page.goto(dash.url.replace("/#", "/evals#"));
    await hosts.nth(2).waitFor({ timeout: 15_000 });
    expect(await hosts.allTextContents()).toEqual(["claude", "codex", "opencode"]);

    for (const host of ["claude", "codex", "opencode"]) {
      await page.getByLabel("Show").selectOption({ label: `${host} (host)` });
      await hosts.filter({ hasText: host }).waitFor();
      await hosts.nth(1).waitFor({ state: "detached" });
      expect(await hosts.allTextContents()).toEqual([host]);
    }
  } finally {
    await page.close();
  }
}, 45_000);

test("a Codex run that read machine configuration shows the marker in its row of the evals page", async () => {
  await recordEval("codex", 1_000, { case: "system-config", systemConfig: true });
  await recordEval("codex", 2_000, { case: "system-config" });

  const page = await browser.newPage();
  const rows = page.locator('section[data-case="system-config"] tbody tr');
  const marker = page.getByRole("note", { name: "ran with machine configuration" });
  try {
    await page.goto(dash.url.replace("/#", "/evals#"));
    await rows.nth(1).waitFor({ timeout: 15_000 });

    expect(await marker.count()).toBe(1);
    expect(await rows.nth(0).getByRole("note").count()).toBe(0);
    expect(await rows.nth(1).getByRole("note").textContent()).toBe("machine config");
  } finally {
    await page.close();
  }
}, 45_000);
