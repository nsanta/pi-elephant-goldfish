// The dashboard's server: the React dashboard's bundle under factory/dashboard/
// at / (with /job/* and /runs/* falling back to it), the files under factory/ over
// HTTP, and the three listings the page needs as JSON — the job folders, the run
// summaries and one job's markdown files — where `python -m http.server` used to
// serve an HTML index the page scraped.
//
// Usage:
//   dashboard [--port <n>]   serve factory/ at http://127.0.0.1:<port>/ (default 8000;
//                            0 picks a free port); prints the dashboard URL once listening
//
// Any static server can serve the bundle's files; only the listings and the SPA
// fallback need this one. The old dashboard.html is served at /dashboard.html while
// factory/ still holds it, and redirected to / once /factory-install removed it.
// Run by Node directly (type stripping); `dashboard` beside this file is the launcher.

import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FACTORY = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const JOBS = join(FACTORY, "jobs");
/** The React dashboard's entry, as /factory-install copies the bundle; the old page beside it. */
const BUNDLE_DIR = join(FACTORY, "dashboard");
const BUNDLE = join(BUNDLE_DIR, "index.html");
const OLD_PAGE = join(FACTORY, "dashboard.html");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".log": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const USAGE = `Usage:
  dashboard [--port <n>]   serve factory/ at http://127.0.0.1:<port>/ (default 8000;
                            0 picks a free port); prints the dashboard URL once listening`;

function die(msg: string): never {
  console.error(`dashboard: ${msg}`);
  process.exit(2);
}

/** Every `.md` under `dir`, as posix paths relative to it, sorted. */
function markdownFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...markdownFiles(path, `${prefix}${name}/`));
    else if (name.endsWith(".md")) out.push(`${prefix}${name}`);
  }
  return out;
}

/** Folders with a job.json, sorted; `_runs` and anything else without one is not a job. */
function jobIds(): string[] {
  if (!existsSync(JOBS)) return [];
  return readdirSync(JOBS).sort().filter((name) => !name.startsWith("_") && existsSync(join(JOBS, name, "job.json")));
}

/** The run summaries in jobs/_runs/, newest first. */
function runSummaries(): string[] {
  const dir = join(JOBS, "_runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^run-\d{8}T\d{6}Z\.html$/.test(name))
    .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1))
    .map((r) => r.name);
}

function json(res: import("node:http").ServerResponse, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(200, { "Content-Type": TYPES[".json"], "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
  res.end(text);
}

function notFound(res: import("node:http").ServerResponse, what: string): void {
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(`no ${what} here\n`);
}

/** Only serve requests addressed to the loopback host this server binds. */
function allowedHost(header: string | undefined): boolean {
  const host = (header ?? "").trim().toLowerCase();
  if (!host) return false;
  const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

/** Resolve `target` to a real file inside factory/, refusing symlinks that escape it. */
function confinedFile(target: string): string | null {
  try {
    const root = realpathSync(FACTORY);
    const real = realpathSync(target);
    const rel = relative(root, real);
    if (!rel || rel.startsWith("..") || resolve(root, rel) !== real) return null;
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

/** A file's bytes, with its type; the method's HEAD leaves the body out. */
function sendFile(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, target: string): void {
  const file = confinedFile(target);
  if (file === null) {
    notFound(res, "such file");
    return;
  }
  const body = readFileSync(file);
  res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Content-Length": body.length, "X-Content-Type-Options": "nosniff" });
  res.end(req.method === "HEAD" ? undefined : body);
}

function serve(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    res.end();
    return;
  }
  if (!allowedHost(req.headers.host)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("forbidden host\n");
    return;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
  } catch {
    return notFound(res, "such path");
  }
  if (pathname.includes("\0")) return notFound(res, "such path");
  // The three listings the page reads, in place of the indexes it scraped.
  if (pathname === "/jobs/") return json(res, { jobs: jobIds() });
  if (pathname === "/jobs/_runs/") return json(res, { runs: runSummaries() });
  const job = /^\/jobs\/([0-9a-z][0-9a-z-]*)\/$/.exec(pathname);
  if (job) {
    const dir = join(JOBS, job[1]);
    if (!existsSync(dir)) return notFound(res, "such job");
    return json(res, { files: markdownFiles(dir) });
  }
  // The bundle's entry at /, and as a fixed fallback for the app's own routes (/job/<id>, and
  // /runs/<id> when phase 2 adds it): the request path is never resolved into a file.
  if (pathname === "/" || pathname === "/job" || pathname.startsWith("/job/") || pathname === "/runs" || pathname.startsWith("/runs/")) {
    return sendFile(req, res, BUNDLE);
  }
  // The bundle's assets, at /assets/ as its index.html names them (root-relative on the site):
  // its own hashed files and fonts, resolved under factory/dashboard/ and nowhere else.
  if (pathname.startsWith("/assets/")) {
    const asset = resolve(BUNDLE_DIR, `.${pathname}`);
    if (!asset.startsWith(BUNDLE_DIR + "/")) return notFound(res, "such file");
    return sendFile(req, res, asset);
  }
  // The old page, while factory/ still holds it; else on to the board, with a redirect phase 3 can settle.
  if (pathname === "/dashboard.html") {
    if (!existsSync(OLD_PAGE)) {
      res.writeHead(302, { Location: "/" });
      res.end();
      return;
    }
    return sendFile(req, res, OLD_PAGE);
  }
  const target = resolve(FACTORY, `.${pathname}`);
  if (!target.startsWith(FACTORY + "/")) return notFound(res, "such file");
  sendFile(req, res, target);
}

function main(argv: string[]): void {
  let port = 8000;
  if (argv.length === 2 && (argv[0] === "--port" || argv[0].startsWith("--port="))) {
    const value = argv[0].startsWith("--port=") ? argv[0].slice(7) : argv[1];
    if (!/^\d+$/.test(value)) die(USAGE);
    port = Number(value);
  } else if (argv.length !== 0) {
    die(USAGE);
  }
  const server = createServer(serve);
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    const actual = typeof address === "object" && address ? address.port : port;
    console.log(`http://127.0.0.1:${actual}/`);
  });
}

main(process.argv.slice(2));
