import { resolve } from "node:path";
import { workingCopyKey } from "../plans/copies.ts";
import { plansDir } from "../plans/paths.ts";
import { parsePayload } from "./payload.ts";

export async function recordPlanEdits(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    const root = resolve(plansDir(env));
    const keys = new Set<string>();
    for (const path of parsePayload(payload).paths) {
      try {
        const key = workingCopyKey(root, resolve(path));
        if (key) keys.add(key);
      } catch {}
    }

    if (keys.size === 0) return;

    const { recordCopies } = await import("./plan-edits-store.ts");
    recordCopies(root, [...keys]);
  } catch {}
}
