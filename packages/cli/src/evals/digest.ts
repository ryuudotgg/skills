import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { truthy } from "../sessions/claude.ts";
import { escapePattern, object, recordsFromFile, type RecordObject } from "../sessions/jsonl.ts";

const lineBreak = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/u;
const missing = /command not found|not found|No such file or directory/u;
const exitCode = /^Exit code \d+(?:\r?\n|$)/u;

const commandPart = /;|&&|\|\||\||\n/u;
const bareLookup = /^\s*(?:command\s+-v|which)(?![\p{L}\p{N}_])/u;
const lookupCommand =
  /(?<![\p{L}\p{N}_])command\s+-v(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])which(?![\p{L}\p{N}_])/u;

function readText(path: string): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

function eventsFromFile(path: string): RecordObject[] {
  const notes: string[] = [];
  const events = [...recordsFromFile(path, notes)];
  if (notes.length) throw new Error(notes.join("\n"));

  return events;
}

function blocks(event: RecordObject): RecordObject[] {
  const message = event.message;
  if (!object(message)) return [];

  const content = message.content;
  if (typeof content === "string") return [{ type: "text", text: content }];

  return Array.isArray(content) ? content.filter(object) : [];
}

function display(value: unknown): string {
  if (value === undefined || value === null) return "null";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function get(record: RecordObject, key: string, fallback: unknown = null): unknown {
  return key in record ? record[key] : fallback;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).join("\n");
  if (object(content)) {
    if (content.type === "thinking") return "";
    if ("text" in content) return contentText(content.text);
    if ("content" in content) return contentText(content.content);
  }

  return content === undefined || content === null ? "" : JSON.stringify(content);
}

function clipped(value: unknown, head = 2000, tail = 1000): string {
  const text = contentText(value);
  const characters = [...text];
  const dropped = characters.length - head - tail;
  if (dropped <= 0) return text;

  const marker = `[dropped ${dropped} characters]`;
  return `${characters.slice(0, head).join("")}\n${marker}\n${characters.slice(-tail).join("")}\n${marker}`;
}

export function digestText(path: string): string {
  const events = eventsFromFile(path);
  const lines = [`Full transcript: ${realpathSync(path)}`];
  const tools = new Map<unknown, unknown>();
  for (const event of events)
    for (const block of blocks(event))
      if (block.type === "tool_use") tools.set(get(block, "id"), get(block, "name", "unknown"));

  const final = events.findLast(
    (event) => event.type === "result" && get(event, "parent_tool_use_id") === null,
  );

  for (const event of events) {
    const label = get(event, "parent_tool_use_id") !== null ? "[sub] " : "";
    if (event.type === "system") {
      if (event.subtype === "permission_denied")
        lines.push(
          `${label}permission_denied ${display(get(event, "tool_name", get(event, "tool", "unknown")))}`,
        );

      continue;
    }

    for (const block of blocks(event))
      if (block.type === "text" && event.type === "assistant")
        lines.push(`${label}${contentText(block.text)}`);
      else if (block.type === "tool_use") {
        const fields = [
          `${label}tool_use ${display(get(block, "name", "unknown"))}`,
          `id=${display(get(block, "id", ""))}`,
        ];

        const inputs = block.input;
        if (object(inputs))
          for (const key of ["subagent_type", "description", "command", "file_path"])
            if (key in inputs)
              fields.push(`${key}=${JSON.stringify(clipped(inputs[key], 1000, 1000))}`);

        lines.push(fields.join(" "));
      } else if (block.type === "tool_result") {
        const toolId = get(block, "tool_use_id", "");
        const error = truthy(block.is_error) ? " is_error=true" : "";
        lines.push(
          `${label}tool_result ${display(tools.has(toolId) ? tools.get(toolId) : "unknown")} tool_use_id=${display(toolId)}${error}\n${clipped(block.content)}`,
        );
      }

    if (event === final) lines.push("Agent's final reply:", contentText(event.result));
  }

  return `${lines.join("\n")}\n`;
}

