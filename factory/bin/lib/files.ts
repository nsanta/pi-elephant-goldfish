/** Small markdown file readers shared by the factory scripts. */
import { existsSync, readFileSync } from "node:fs";
import { escapeRe } from "./format.ts";
import { splitlines } from "./text.ts";

export function firstLine(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n")[0].trim() : null;
}

/** KEY: value lines at the top of an agent's file, up to the first blank line. */
export function header(path: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of splitlines(readFileSync(path, "utf8"))) {
    if (!line.trim()) break;
    const at = line.indexOf(":");
    const key = at === -1 ? line : line.slice(0, at);
    const value = at === -1 ? "" : line.slice(at + 1);
    fields[key.trim().toUpperCase()] = value.trim();
  }
  return fields;
}

/** Body of a `## heading` section, or null. Python's `\Z` is `(?![\s\S])` here. */
export function section(path: string, heading: string): string | null {
  const m = new RegExp(`^## ${escapeRe(heading)}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(
    readFileSync(path, "utf8"),
  );
  return m ? m[1].trim() : null;
}
