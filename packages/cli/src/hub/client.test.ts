import { expect, test } from "bun:test";
import {
  canonicalRequest,
  parseId,
  randomId,
  signingKeys,
  verify,
  type Id,
  type SigningKeys,
} from "@renga/core";
import { connect, HubRefusal, type Fetch } from "./client.ts";
import { Offline } from "./network.ts";

const INCARNATION = "0123456789abcdef0123456789abcdef";

const OTHER = "fedcba9876543210fedcba9876543210";

function recording(): { fetcher: Fetch; seen: { url: string; host: string | null }[] } {
  const seen: { url: string; host: string | null }[] = [];
  const fetcher: Fetch = async (url, init) => {
    seen.push({ url, host: new Headers(init.headers).get("host") });
    return Response.json(
      { min: 1, max: 1, incarnation: INCARNATION },
      { headers: { "x-skills-incarnation": INCARNATION } },
    );
  };

  return { fetcher, seen };
}

test("local http connects to the address it checked, naming the host in a header", async () => {
  const { fetcher, seen } = recording();
  const client = await connect("http://hub.home:8080", "local", fetcher, async () => ["10.0.0.5"]);
  await client.call("GET", "/v1/version", undefined, undefined);

  expect(seen.map((request) => request.url)).toEqual([
    "http://10.0.0.5:8080/v1/version",
    "http://10.0.0.5:8080/v1/version",
  ]);

  expect(seen.every((request) => request.host === "hub.home:8080")).toBe(true);
});

test("local http refuses a host that resolves outside the private ranges", async () => {
  const { fetcher } = recording();
  const refused = connect("http://hub.home:8080", "local", fetcher, async () => [
    "10.0.0.5",
    "8.8.8.8",
  ]);

  await expect(refused).rejects.toThrow(
    "HUB_NETWORK=local takes only private addresses, and hub.home is 8.8.8.8",
  );
});

test("public mode refuses plain http", async () => {
  const { fetcher } = recording();
  await expect(connect("http://10.0.0.5:8080", "public", fetcher)).rejects.toThrow(
    "HUB_NETWORK=public takes an https hub URL",
  );
});

test("a body that stalls past the deadline rejects with the client's timeout sentence", async () => {
  const stalling: Fetch = async (url, init) => {
    if (url.endsWith("/v1/version"))
      return Response.json({ min: 1, max: 1, incarnation: INCARNATION });

    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"'));
        init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
      },
    });

    return new Response(body, { headers: { "x-skills-incarnation": INCARNATION } });
  };

  const client = await connect(
    "https://hub.example",
    "public",
    stalling,
    undefined,
    Date.now() + 200,
  );

  const call = client.call("GET", "/v1/events", undefined, undefined);

  await expect(call).rejects.toBeInstanceOf(Offline);
  await expect(call).rejects.toThrow(/^the hub did not answer in time$/);
});

test("a request whose injected timeout fires rejects with the client's timeout sentence", async () => {
  const timer = new AbortController();
  const reached = Promise.withResolvers<void>();
  const waiting: Fetch = async (url, init) => {
    if (url.endsWith("/v1/version"))
      return Response.json({ min: 1, max: 1, incarnation: INCARNATION });

    reached.resolve();
    return new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  };

  const clock = { now: () => 0, timeout: () => timer.signal };
  const client = await connect("https://hub.example", "public", waiting, undefined, 1_000, clock);
  const call = client.call("GET", "/v1/events", undefined, undefined);

  await reached.promise;
  timer.abort(new DOMException("the injected timeout fired", "TimeoutError"));

  await expect(call).rejects.toBeInstanceOf(Offline);
  await expect(call).rejects.toThrow(/^the hub did not answer in time$/);
});

