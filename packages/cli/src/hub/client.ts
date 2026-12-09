import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  hubUrl,
  isPrivateAddress,
  Offline,
  SYSTEM_CLOCK,
  type Clock,
  type Network,
} from "./network.ts";
import {
  NAMES,
  PROTOCOL,
  canonicalRequest,
  isGeneration,
  parseId,
  sign,
  type Generation,
  type Id,
  type SigningKeys,
} from "@renga/core";

export type HubSigner = { readonly device: Id | "recovery"; readonly keys: SigningKeys };

export type Method = "GET" | "POST" | "PUT" | "DELETE";

export type HubClient = {
  readonly url: string;
  readonly incarnation: Id;
  readonly protocol: Generation;
  readonly under: (protocol: Generation) => HubClient;
  readonly call: (
    method: Method,
    path: string,
    body: unknown,
    signer: HubSigner | undefined,
    until?: number,
  ) => Promise<Record<string, unknown>>;
};

export class HubRefusal extends Error {
  override name = "HubRefusal";
  readonly reason: string;
  readonly status: number;
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(
    reason: string,
    status: number,
    message: string,
    detail: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.reason = reason;
    this.status = status;
    this.detail = detail;
  }
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type Resolve = (host: string) => Promise<readonly string[]>;

const TIMEOUT = 30_000;

const BUDGET_SPENT = "the hub did not answer within the sync's time budget";

let lastTime = 0;
function requestTime(): number {
  lastTime = Math.max(Date.now(), lastTime + 1);
  return lastTime;
}

async function systemResolve(host: string): Promise<readonly string[]> {
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map((entry) => entry.address);
}

type Target = { readonly origins: readonly string[]; readonly host: string | undefined };

async function admitted(
  url: URL,
  network: Network,
  resolve: Resolve,
  deadline: number,
  clock: Clock,
): Promise<Target> {
  if (url.protocol === "https:") return { origins: [url.origin], host: undefined };
  if (network !== "local")
    throw new Offline(`HUB_NETWORK=${network} takes an https hub URL, not ${url.origin}`);

  const host = url.hostname.replace(/^\[|\]$/g, "");

  let addresses: readonly string[];
  try {
    addresses =
      isIP(host) === 0 ? await withinDeadline(() => resolve(host), deadline, clock) : [host];
  } catch (error) {
    if (error instanceof Offline) throw error;
    throw new Offline(`${host} does not resolve`);
  }

  const outside = addresses.find((address) => !isPrivateAddress(address));
  const [first] = addresses;
  if (first === undefined || outside !== undefined)
    throw new Offline(
      `HUB_NETWORK=local takes only private addresses, and ${host} is ${outside ?? "nothing"}`,
    );

  if (first === host) return { origins: [url.origin], host: undefined };

  const origins = addresses.map(
    (address) => `http://${isIP(address) === 6 ? `[${address}]` : address}:${url.port || "80"}`,
  );

  return { origins, host: url.host };
}

async function bodyOf(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    throw unreachable(error);
  }
}

async function parsed(response: Response): Promise<Record<string, unknown>> {
  const text = await bodyOf(response);
  if (response.status === 426) throw new HubRefusal("protocol", 426, text.trim());

  let json: unknown;
  try {
    json = text === "" ? {} : JSON.parse(text);
  } catch {
    throw new Offline(`the hub answered ${response.status} with a body that is not JSON`);
  }

  if (typeof json !== "object" || json === null || Array.isArray(json))
    throw new Offline(`the hub answered ${response.status} with a body that is not an object`);

  const body = json as Record<string, unknown>;
  if (response.ok) return body;

  const reason = typeof body.reason === "string" ? body.reason : `status-${response.status}`;
  const message = typeof body.message === "string" ? body.message : `status ${response.status}`;
  throw new HubRefusal(reason, response.status, message, body);
}

