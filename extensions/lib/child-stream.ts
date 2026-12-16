/**
 * Bounded capture helpers shared by the child-process runners in `goldfish.ts`
 * and `worker-run.ts`. A child must not be able to grow the parent's memory
 * without limit or corrupt multi-byte UTF-8 across stream chunks.
 *
 * Pure module: imports nothing, so it is testable without the host runtime.
 */

/** Maximum characters of stdout retained from one child (findings/JSON). */
export const MAX_CHILD_STDOUT_CHARS = 4_000_000;
/** Maximum characters of stderr retained before slicing the tail (diagnostics). */
export const MAX_CHILD_STDERR_CHARS = 64_000;

/** Append `chunk` to `current` without exceeding `limit` characters. */
export function appendCapped(current: string, chunk: string, limit: number): string {
  if (current.length >= limit) return current;
  return current + chunk.slice(0, limit - current.length);
}

/** Append `chunk` keeping only the last `limit` characters. */
export function appendTailCapped(current: string, chunk: string, limit: number): string {
  return (current + chunk).slice(-limit);
}