test("a connect whose injected clock stands past its deadline refuses before any request", async () => {
  let requests = 0;
  const fetcher: Fetch = async () => {
    requests++;
    return Response.json({ min: 1, max: 1, incarnation: INCARNATION });
  };

  const clock = { now: () => 2_000, timeout: () => new AbortController().signal };
  const refused = connect("https://hub.example", "public", fetcher, undefined, 1_000, clock);

  await expect(refused).rejects.toBeInstanceOf(Offline);
  await expect(refused).rejects.toThrow(/^the hub did not answer within the sync's time budget$/);
  expect(requests).toBe(0);
});

test("a lookup whose timeout signal is already aborted refuses without starting the resolver", async () => {
  const { fetcher } = recording();
  let lookups = 0;
  const failing = async (): Promise<readonly string[]> => {
    lookups++;
    throw new Error("no such host");
  };

  const fired = AbortSignal.abort(new DOMException("fired", "TimeoutError"));
  const clock = { now: () => 0, timeout: () => fired };
  const refused = connect("http://hub.home:8080", "local", fetcher, failing, 1_000, clock);

  await expect(refused).rejects.toThrow(/^the hub did not answer within the sync's time budget$/);
  expect(lookups).toBe(0);
});

test("local http tries the next checked address when one refuses the connection", async () => {
  const { fetcher, seen } = recording();
  const refusing: Fetch = async (url, init) => {
    if (url.startsWith("http://[::1]"))
      throw Object.assign(new TypeError("refused"), { code: "ECONNREFUSED" });

    return fetcher(url, init);
  };

  const client = await connect("http://hub.home:8080", "local", refusing, async () => [
    "::1",
    "127.0.0.1",
  ]);

  expect(String(client.incarnation)).toBe(INCARNATION);
  expect(seen.map((request) => request.url)).toEqual(["http://127.0.0.1:8080/v1/version"]);
});

test("a signed call answered without the incarnation header is parsed once and never resent", async () => {
  const signer = { device: randomId(), keys: await signingKeys() };
  const seen: string[] = [];
  let served = INCARNATION;
  let answer = (): Response =>
    new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } });

  const fetcher: Fetch = async (url, init) => {
    const path = new URL(url).pathname;
    seen.push(`${init.method ?? "GET"} ${path}`);

    if (path === "/v1/version")
      return Response.json(
        { min: 1, max: 1, incarnation: served },
        { headers: { "x-skills-incarnation": served } },
      );

    return answer();
  };

  const client = await connect("https://hub.example", "public", fetcher);
  const call = client.call("POST", "/v1/leases", { plan: "001" }, signer);

  await expect(call).rejects.toBeInstanceOf(Offline);
  await expect(call).rejects.toThrow(/^the hub answered 502 with a body that is not JSON$/);
  expect(seen).toEqual(["GET /v1/version", "POST /v1/leases"]);

  seen.length = 0;
  served = OTHER;
  let refused = false;
  answer = () => {
    if (refused) return Response.json({}, { headers: { "x-skills-incarnation": OTHER } });

    refused = true;
    return Response.json(
      { reason: "incarnation", message: "stale incarnation" },
      { status: 401, headers: { "x-skills-incarnation": OTHER } },
    );
  };

  expect(await client.call("POST", "/v1/leases", { plan: "001" }, signer)).toEqual({});
  expect(seen).toEqual(["POST /v1/leases", "GET /v1/version", "POST /v1/leases"]);
  expect(String(client.incarnation)).toBe(OTHER);
});

type Signer = { device: Id; keys: SigningKeys };

async function carries(
  signer: Signer,
  path: string,
  init: RequestInit,
  incarnation: string,
): Promise<boolean> {
  const headers = new Headers(init.headers);
  const message = await canonicalRequest({
    method: (init.method ?? "GET") as "GET" | "POST" | "PUT" | "DELETE",
    path,
    body: new TextEncoder().encode(typeof init.body === "string" ? init.body : ""),
    time: Number(headers.get("x-skills-time")),
    device: signer.device,
    incarnation: parseId(incarnation),
  });

  const signature = Buffer.from(headers.get("x-skills-signature") ?? "", "base64");
  try {
    await verify(1, "request", signer.keys.publicKey, message, signature);
    return true;
  } catch {
    return false;
  }
}

function replacedHub(
  signer: Signer,
  hold: (path: string, attempt: number) => Promise<void>,
  held?: string,
) {
  let served = INCARNATION;
  const attempts = new Map<string, number>();
  const fetcher: Fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const serving = served;
    const headers = { "x-skills-incarnation": serving };
    const attempt = (attempts.get(path) ?? 0) + 1;
    attempts.set(path, attempt);

    if (path === "/v1/version")
      return Response.json({ min: 1, max: 1, incarnation: serving }, { headers });

    await hold(path, attempt);

    if (path === held)
      return Response.json({ reason: "lease-held", message: "held" }, { status: 409, headers });

    if (await carries(signer, path, init, serving)) return Response.json({}, { headers });

    expect(await carries(signer, path, init, INCARNATION)).toBe(true);
    return Response.json(
      { reason: "incarnation", message: "stale incarnation" },
      { status: 401, headers },
    );
  };

  return { fetcher, attempts, replace: () => (served = OTHER) };
}