function timedOut(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function unreachable(error: unknown): Offline {
  if (timedOut(error)) return new Offline("the hub did not answer in time");

  return new Offline(
    `the hub is unreachable: ${error instanceof Error ? error.message : String(error)}`,
  );
}

function refusedConnection(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ECONNREFUSED";
}

function withinDeadline<T>(work: () => Promise<T>, deadline: number, clock: Clock): Promise<T> {
  const signal = armed(deadline, clock);
  if (signal.aborted) throw new Offline(BUDGET_SPENT);

  const expired = Promise.withResolvers<never>();
  const expire = () => expired.reject(new Offline(BUDGET_SPENT));
  signal.addEventListener("abort", expire, { once: true });

  return Promise.race([Promise.try(work), expired.promise]).finally(() =>
    signal.removeEventListener("abort", expire),
  );
}

function armed(deadline: number, clock: Clock): AbortSignal {
  const left = Math.min(TIMEOUT, deadline - clock.now());
  if (left <= 0) throw new Offline(BUDGET_SPENT);
  return clock.timeout(left);
}

async function send(
  fetcher: Fetch,
  target: Target,
  path: string,
  init: RequestInit,
  deadline: number,
  clock: Clock,
): Promise<Response> {
  const headers = {
    ...(init.headers as Record<string, string>),
    ...(target.host === undefined ? {} : { host: target.host }),
  };

  let response: Response | undefined;
  let failure: unknown;
  for (const origin of target.origins) {
    const signal = armed(deadline, clock);
    try {
      response = await fetcher(`${origin}${path}`, {
        ...init,
        headers,
        redirect: "manual",
        signal,
      });

      break;
    } catch (error) {
      failure = error;
      if (!refusedConnection(error)) break;
    }
  }

  if (response === undefined) throw unreachable(failure);
  if (response.status >= 300 && response.status < 400)
    throw new Offline(`the hub answered with a redirect, which this client never follows`);

  return response;
}

type Spoken = { readonly min: number; readonly max: number; readonly incarnation: Id };

function versionOf(body: Record<string, unknown>): Spoken {
  const { min, max, incarnation } = body;
  if (typeof min !== "number" || typeof max !== "number" || typeof incarnation !== "string")
    throw new Offline("the hub's version answer does not parse");

  try {
    return { min, max, incarnation: parseId(incarnation) };
  } catch {
    throw new Offline("the hub's version answer does not parse");
  }
}

function highestShared(spoken: Spoken): Generation {
  const highest = Math.min(PROTOCOL, spoken.max);
  if (!isGeneration(highest) || highest < spoken.min)
    throw new Offline(`hub speaks ${spoken.min}..${spoken.max}, this release speaks ${PROTOCOL}`);

  return highest;
}

export async function connect(
  raw: string,
  network: Network,
  fetcher: Fetch = fetch,
  resolve: Resolve = systemResolve,
  deadline = Number.POSITIVE_INFINITY,
  clock: Clock = SYSTEM_CLOCK,
): Promise<HubClient> {
  const url = hubUrl(raw);
  const origin = url.origin;
  async function version(until = deadline): Promise<Spoken & { protocol: Generation }> {
    const reply = await send(
      fetcher,
      await admitted(url, network, resolve, until, clock),
      "/v1/version",
      {},
      until,
      clock,
    );

    const spoken = versionOf(await parsed(reply));
    return { ...spoken, protocol: highestShared(spoken) };
  }

  async function once(
    method: Method,
    path: string,
    text: string,
    signer: HubSigner | undefined,
    protocol: Generation,
    incarnation: Id,
    until: number,
  ): Promise<Response> {
    const target = await admitted(url, network, resolve, until, clock);
    const prefix = NAMES[protocol].header;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      [`${prefix}protocol`]: String(protocol),
    };

    if (signer !== undefined) {
      const time = requestTime();
      const message = await canonicalRequest({
        method,
        path,
        body: new TextEncoder().encode(text),
        time,
        device: signer.device,
        incarnation,
      });

      headers[`${prefix}device`] = signer.device;
      headers[`${prefix}time`] = String(time);
      headers[`${prefix}signature`] = Buffer.from(
        await sign(protocol, "request", signer.keys, message),
      ).toString("base64");
    }

    return send(
      fetcher,
      target,
      path,
      { method, headers, body: text === "" ? undefined : text },
      until,
      clock,
    );
  }

  let { incarnation, protocol } = await version();

  function client(pinned: Generation | undefined): HubClient {
    const speaking = () => pinned ?? protocol;

    return {
      url: origin,
      get incarnation() {
        return incarnation;
      },
      get protocol() {
        return speaking();
      },
      under: client,
      async call(method, path, body, signer, until = deadline) {
        const text = body === undefined ? "" : JSON.stringify(body);
        const sent = speaking();
        const carried = incarnation;
        const response = await once(method, path, text, signer, sent, carried, until);

        const answered = response.headers.get(`${NAMES[sent].header}incarnation`);
        const outranged = response.status === 426 && pinned === undefined;
        const moved = signer !== undefined && answered !== null && answered !== carried;
        if (response.ok || !(outranged || moved)) return parsed(response);

        ({ incarnation, protocol } = await version(until));
        return parsed(await once(method, path, text, signer, speaking(), incarnation, until));
      },
    };
  }

  return client(undefined);
}
