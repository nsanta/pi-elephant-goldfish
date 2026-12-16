/**
 * `egm_bootstrap` — recursive EGM documentation generation (Pi port).
 *
 * Ports the upstream egm-bootstrap root-orchestrator flow into deterministic
 * extension code. Pure discovery, pruning, partitioning, validation, roll-up
 * and verification logic lives in bootstrap-core.ts; this module holds the
 * worker/root prompts, child orchestration, safety gate and tool registration.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile as writeFileAsync } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextAvailableReportPath, resolveArtifactPath } from "./artifact-dir.ts";
import {
  type SubtreeEntry,
  PLACEHOLDER_SUMMARY,
  assignPartitionDirs,
  detectVerificationCommand,
  discoverTree,
  extractJson,
  intermediateDirs,
  normalizeRelPath,
  parentOf,
  partitionTree,
  pruneTree,
  renderIntermediateBlueprint,
  validateSubtreeIndex,
  verifyContractFiles,
} from "./bootstrap-core.ts";
import { PACKAGE_ROOT } from "./paths.ts";
import {
  PI_UNAVAILABLE_GUIDANCE,
  findPiBinary,
  getBootstrapMaxConcurrent,
  getBootstrapTimeoutMs,
  runPool,
  runWorkerChild,
} from "./worker-run.ts";

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

const RETRY_SUFFIX =
  "\n\nIMPORTANT: Your previous reply was not valid JSON. Your FINAL message must be ONLY the JSON object, no prose, no code fences.";

const BootstrapParams = Type.Object({
  path: Type.String({
    description:
      "The target root directory to bootstrap (absolute, or relative to the workspace root).",
  }),
  targetFilename: Type.Optional(
    Type.String({
      description: 'Contract filename to generate or correct (default "README.md").',
    }),
  ),
  approved: Type.Optional(
    Type.Boolean({
      description:
        "Set true only when re-calling after the user explicitly approved full-tree bootstrapping at the safety gate.",
    }),
  ),
});

function buildWorkerPrompt(options: {
  partitionDisplay: string;
  assignedDirs: { path: string; files: string[] }[];
  targetFilename: string;
  verificationCommand: string;
}): string {
  return [
    "You are an EGM bootstrap sub-orchestrator worker. " +
      `First read your orchestrator persona at ${path.join(PACKAGE_ROOT, "agents", "bootstrap_orchestrator.md")} ` +
      `and the skill instructions at ${path.join(PACKAGE_ROOT, "skills", "egm-bootstrap", "SKILL.md")} — ` +
      "follow Step 4 (Sub-Orchestrator Worker Flow) including the scout steps run INLINE (you cannot spawn subagents: read files yourself, " +
      "honor the 50000-byte/300-line caps, the file priority order, and test-file filtering), " +
      `the Correction & Modification Policy for existing ${options.targetFilename} files, ` +
      "the Parent Context Propagation heuristics, and the Templates section. " +
      `Process the subtree ${options.partitionDisplay} bottom-up (deepest first), writing or correcting ${options.targetFilename} in every processed ` +
      "directory using your write/edit tools. Relative links only to files that will exist; link existing non-contract assets directly. " +
      `Discovery data from the orchestrator: pruned directory list ${JSON.stringify(options.assignedDirs)}; ` +
      `verification command ${options.verificationCommand}. ` +
      "When done, your FINAL message must be ONLY a JSON object matching " +
      `${path.join(PACKAGE_ROOT, "skills", "egm-bootstrap", "references", "worker-return.schema.json")} ` +
      "with subtree_index entries (path, summary, interface, invariants, side_effects) for every processed directory.",
  ].join("\n");
}

function buildRootCompilerPrompt(options: {
  targetRoot: string;
  targetFilename: string;
  verificationCommand: string;
  payload: SubtreeEntry[];
}): string {
  return [
    "You are an EGM bootstrap root compiler. " +
      `First read the orchestrator persona at ${path.join(PACKAGE_ROOT, "agents", "bootstrap_orchestrator.md")} ` +
      `and the skill instructions at ${path.join(PACKAGE_ROOT, "skills", "egm-bootstrap", "SKILL.md")} — ` +
      "apply the Templates section (Repository Root Blueprint template) and the Correction & Modification Policy: " +
      `if ${path.join(options.targetRoot, options.targetFilename)} already exists, read it first and preserve its existing title, metadata, ` +
      "and architectural overview at the top while correcting the rest to be EGM compliant. " +
      "Classify the root directory as a Repository Blueprint (Hay). " +
      `Here are the merged worker payloads (JSON): ${JSON.stringify({ subtree_index: options.payload.map(({ intermediate: _intermediate, ...rest }) => ({ ...rest })) })}. ` +
      "Roll up the top-level subdirectory boundaries; use relative links only to contract files that actually exist on disk. " +
      `Verification command: ${options.verificationCommand}. ` +
      `Write ${path.join(options.targetRoot, options.targetFilename)} with your write/edit tools. ` +
      'When done, your FINAL message must be ONLY the JSON object {"root_written": true, "path": "..."} — no prose, no code fences.',
  ].join("\n");
}

function rootReturnOk(parsed: unknown): boolean {
  return (
    typeof parsed === "object" &&
    parsed !== null &&
    (parsed as Record<string, unknown>).root_written === true
  );
}

/**
 * Register the `egm_bootstrap` tool: discovery, safety gate, partitioning,
 * parallel read-write worker children with one JSON-return retry each,
 * deterministic intermediate blueprints, one root-compiler child, and the
 * mandatory final verification pass with an artifact-dir report.
 */