test("two signed calls racing an incarnation change each resend once and succeed", async () => {
  const signer = { device: randomId(), keys: await signingKeys() };
  const first = Promise.withResolvers<void>();
  const hub = replacedHub(signer, async (path, attempt) => {
    if (path === "/v1/blobs/second" && attempt === 1) await first.promise;
  });

  const client = await connect("https://hub.example", "public", hub.fetcher);
  hub.replace();

  const one = client.call("PUT", "/v1/blobs/first", {}, signer);
  const two = client.call("PUT", "/v1/blobs/second", {}, signer);

  expect(await one).toEqual({});
  first.resolve();
  expect(await two).toEqual({});
  expect(Object.fromEntries(hub.attempts)).toEqual({
    "/v1/version": 3,
    "/v1/blobs/first": 2,
    "/v1/blobs/second": 2,
  });
});

test("a signed call refused under the incarnation it was sent with is never resent", async () => {
  const signer = { device: randomId(), keys: await signingKeys() };
  const arrived = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<void>();
  const hub = replacedHub(
    signer,
    async (path) => {
      if (path !== "/v1/leases") return;
      arrived.resolve();
      await refreshed.promise;
    },
    "/v1/leases",
  );

  const client = await connect("https://hub.example", "public", hub.fetcher);
  const lease = client.call("POST", "/v1/leases", { plan: "001" }, signer);

  await arrived.promise;
  hub.replace();
  expect(await client.call("PUT", "/v1/blobs/other", {}, signer)).toEqual({});
  refreshed.resolve();

  await expect(lease).rejects.toBeInstanceOf(HubRefusal);
  await expect(lease).rejects.toThrow("held");
  expect(Object.fromEntries(hub.attempts)).toEqual({
    "/v1/version": 2,
    "/v1/leases": 1,
    "/v1/blobs/other": 2,
  });
});

test("a body that breaks off mid read rejects as the hub being unreachable", async () => {
  const breaking: Fetch = async (url) => {
    if (url.endsWith("/v1/version"))
      return Response.json({ min: 1, max: 1, incarnation: INCARNATION });

    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"'));
        setTimeout(() => controller.error(new Error("socket reset")), 10);
      },
    });

    return new Response(body, { headers: { "x-skills-incarnation": INCARNATION } });
  };

  const client = await connect("https://hub.example", "public", breaking);
  const call = client.call("GET", "/v1/events", undefined, undefined);

  await expect(call).rejects.toBeInstanceOf(Offline);
  await expect(call).rejects.toThrow(/^the hub is unreachable: socket reset$/);
});

test("a call given its own deadline arms the incarnation refresh and the resend with it", async () => {
  const signer = { device: randomId(), keys: await signingKeys() };
  const armed: number[] = [];
  const clock = {
    now: () => 0,
    timeout: (ms: number) => {
      armed.push(ms);
      return new AbortController().signal;
    },
  };

  let served = INCARNATION;
  let refused = false;
  const fetcher: Fetch = async (url) => {
    const headers = { "x-skills-incarnation": served };
    if (url.endsWith("/v1/version"))
      return Response.json({ min: 1, max: 1, incarnation: served }, { headers });

    if (refused) return Response.json({}, { headers });

    refused = true;
    return Response.json({ reason: "incarnation" }, { status: 401, headers });
  };

  const client = await connect("https://hub.example", "public", fetcher, undefined, 10_000, clock);
  armed.length = 0;
  served = OTHER;

  await client.call("PUT", "/v1/blobs/one", {}, signer, 4_000);

  expect(armed).toEqual([4_000, 4_000, 4_000]);
});

