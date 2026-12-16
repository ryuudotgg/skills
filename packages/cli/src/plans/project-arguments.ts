import { projectKey } from "./folders.ts";

export function projectArguments(
  root: string,
  command: readonly string[],
  args: readonly string[],
): readonly string[] {
  const [area, verb] = command;
  const values = [...args];

  const resolve = (index: number) => {
    const value = values[index];
    if (value && !value.startsWith("-")) values[index] = projectKey(root, value);
  };

  const reference = (value: string) =>
    value.replace(/^([^/#,\s]+)(?=[/#]\d+$)/u, (project) => projectKey(root, project));

  const references = (index: number) => {
    const value = values[index];
    if (value)
      values[index] = value
        .split(",")
        .map((part) => part.replace(part.trim(), () => reference(part.trim())))
        .join(",");
  };

  const flag = (name: string, ref = false) => {
    for (let index = 0; index < args.length; index++)
      if (args[index] === name) (ref ? references : resolve)(++index);
  };

  if (area === "plans" && verb === "add") {
    const flagAt = args.indexOf("--resolves");
    const positions = args
      .map((_, index) => index)
      .filter((index) => flagAt < 0 || (index !== flagAt && index !== flagAt + 1));

    resolve(positions[0] ?? -1);
    references(positions[4] ?? -1);
    flag("--resolves", true);
  } else if (
    area === "plans" &&
    ![
      "chain",
      "rename",
      "frontier",
      "import",
      "show",
      "close",
      "history",
      "checkout",
      "pin",
    ].includes(verb ?? "")
  )
    resolve(args.findIndex((arg) => !arg.startsWith("-")));
  else if (area === "brief" || area === "reap") resolve(0);
  else if (area === "issues" && verb === "file") {
    let index = 0;
    while (["--body", "--from", "--blocks"].includes(args[index] ?? "")) index += 2;
    resolve(index);
    flag("--from", true);
    flag("--blocks", true);
  } else if (area === "issues" && verb === "list") resolve(args[0] === "--all" ? 1 : 0);
  else if (area === "issues") references(0);
  else if (area === "sessions" && verb === "list") {
    resolve(args[0] === "--plan" ? 2 : 0);
    flag("--plan", true);
  } else if (area === "sessions" && verb === "policy") resolve(0);
  else if (area === "recall" || (area === "sessions" && verb === "restore")) flag("--project");
  else if (area === "fix-round" || area === "restack-layer") flag("-P");

  return values;
}
