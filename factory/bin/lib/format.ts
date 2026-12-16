/** Formatting helpers shared by the factory scripts (HTML escaping, money, timestamps, elapsed time). */
import type { Job } from "./config.ts";

/** re.escape: quote every regular-expression metacharacter. */
export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** html.escape(s, quote=True). */
export function esc(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

/** `f"{x:.2f}"`. */
export const money = (x: number) => Number(x).toFixed(2);

export function now(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function elapsed(job: Job): string {
  const start = new Date(job.started);
  const end = job.ended ? new Date(job.ended) : new Date();
  const minutes = Math.floor((end.getTime() - start.getTime()) / 60000);
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`
    : `${minutes}m`;
}