export function registerBootstrapTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "egm_bootstrap",
    label: "EGM Bootstrap",
    description:
      "Recursively bootstrap EGM contract READMEs across a directory subtree: BFS discovery, the >15-directory safety gate, bottom-up pruning, adaptive partitioning, parallel read-write worker subprocesses, JSON return validation, intermediate/root roll-up, and a mandatory final verification pass. Returns the report path, written-file count, and verification violations. Asks for explicit user approval through egm_ask before bootstrapping more than 15 directories.",
    parameters: BootstrapParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const workspaceRoot = ctx.cwd;
      const piBinary = findPiBinary();
      if (!piBinary) {
        throw new Error(PI_UNAVAILABLE_GUIDANCE);
      }
      signal?.throwIfAborted();

      const targetRoot = path.isAbsolute(params.path)
        ? path.resolve(params.path)
        : path.resolve(workspaceRoot, params.path);
      const targetFilename = params.targetFilename ?? "README.md";

      // Step 2: discovery + bottom-up pruning (pure functions).
      const discovered = discoverTree(targetRoot);
      const pruned = pruneTree(discovered);

      // Safety gate (CRITICAL): >15 pruned directories needs explicit approval.
      if (pruned.length > 15 && params.approved !== true) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `SAFETY GATE: ${pruned.length} directories exceed the 15-directory limit. ` +
                "Ask the user for approval using the egm_ask tool with question " +
                '"The target directory tree contains more than 15 subdirectories. This is a large execution scope. Do you want to proceed with full-tree bootstrapping?" ' +
                'and options ["Yes, proceed with full tree bootstrapping", "No, abort execution"]; ' +
                "then re-call egm_bootstrap with approved:true (or stop if declined).",
            },
          ],
          details: { gate: true, directoryCount: pruned.length },
        };
      }

      const verificationCommand = detectVerificationCommand(targetRoot, discovered.manifests);
      const partitions = partitionTree(pruned);
      const assignments = assignPartitionDirs(partitions, pruned);
      const timeoutMs = getBootstrapTimeoutMs();
      const concurrency = getBootstrapMaxConcurrent();

      // Step 3/4: one worker child per partition (root-acts-as-worker included).
      const outcomes = await runPool(
        partitions,
        concurrency,
        async (partition, poolSignal) => {
          const assignedDirs = (assignments.get(partition) ?? []).map((dir) => ({
            path: dir,
            files: (discovered.dirs.get(dir) ?? []).slice(0, 20),
          }));
          const prompt = buildWorkerPrompt({
            partitionDisplay: partition === "" ? "." : partition,
            assignedDirs,
            targetFilename,
            verificationCommand,
          });

          let attempts = 0;
          let child = await runWorkerChild(prompt, targetRoot, timeoutMs, poolSignal);
          attempts++;
          let parsed = extractJson(child.stdout);
          let check =
            parsed !== undefined
              ? validateSubtreeIndex(parsed)
              : { ok: false, errors: ["no JSON object found in worker output"] };
          if (child.status === "ok" && check.ok) {
            return {
              partition,
              status: "ok" as const,
              attempts,
              childStatus: child.status,
              entries: buildEntries(parsed, targetRoot),
              errors: [],
              stderrTail: child.stderrTail,
            };
          }

          // Upstream fault tolerance: exactly one JSON-shape retry.
          child = await runWorkerChild(prompt + RETRY_SUFFIX, targetRoot, timeoutMs, poolSignal);
          attempts++;
          parsed = extractJson(child.stdout);
          check =
            parsed !== undefined
              ? validateSubtreeIndex(parsed)
              : { ok: false, errors: ["no JSON object found in worker output"] };
          if (child.status === "ok" && check.ok) {
            return {
              partition,
              status: "ok" as const,
              attempts,
              childStatus: child.status,
              entries: buildEntries(parsed, targetRoot),
              errors: [],
              stderrTail: child.stderrTail,
            };
          }
          return {
            partition,
            status: "failed" as const,
            attempts,
            childStatus: child.status,
            entries: [],
            errors: check.errors.slice(0, 5),
            stderrTail: child.stderrTail,
            errorMessage: child.errorMessage,
          };
        },
        signal,
      );
      signal?.throwIfAborted();

      // Merge payloads; placeholders for failed partitions (upstream tolerance).
      const entries = new Map<string, SubtreeEntry>();
      for (const outcome of outcomes) {
        for (const entry of outcome.entries) entries.set(entry.path, entry);
      }
      for (const outcome of outcomes) {
        if (outcome.status !== "failed") continue;
        for (const dir of assignments.get(outcome.partition) ?? []) {
          if (!entries.has(dir)) {
            entries.set(dir, {
              path: dir,
              summary: PLACEHOLDER_SUMMARY,
              interface: ["(Details pending/documentation failed)"],
              invariants: [],
              side_effects: [],
              intermediate: false,
            });
          }
        }
      }

      // Step 5 pass 2: deterministic intermediate blueprints, bottom-up.
      const intermediates = intermediateDirs(pruned, partitions).sort(
        (a, b) => b.split("/").length - a.split("/").length,
      );
      const orchestratorWritten: string[] = [];
      for (const dir of intermediates) {
        const children = pruned.filter((d) => parentOf(d) === dir);
        const markdown = renderIntermediateBlueprint(
          dir,
          children,
          entries,
          targetFilename,
          targetRoot,
        );
        await mkdir(path.join(targetRoot, dir), { recursive: true });
        await writeFileAsync(path.join(targetRoot, dir, targetFilename), markdown, "utf8");
        orchestratorWritten.push(dir);
        entries.set(dir, {
          path: dir,
          summary: `Intermediate blueprint rolling up ${children.length} documented subdirectories.`,
          interface: [],
          invariants: [],
          side_effects: [],
          intermediate: true,
        });
      }

      // Step 5 pass 3: one root-compiler child (retry once, continue on failure).
      let rootStatus: "ok" | "failed" = "failed";
      let rootAttempts = 0;
      let rootError: string | undefined;
      const rootPrompt = buildRootCompilerPrompt({
        targetRoot,
        targetFilename,
        verificationCommand,
        payload: [...entries.values()],
      });
      let rootChild = await runWorkerChild(rootPrompt, targetRoot, timeoutMs, signal);
      rootAttempts++;
      let rootParsed = extractJson(rootChild.stdout);
      if (!(rootChild.status === "ok" && rootReturnOk(rootParsed))) {
        rootChild = await runWorkerChild(rootPrompt + RETRY_SUFFIX, targetRoot, timeoutMs, signal);
        rootAttempts++;
        rootParsed = extractJson(rootChild.stdout);
      }
      if (rootChild.status === "ok" && rootReturnOk(rootParsed)) {
        rootStatus = "ok";
      } else {
        rootError =
          rootChild.errorMessage ??
          (rootParsed === undefined
            ? "root compiler returned no JSON object"
            : 'root compiler returned unexpected JSON (expected {"root_written": true})');
      }

      // Step 5 pass 4: mandatory deterministic final verification.
      const contractDirs = new Set<string>(entries.keys());
      if (rootStatus === "ok") contractDirs.add("");
      const contractFiles = [...contractDirs]
        .map((dir) => path.join(targetRoot, dir, targetFilename))
        .filter((file) => existsSync(file));
      const violations = verifyContractFiles(
        contractFiles,
        targetRoot,
        discovered,
        verificationCommand,
      );

      // Artifact report (artifact-first: result carries path + summary only).
      // Structured layout files it under <artifact-dir>/egm/bootstrap/; flat
      // mode keeps the legacy <artifact-dir>/bootstrap_report.md. Unique naming
      // and the mutation queue keep repeated/parallel runs from clobbering one.
      const reportTarget = resolveArtifactPath(workspaceRoot, {
        name: "bootstrap_report.md",
        kind: "bootstrap",
      });
      const failedWorkers = outcomes.filter((o) => o.status === "failed");
      const reportLines: string[] = [];
      reportLines.push("# EGM Bootstrap Report");
      reportLines.push("");
      reportLines.push(`- Target: ${targetRoot}`);
      reportLines.push(`- Date: ${new Date().toISOString()}`);
      reportLines.push(`- Contract filename: ${targetFilename}`);
      reportLines.push(
        `- Directories discovered: ${discovered.dirs.size - 1}; pruned: ${pruned.length}`,
      );
      reportLines.push(`- Verification command: ${verificationCommand}`);
      reportLines.push(`- Partitions: ${partitions.map((p) => (p === "" ? "." : p)).join(", ")}`);
      reportLines.push(
        `- Files written/corrected: ${contractFiles.length} across ${contractDirs.size} directories`,
      );
      reportLines.push("");
      reportLines.push("## Workers");
      reportLines.push("");
      for (const outcome of outcomes) {
        reportLines.push(
          `- ${outcome.partition === "" ? "." : outcome.partition}: ${outcome.status} after ${outcome.attempts} attempt(s) (child: ${outcome.childStatus}); ${outcome.entries.length} entries`,
        );
        if (outcome.errors.length > 0)
          reportLines.push(`  - validation errors: ${outcome.errors.join("; ")}`);
        if (outcome.errorMessage) reportLines.push(`  - error: ${outcome.errorMessage}`);
        if (outcome.stderrTail)
          reportLines.push(`  - stderr tail: ${outcome.stderrTail.replace(/\s+/g, " ")}`);
      }
      reportLines.push(
        `- Root compiler: ${rootStatus} after ${rootAttempts} attempt(s)${rootError ? ` — ${rootError}` : ""}`,
      );
      reportLines.push(
        `- Intermediate blueprints written by orchestrator: ${orchestratorWritten.length > 0 ? orchestratorWritten.join(", ") : "none"}`,
      );
      reportLines.push("");
      reportLines.push("## Verification Violations");
      reportLines.push("");
      if (violations.length === 0) {
        reportLines.push("None.");
      } else {
        for (const violation of violations) reportLines.push(`- ${violation}`);
      }
      reportLines.push("");
      const reportPath = await withFileMutationQueue(reportTarget, async () => {
        const unique = nextAvailableReportPath(
          path.dirname(reportTarget),
          path.basename(reportTarget),
        );
        await writeFileAsync(unique, reportLines.join("\n"), "utf8");
        return unique;
      });

      const contentLines = [
        `Bootstrap complete: ${contractFiles.length} contract files written/corrected in ${contractDirs.size} directories; verification: ${violations.length} violations (report: ${reportPath})`,
      ];
      for (const violation of violations.slice(0, 5)) contentLines.push(`- ${violation}`);
      if (failedWorkers.length > 0) {
        contentLines.push(
          `Workers failed (placeholder entries inserted): ${failedWorkers.map((o) => o.partition).join(", ")}`,
        );
      }
      if (rootStatus === "failed") contentLines.push(`Root blueprint failed: ${rootError}`);

      return {
        content: [{ type: "text" as const, text: contentLines.join("\n") }],
        details: {
          reportPath,
          filesWritten: contractFiles.length,
          violations,
        },
      };
    },
  });
}

/** Normalize + validate-checked worker payload entries into SubtreeEntry values. */
function buildEntries(parsed: unknown, targetRoot: string): SubtreeEntry[] {
  const out: SubtreeEntry[] = [];
  const index = (parsed as { subtree_index?: unknown[] }).subtree_index ?? [];
  for (const raw of index as Record<string, unknown>[]) {
    const rel = normalizeRelPath(String(raw.path), targetRoot);
    if (rel === null) continue;
    const strings = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
    out.push({
      path: rel,
      summary: String(raw.summary),
      interface: strings(raw.interface),
      invariants: strings(raw.invariants),
      side_effects: strings(raw.side_effects),
      intermediate: false,
    });
  }
  return out;
}
