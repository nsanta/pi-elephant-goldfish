/** Process and GitHub CLI helpers shared by the factory scripts. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { MARKER, REPO } from "./config.ts";

export class Refused extends Error {}

export function die(msg: string): never {
  console.error(`job: ${msg}`);
  process.exit(1);
}

export interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** subprocess.run(cmd, capture_output=True, text=True): the output normalised to \n as Python's text mode does. */
export function run(cmd: string[], cwd: string = REPO, check = true): Result {
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    input: "",
  });
  const out: Result = {
    status: res.status,
    stdout: (res.stdout ?? "").replace(/\r\n?/g, "\n"),
    stderr: (res.stderr ?? "").replace(/\r\n?/g, "\n"),
  };
  if (check && res.status !== 0) {
    throw new Refused(
      `\`${cmd.join(" ")}\` failed: ${(res.stderr || res.stdout || (res.error ? String(res.error.message) : "")).trim()}`,
    );
  }
  return out;
}

export function gh(...args: string[]): string {
  return run(["gh", ...args]).stdout;
}

export function ghJson(...args: string[]): any {
  return JSON.parse(gh(...args));
}

let _operator: string | null = null;

/** The GitHub user running the factory. Its comments carry MARKER. */
export function operator(): string {
  if (_operator === null) _operator = gh("api", "user", "--jq", ".login").trim();
  return _operator;
}

/** sys.stdin.read(): the feedback or rejection body; empty when nothing is piped in. */
export function stdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export function comment(kind: string, number: number, body: string): void {
  gh(kind, "comment", String(number), "--body", `${MARKER}\n${body}`);
}

export function label(
  kind: string,
  number: number,
  add: string | null = null,
  remove: string | null = null,
): void {
  const args = [kind, "edit", String(number)];
  if (add) args.push("--add-label", add);
  if (remove) args.push("--remove-label", remove);
  gh(...args);
}
