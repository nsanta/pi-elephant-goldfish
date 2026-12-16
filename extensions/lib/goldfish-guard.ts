/**
 * Tool-call guard for Goldfish reviewer children. Loaded into each child with
 * `-e` by `egm_goldfish` (never by the parent: the package's `pi.extensions`
 * patterns match only `extensions/*.ts`), with the cap in the
 * `--egm-goldfish-max-tool-calls` flag this module registers.
 *
 * It registers no tool, command, shortcut, provider or other handler, so it
 * can neither widen the child's tools nor make EGM tools available in it.
 * After each handled call it writes one marker line to stderr, which the
 * parent reads for the reviewer's call count; it never writes to stdout,
 * because the child's stdout is its findings.
 *
 * Host packages are imported as types only, so the unit tests can drive the
 * default export with a fake extension API object.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GUARD_CAP_FLAG, formatMarker } from "./goldfish-args.ts";

const BLOCK_REASON = [
  "Your tool-call budget is used up: no further tool call will run.",
  "Write your final message now, in the required findings format (Severity, Scope, Description and Rationale blocks),",
  "based only on what you have already read. If you found nothing, reply with exactly: No findings.",
].join(" ");

export default function goldfishGuard(pi: ExtensionAPI): void {
  let cap: number | null | undefined;
  let executed = 0;

  pi.registerFlag(GUARD_CAP_FLAG, {
    type: "string",
    description: "Tool-call cap per Goldfish reviewer",
  });

  pi.on("tool_call", () => {
    // Read the cap once, the first time a call arrives (flags are set after loading).
    if (cap === undefined) {
      const raw = pi.getFlag(GUARD_CAP_FLAG);
      const value = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
      cap = Number.isInteger(value) && value >= 1 ? value : null;
    }
    if (cap !== null && executed >= cap) {
      // Refused: not counted.
      process.stderr.write(formatMarker(executed, true) + "\n");
      return { block: true, reason: BLOCK_REASON };
    }
    executed += 1;
    process.stderr.write(formatMarker(executed, cap !== null && executed >= cap) + "\n");
    return undefined;
  });
}
