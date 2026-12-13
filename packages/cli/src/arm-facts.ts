export const roles = [
  "review",
  "second-review",
  "validate",
  "dismiss",
  "design",
  "explain",
  "synthesize",
  "panel",
  "explore",
  "comments",
  "implement",
] as const;

export type Role = (typeof roles)[number];

export type Identity = { provider: string; instance: string; model: string | null };
export type Route = Identity & { transport: "native" | "delegate_task" | "cli" };
export type Candidate = Route & {
  enabled: boolean;
  child: boolean;
  crossProvider: boolean;
  fresh: boolean;
  checkout: boolean;
  access: "read" | "scoped-write" | "none";
  enforcement: "sandbox" | "permissions" | "prompt";
  options: Record<string, (string | boolean)[]>;
  runtimeModes: string[];
  interactionModes: string[];
};

export type Facts = {
  host: "t3" | "claude" | "codex" | "opencode";
  lead: Identity | null;
  writers: Identity[];
  critical: boolean;
  difficulty: "trivial" | "normal" | "hard";
  runtime: string;
  interaction: string;
  candidates: Candidate[];
  selected: Route[];
  unavailable: Route[];
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value.trim() === value &&
    !value.includes("\0")
  );
}

function list<T>(value: unknown, valid: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(valid);
}

function identity(value: unknown): value is Identity {
  return (
    record(value) &&
    Object.keys(value).length === 3 &&
    text(value.provider) &&
    text(value.instance) &&
    (value.model === null || text(value.model))
  );
}

function route(value: unknown): value is Route {
  if (!record(value)) return false;

  const { transport, ...owner } = value;
  return (
    identity(owner) &&
    (transport === "native" || transport === "delegate_task" || transport === "cli")
  );
}

function candidate(value: unknown): value is Candidate {
  if (!record(value)) return false;

  const {
    enabled,
    child,
    crossProvider,
    fresh,
    checkout,
    access,
    enforcement,
    options,
    runtimeModes,
    interactionModes,
    ...target
  } = value;

  return (
    route(target) &&
    typeof enabled === "boolean" &&
    typeof child === "boolean" &&
    typeof crossProvider === "boolean" &&
    typeof fresh === "boolean" &&
    typeof checkout === "boolean" &&
    (access === "read" || access === "scoped-write" || access === "none") &&
    (enforcement === "sandbox" || enforcement === "permissions" || enforcement === "prompt") &&
    record(options) &&
    Object.entries(options).every(
      ([key, values]) =>
        text(key) &&
        Array.isArray(values) &&
        values.every((item) => typeof item === "boolean" || typeof item === "string"),
    ) &&
    list(runtimeModes, text) &&
    list(interactionModes, text)
  );
}

function facts(value: unknown): value is Facts {
  if (!record(value)) return false;

  const {
    host,
    lead,
    writers,
    critical,
    difficulty,
    runtime,
    interaction,
    candidates,
    selected,
    unavailable,
    ...extra
  } = value;

  return (
    Object.keys(extra).length === 0 &&
    (host === "t3" || host === "claude" || host === "codex" || host === "opencode") &&
    (lead === null || identity(lead)) &&
    list(writers, identity) &&
    typeof critical === "boolean" &&
    (difficulty === "trivial" || difficulty === "normal" || difficulty === "hard") &&
    text(runtime) &&
    text(interaction) &&
    list(candidates, candidate) &&
    list(selected, route) &&
    list(unavailable, route)
  );
}

export function parseFacts(input: string, command = "arms resolve"): Facts {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    throw new Error(`${command}: expected one JSON object of session facts`);
  }

  if (!facts(value)) throw new Error(`${command}: invalid session facts`);
  return value;
}
