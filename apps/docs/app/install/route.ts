import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const dynamic = "force-static";

export async function GET() {
  const script = await readFile(join(process.cwd(), "app/install/install.sh"), "utf8");
  return new Response(script, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
