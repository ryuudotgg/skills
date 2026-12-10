import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scripts = new Map<string, string>();
// macOS vets a new executable the first time it runs, about 40 ms each, and a link to one that already ran skips that.
export function sharedScript(text: string): string {
  const known = scripts.get(text);
  if (known) return known;

  const directory = mkdtempSync(join(process.env.PLANS_SCRATCH ?? tmpdir(), "renga-script-"));
  const path = join(directory, "script");
  writeFileSync(path, text, { mode: 0o555 });
  scripts.set(text, path);

  return path;
}

export function linkScript(path: string, text: string): void {
  rmSync(path, { force: true });
  symlinkSync(sharedScript(text), path);
}