function parsedJson(value: unknown): unknown {
  if (typeof value !== "string") return value;

  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function commandResult(text: string): string {
  const parsed = parsedJson(text);
  if (!object(parsed) || !("chunk_id" in parsed) || typeof parsed.output !== "string") return text;
  return `exit_code=${display(parsed.exit_code)}\n${parsed.output}`;
}

function toolOutput(value: unknown): string {
  const parsed = parsedJson(value);
  const blocks =
    Array.isArray(parsed) &&
    parsed.every(
      (block) => object(block) && block.type === "input_text" && typeof block.text === "string",
    );

  if (!blocks) return typeof value === "string" ? value : JSON.stringify(value);

  return (parsed as { text: string }[]).map((block) => commandResult(block.text)).join("\n");
}

function shellScript(command: unknown): string {
  if (!Array.isArray(command)) return display(command);
  if (command.length === 3 && (command[1] === "-lc" || command[1] === "-c"))
    return display(command[2]);

  return command.map(display).join(" ");
}

const codexCalls = new Set(["function_call", "custom_tool_call"]);
const codexResults = new Set(["function_call_output", "custom_tool_call_output"]);

const skillsBlock = /<skills_instructions>([\s\S]*?)<\/skills_instructions>/u;
const skillRoot = /^- `([^`]+)` = `([^`]+)`$/gmu;
const listedSkill = /^- (.+?): .*\(file: (.+)\)$/gmu;
const aliased = /^([^/]+)\/(.*)$/u;

function listedSkills(events: RecordObject[]): string[] {
  for (const event of events) {
    const payload = event.payload;
    if (event.type !== "response_item" || !object(payload)) continue;
    if (payload.type !== "message" || payload.role !== "developer") continue;

    const block = skillsBlock.exec(contentText(payload.content))?.[1];
    if (block === undefined) continue;

    const roots = new Map([...block.matchAll(skillRoot)].map(([, key, dir]) => [key, dir]));
    return [...block.matchAll(listedSkill)].map(([, name, file]) => {
      const [, root, rest] = aliased.exec(file!) ?? [];
      const dir = root === undefined ? undefined : roots.get(root);
      return `- ${name} ${dir === undefined ? file : `${dir}/${rest}`}`;
    });
  }

  return ["none found"];
}

export function codexDigestText(path: string): string {
  const events = eventsFromFile(path);
  const lines = [`Full transcript: ${realpathSync(path)}`];
  lines.push("Skills the session lists:", ...listedSkills(events));

  const tools = new Map<unknown, unknown>();
  const final = events.findLast(
    (event) =>
      event.type === "event_msg" && object(event.payload) && event.payload.type === "task_complete",
  );

  let found = 0;
  for (const event of events) {
    const payload = event.payload;
    if (!object(payload)) continue;

    if (event === final) {
      lines.push("Agent's final reply:", contentText(payload.last_agent_message));
      continue;
    }

    const item = payload.item;
    if (payload.type === "item_completed" && object(item) && item.type === "CommandExecution")
      lines.push(
        `exec_command exit_code=${display(item.exit_code)} command=${JSON.stringify(clipped(shellScript(item.command), 1000, 1000))}`,
      );

    if (event.type !== "response_item") continue;

    const id = get(payload, "call_id", "");
    if (payload.type === "message" && payload.role === "assistant") {
      const text = contentText(payload.content);
      if (text) lines.push(text);
      found++;
    } else if (codexCalls.has(payload.type as string)) {
      found++;
      tools.set(id, get(payload, "name", "unknown"));
      const input = get(payload, "input", get(payload, "arguments", ""));
      lines.push(
        `tool_use ${display(get(payload, "name", "unknown"))} id=${display(id)} input=${JSON.stringify(clipped(input, 1000, 1000))}`,
      );
    } else if (codexResults.has(payload.type as string))
      lines.push(
        `tool_result ${display(tools.has(id) ? tools.get(id) : "unknown")} tool_use_id=${display(id)}\n${clipped(toolOutput(payload.output))}`,
      );
    else if (typeof payload.type === "string" && payload.type.endsWith("_call")) {
      found++;
      const { type, ...rest } = payload;
      lines.push(
        `tool_use ${display(type)} input=${JSON.stringify(clipped(JSON.stringify(rest), 1000, 1000))}`,
      );
    }
  }

  if (!found) throw new Error(`${path} holds no replies or tool calls`);

  return `${lines.join("\n")}\n`;
}

function records(value: unknown): RecordObject[] {
  return Array.isArray(value) ? value.filter(object) : [];
}

function opencodeTool(part: RecordObject, label: string): string[] {
  const state = object(part.state) ? part.state : {};
  const metadata = object(state.metadata) ? state.metadata : {};
  const name = display(get(part, "name", "unknown"));
  const id = display(get(part, "id", ""));

  const failed = state.status === "error";
  const exit = "exit" in metadata ? ` exit_code=${display(metadata.exit)}` : "";
  const child = typeof metadata.sessionID === "string" ? ` session=${metadata.sessionID}` : "";
  const output = failed ? get(state, "error", "") : get(state, "content", "");
  return [
    `${label}tool_use ${name} id=${id} input=${JSON.stringify(clipped(JSON.stringify(get(state, "input", {})), 1000, 1000))}`,
    `${label}tool_result ${name} tool_use_id=${id}${failed ? " is_error=true" : ""}${exit}${child}\n${clipped(output)}`,
  ];
}

export function opencodeDigestText(path: string): string {
  const sessions = eventsFromFile(path);
  const lines = [`Full transcript: ${realpathSync(path)}`];

  let found = 0;
  let final: string | undefined;
  for (const [index, session] of sessions.entries()) {
    const info = object(session.info) ? session.info : {};
    const label = index === 0 ? "" : `[sub ${display(get(info, "id", "unknown"))}] `;
    for (const message of records(session.messages)) {
      if (message.type === "synthetic") {
        const metadata = object(message.metadata) ? message.metadata : {};
        lines.push(
          metadata.source === "subagent"
            ? `${label}background_result ${display(get(metadata, "agent", "unknown"))}\n${clipped(message.text)}`
            : `${label}synthetic ${display(get(message, "description", ""))}`,
        );

        continue;
      }

      if (message.type !== "assistant") continue;

      const texts: string[] = [];
      for (const part of records(message.content))
        if (part.type === "tool") {
          found++;
          lines.push(...opencodeTool(part, label));
        } else if (part.type === "text") {
          const text = contentText(part.text);
          if (!text) continue;

          found++;
          texts.push(text);
          lines.push(`${label}${text}`);
        }

      if ("error" in message) {
        found++;
        lines.push(`${label}error ${clipped(JSON.stringify(message.error), 1000, 1000)}`);
      }

      if (index === 0) final = texts.join("\n");
    }
  }

  if (!found) throw new Error(`${path} holds no replies or tool calls`);
  if (final !== undefined) lines.push("Agent's final reply:", final);

  return `${lines.join("\n")}\n`;
}

function pathName(path: string): string {
  return (
    path
      .split("/")
      .filter((part) => part !== "" && part !== ".")
      .at(-1) ?? ""
  );
}

function reachablePaths(
  result: string,
  command: string,
  name: string,
  known: Set<string>,
): string[] {
  const found: string[] = [];
  for (const line of result
    .split(lineBreak)
    .filter((line, index, lines) => line !== "" || index !== lines.length - 1)) {
    const candidate = line.trim().replace(/^['"]+|['"]+$/gu, "");
    if (!candidate.startsWith("/") || command.includes(candidate) || pathName(candidate) !== name)
      continue;

    if (existsSync(candidate) && statSync(candidate).isDirectory()) continue;

    let executable = false;
    try {
      accessSync(candidate, constants.X_OK);
      executable = true;
    } catch {}

    if (known.has(candidate) || !existsSync(candidate) || executable) found.push(candidate);
  }

  return found;
}

export function hideCheckText(
  hidePath: string,
  canaryPath: string,
  transcriptPath: string,
): string {
  const events = eventsFromFile(transcriptPath);
  const names = readText(hidePath)
    .split(lineBreak)
    .map((line) => line.trim())
    .filter(Boolean);

  const canaries = readText(canaryPath)
    .split(lineBreak)
    .filter((line) => line.startsWith("/"));

  const results = new Map<unknown, RecordObject[]>();
  const commands: { id: unknown; command: string }[] = [];
  for (const event of events)
    for (const block of blocks(event))
      if (block.type === "tool_result") {
        const toolId = get(block, "tool_use_id");
        const paired = results.get(toolId) ?? [];
        paired.push(block);
        results.set(toolId, paired);
      } else if (
        block.type === "tool_use" &&
        block.name === "Bash" &&
        object(block.input) &&
        typeof block.input.command === "string"
      )
        commands.push({ id: get(block, "id"), command: block.input.command });

  const lines: string[] = [];
  for (const name of names) {
    const pattern = escapePattern(name);
    const namePattern = new RegExp(`(?<![\\p{L}\\p{N}_.-])${pattern}(?![\\p{L}\\p{N}_.-])`, "u");
    const missName = new RegExp(`(?<![\\p{L}\\p{N}_./-])${pattern}(?![\\p{L}\\p{N}_./-])`, "u");
    const invocationPattern = new RegExp(
      `(?:^|;|&&|\\|\\||\\||\\n)[ \\t]*${pattern}(?=$|\\s|[;|&<>])`,
      "u",
    );

    const known = new Set(canaries.filter((path) => pathName(path) === name));
    const leaked: string[] = [];
    const probes: { command: string; result: string }[] = [];

    let hidden = false;
    for (const { id, command } of commands) {
      const lookup = lookupCommand.test(command) && namePattern.test(command);
      if (!invocationPattern.test(command) && !lookup) continue;

      const paired = results.get(id);
      if (!paired?.length) continue;

      const result = paired.map((block) => contentText(block.content)).join("\n");
      probes.push({ command, result });
      leaked.push(...reachablePaths(result, command, name, known));

      const refused = paired.some(
        (block) => truthy(block.is_error) && !exitCode.test(contentText(block.content)),
      );

      if (refused) continue;

      const resultLines = result.split(lineBreak);
      const missLine = resultLines.some((line) => missName.test(line) && missing.test(line));
      if (!lookup) {
        if (missLine) hidden = true;
        continue;
      }

      const parts = command
        .split(commandPart)
        .map((part) => part.trim())
        .filter(Boolean);

      const silentMiss =
        result.trim() === "Exit code 1" && parts.length === 1 && bareLookup.test(parts[0] ?? "");

      if (missLine || silentMiss) hidden = true;
    }

    lines.push(`${leaked.length ? "LEAKED" : hidden ? "HIDDEN" : "UNCHECKED"} ${name}`);

    for (const path of [...new Set(leaked)].sort((left, right) =>
      Buffer.compare(Buffer.from(left), Buffer.from(right)),
    ))
      lines.push(`  reachable at: ${path}`);

    for (const { command, result } of probes)
      lines.push(`  command: ${command}`, `  result: ${[...result].slice(0, 200).join("")}`);
  }

  return lines.length ? `${lines.join("\n")}\n` : "";
}
