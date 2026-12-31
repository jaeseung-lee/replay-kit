import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { isBot } from "./bots.ts";
import { BadRequest, isCurrent, PAGE_ID, readChunk, SESSION_ID } from "./chunk.ts";
import { allowsOrigin, checkConfig, type Project, type ReplayConfig } from "./config.ts";
import { REPORT_DATE, Reports } from "./reports.ts";
import { HEAVIEST_SESSION, Sessions } from "./sessions.ts";
import type { ReplayStore } from "./store.ts";

export { type BucketOptions, BucketStore } from "./bucket.ts";
export type { ReplayEvent } from "./chunk.ts";
export { checkConfig, type Project, type ReplayConfig } from "./config.ts";
export type { Moment, Problem, Report, Screen } from "./reports.ts";
export { Sessions, type SessionSummary } from "./sessions.ts";
export { FileStore, type ReplayStore, type StoredObject } from "./store.ts";

const MOST_BYTES_PER_REQUEST = 8 * 1024 * 1024;
const MOST_BYTES_PER_DAY = 2 * 1024 * 1024 * 1024;
const MOST_CHUNKS_PER_PAGE = 100_000;
// What even the smallest file takes on disk.
const LEAST_BYTES_PER_CHUNK = 4096;
const UPKEEP_AT_MOST_EVERY_MS = 60_000;

export interface ReplayServerOptions {
  config: ReplayConfig;
  store: ReplayStore;
  /** Reads and deletes sessions. At least 24 characters. */
  adminToken: string;
  /**
   * Reads the daily reports and nothing else, for whoever studies them. At
   * least 24 characters, and not the admin token.
   */
  reportToken?: string;
}

export interface ReplayServer {
  /** A plain Node server, not listening yet. */
  http: Server;
  /**
   * Files quiet sessions, deletes expired ones, and makes the report of a day
   * that is over. Run it every few minutes, or have something send
   * `POST /v1/upkeep`.
   */
  maintain(now?: number): Promise<void>;
}

