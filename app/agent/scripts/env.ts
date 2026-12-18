import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Load the workspace's private .studio/.env.local (wallet password etc.) the way `bag dev` does. */
export function loadStudioEnv(): void {
  const file = resolve(process.cwd(), "../../.studio/.env.local");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || process.env[m[1]!] !== undefined) continue;
    process.env[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
}
