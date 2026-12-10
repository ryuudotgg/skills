import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "../shell.ts";

export const heldSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const xdg = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;
export function restoreOperator(operator: NodeJS.ProcessEnv): string {
  const home = operator.HOME ? `export HOME=${shellQuote(operator.HOME)}\n` : "";
  return (
    home +
    xdg
      .map((name) =>
        operator[name] ? `export ${name}=${shellQuote(operator[name])}\n` : `unset ${name}\n`,
      )
      .join("")
  );
}

export function leadHome(out: string, operator: NodeJS.ProcessEnv): string {
  const home = join(out, "home");
  mkdirSync(home);

  // A login bash reads its profile from HOME before any startup file can hand the operator's HOME back.
  if (operator.HOME)
    writeFileSync(
      join(home, ".bash_profile"),
      `${restoreOperator(operator)}for file in .bash_profile .bash_login .profile; do\n  if [ -f "$HOME/$file" ]; then . "$HOME/$file"; break; fi\ndone\n`,
    );

  return home;
}