function speaking(max: number): { fetcher: Fetch; sent: string[][] } {
  const sent: string[][] = [];
  const fetcher: Fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    if (new URL(url).pathname !== "/v1/version")
      sent.push([...headers.keys()].filter((name) => name.startsWith("x-")));

    return Response.json(
      { min: 1, max, incarnation: INCARNATION },
      { headers: { [max === 1 ? "x-skills-incarnation" : "x-renga-incarnation"]: INCARNATION } },
    );
  };

  return { fetcher, sent };
}

test("a hub that speaks protocol 2 gets only x-renga- headers after the version request", async () => {
  const signer = { device: randomId(), keys: await signingKeys() };
  const { fetcher, sent } = speaking(2);
  const client = await connect("https://hub.example", "public", fetcher);

  await client.call("GET", "/v1/membership?after=0", undefined, signer);
  await client.call("POST", "/v1/pair", {}, undefined);

  expect(client.protocol).toBe(2);
  expect(sent).toEqual([
    ["x-renga-device", "x-renga-protocol", "x-renga-signature", "x-renga-time"],
    ["x-renga-protocol"],
  ]);
});

test("a hub that speaks only protocol 1 gets only x-skills- headers after the version request", async () => {
  const signer = { device: randomId(), keys: await signingKeys() };
  const { fetcher, sent } = speaking(1);
  const client = await connect("https://hub.example", "public", fetcher);

  await client.call("GET", "/v1/membership?after=0", undefined, signer);
  await client.call("POST", "/v1/pair", {}, undefined);

  expect(client.protocol).toBe(1);
  expect(sent).toEqual([
    ["x-skills-device", "x-skills-protocol", "x-skills-signature", "x-skills-time"],
    ["x-skills-protocol"],
  ]);
});

test("a client held under protocol 1 keeps x-skills- headers against a hub that speaks 2", async () => {
  const { fetcher, sent } = speaking(2);
  const client = (await connect("https://hub.example", "public", fetcher)).under(1);

  await client.call("POST", "/v1/pair", {}, undefined);

  expect(client.protocol).toBe(1);
  expect(sent).toEqual([["x-skills-protocol"]]);
});

test("a hub past this release's highest protocol stops the verb naming that highest", async () => {
  const fetcher: Fetch = async () => Response.json({ min: 3, max: 3, incarnation: INCARNATION });
  const refused = connect("https://hub.example", "public", fetcher);

  await expect(refused).rejects.toBeInstanceOf(Offline);
  await expect(refused).rejects.toThrow(/^hub speaks 3\.\.3, this release speaks 2$/);
});

test("a hub that drops to protocol 1 mid session is asked again and the request resent under 1", async () => {
  const signer = { device: randomId(), keys: await signingKeys() };
  const sent: string[] = [];
  let max = 2;
  const fetcher: Fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/v1/version") {
      sent.push(path);
      return Response.json({ min: 1, max, incarnation: INCARNATION });
    }

    const prefix = new Headers(init.headers).has("x-renga-protocol") ? "x-renga-" : "x-skills-";
    sent.push(`${path} ${prefix}`);

    if (prefix === "x-renga-" && max === 1)
      return new Response("hub speaks 1..1, this release speaks 2", { status: 426 });

    return Response.json({});
  };

  const client = await connect("https://hub.example", "public", fetcher);
  max = 1;

  expect(await client.call("GET", "/v1/events", undefined, signer)).toEqual({});
  expect(client.protocol).toBe(1);
  expect(sent).toEqual([
    "/v1/version",
    "/v1/events x-renga-",
    "/v1/version",
    "/v1/events x-skills-",
  ]);
});

test("a client held under a protocol the hub no longer speaks stops on the refusal", async () => {
  const sent: string[] = [];
  const fetcher: Fetch = async (url, init) => {
    const path = new URL(url).pathname;
    sent.push(`${path} ${new Headers(init.headers).get("x-skills-protocol") ?? "-"}`);
    if (path === "/v1/version") return Response.json({ min: 2, max: 2, incarnation: INCARNATION });

    return new Response("hub speaks 2..2, this release speaks 1", { status: 426 });
  };

  const client = (await connect("https://hub.example", "public", fetcher)).under(1);
  await expect(client.call("POST", "/v1/pair", {}, undefined)).rejects.toThrow(
    "hub speaks 2..2, this release speaks 1",
  );

  expect(sent).toEqual(["/v1/version -", "/v1/pair 1"]);
});