export function createReplayServer(options: ReplayServerOptions): ReplayServer {
  const config = checkConfig(options.config);
  if (options.adminToken.length < 24)
    throw new Error("the admin token must be at least 24 characters");
  const adminToken = digest(options.adminToken);
  if (options.reportToken !== undefined && options.reportToken.length < 24)
    throw new Error("the report token must be at least 24 characters");
  if (options.reportToken === options.adminToken)
    throw new Error("the report token must not be the admin token");
  const reportToken = options.reportToken === undefined ? null : digest(options.reportToken);
  const sessions = new Sessions(options.store);
  const reports = new Reports(options.store, sessions, config.timeZone);
  const projects = new Map(config.projects.map((project) => [project.id, project]));
  const byKey = new Map(config.projects.map((project) => [project.key, project]));
  const viewer = viewerFiles();

  // Since the start of this process. Enough to stop a flood, not for billing.
  let today = "";
  const received = new Map<string, number>();
  const count = (name: string, bytes: number): number => {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== today) received.clear();
    today = day;
    const total = (received.get(name) ?? 0) + bytes;
    received.set(name, total);
    return total;
  };

  async function collect(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    const project = byKey.get(url.searchParams.get("key") ?? "");
    const { origin } = request.headers;
    if (!project || !allowsOrigin(project, origin))
      return reply(response, 403, "unknown project or origin");
    if (origin) response.setHeader("access-control-allow-origin", origin);
    response.setHeader("vary", "origin");
    const userAgent = String(request.headers["user-agent"] ?? "").slice(0, 300);
    // The recorder stops for the rest of the page when it is refused.
    if (isBot(userAgent)) return reply(response, 403, "bots are not recorded");

    const [session = "", page = "", number = ""] = url.pathname.split("/").slice(3);
    const seq = /^\d{1,6}$/.test(number) ? Number(number) : Infinity;
    if (
      !SESSION_ID.test(session) ||
      !PAGE_ID.test(page) ||
      !isCurrent(session, Date.now()) ||
      seq >= MOST_CHUNKS_PER_PAGE
    )
      return reply(response, 400, "bad address");

    const body = await readBody(request);
    if (!body) {
      response.setHeader("connection", "close");
      return reply(response, 413, "too large");
    }
    const { chunk, weight } = readChunk(body, Date.now());
    const bytes = Math.max(body.length, LEAST_BYTES_PER_CHUNK);
    if (
      count(project.id, bytes) > (project.maxBytesPerDay ?? MOST_BYTES_PER_DAY) ||
      count(`${project.id}/${session}`, weight) > HEAVIEST_SESSION
    )
      // Not 429: the recorder would keep the data and try again all day.
      return reply(response, 403, "over the limit");
    await sessions.addChunk(project.id, session, {
      ...chunk,
      page,
      seq,
      userAgent,
    });
    reply(response, 204);
  }

  async function read(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    const isToken = (known: Buffer | null) =>
      !!token && !!known && timingSafeEqual(digest(token), known);
    const isAdmin = isToken(adminToken);
    if (!isAdmin && !isToken(reportToken)) return reply(response, 401, "wrong token");
    const [, , , id, kind, name, ...rest] = url.pathname.split("/");
    if (id === undefined && request.method === "GET")
      return json(response, [...projects.keys()]);
    const project = projects.get(id ?? "");
    if (project && kind === "reports" && !rest.length && request.method === "GET") {
      if (name === undefined) return json(response, await reports.list(project.id));
      const report =
        REPORT_DATE.test(name) && (await reports.get(project.id, name, Date.now()));
      return report ? json(response, report) : reply(response, 404, "not found");
    }
    if (!isAdmin) return reply(response, 403, "this token reads reports only");
    if (!project || kind !== "sessions" || rest.length)
      return reply(response, 404, "not found");
    if (name === undefined && request.method === "GET")
      return json(response, await sessions.list(project.id));
    if (!SESSION_ID.test(name ?? "")) return reply(response, 404, "not found");
    if (request.method === "DELETE") {
      await sessions.delete(project.id, name!);
      await reports.forget(project.id, name!);
      return reply(response, 204);
    }
    const events = await sessions.events(project.id, name!);
    if (!events) return reply(response, 404, "not found");
    json(response, events);
  }

  let maintaining: Promise<void> | undefined;
  function maintain(now = Date.now()): Promise<void> {
    maintaining ??= (async () => {
      const quietFor = (config.completeAfterMinutes ?? 35) * 60_000;
      for (const project of projects.values()) {
        await sessions.complete(project.id, now - quietFor);
        await sessions.deleteExpired(project, now);
        await reports.deleteExpired(project, now);
      }
      // Last: it takes the longest, and may fail without holding up the rest.
      for (const project of projects.values()) await reports.file(project.id, now);
    })().finally(() => (maintaining = undefined));
    return maintaining;
  }

  // Needs no token: it tells nothing, and asking often does nothing more.
  let asked: { at: number; done: Promise<void> } | undefined;
  function maintainWhenAsked(): Promise<void> {
    if (!asked || Date.now() - asked.at > UPKEEP_AT_MOST_EVERY_MS)
      asked = { at: Date.now(), done: maintain() };
    return asked.done;
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://replay.invalid");
    response.setHeader("x-content-type-options", "nosniff");
    if (request.method === "POST" && url.pathname.startsWith("/v1/chunks/"))
      return collect(request, response, url);
    if (request.method === "POST" && url.pathname === "/v1/upkeep") {
      await maintainWhenAsked();
      return reply(response, 204);
    }
    if (request.method !== "GET" && request.method !== "DELETE")
      return reply(response, 405, "method not allowed");
    if (url.pathname === "/health") return reply(response, 200, "ok");
    if (/^\/v1\/projects(\/|$)/.test(url.pathname)) return read(request, response, url);
    const file = request.method === "GET" && viewer.get(url.pathname);
    if (!file) return reply(response, 404, "not found");
    response.writeHead(200, { "content-type": file.type, ...VIEWER_HEADERS });
    response.end(file.body);
  }

  const http = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof BadRequest) return reply(response, 400, error.message);
      console.error("replay-kit: request failed", error);
      if (response.headersSent) response.destroy();
      else reply(response, 500, "internal error");
    });
  });

  return { http, maintain };
}

// A recording is anyone's input. It runs no script (rrweb's sandbox, and no
// inline script here) and loads nothing from outside.
const VIEWER_HEADERS = {
  "cache-control": "no-cache",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src data:; font-src data:; connect-src 'self'; form-action 'none'; " +
    "base-uri 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
};

function viewerFiles(): Map<string, { type: string; body: Buffer }> {
  const own = join(import.meta.dirname, "../viewer");
  const player = dirname(createRequire(import.meta.url).resolve("rrweb-player"));
  const file = (type: string, path: string) => ({
    type: `${type}; charset=utf-8`,
    body: readFileSync(path),
  });
  return new Map([
    ["/", file("text/html", join(own, "index.html"))],
    ["/viewer.js", file("text/javascript", join(own, "viewer.js"))],
    ["/viewer.css", file("text/css", join(own, "viewer.css"))],
    ["/player.js", file("text/javascript", join(player, "rrweb-player.js"))],
    ["/player.css", file("text/css", join(player, "style.css"))],
  ]);
}

/** `null` when it is too large. The rest is then not read. */
async function readBody(request: IncomingMessage): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MOST_BYTES_PER_REQUEST) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

function reply(response: ServerResponse, status: number, message?: string): void {
  if (message) response.setHeader("content-type", "text/plain; charset=utf-8");
  response.writeHead(status).end(message);
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(value));
}
