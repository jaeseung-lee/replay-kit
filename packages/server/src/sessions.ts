import { gunzipSync, gzipSync } from "node:zlib";
import { isBot } from "./bots.ts";
import type { Project } from "./config.ts";
import { type Chunk, dayOf, type ReplayEvent, weightOf } from "./chunk.ts";
import type { ReplayStore, StoredObject } from "./store.ts";

const DAY_MS = 24 * 60 * 60_000;
// A bucket takes tens of milliseconds to answer, but answers many at once.
const AT_ONCE = 32;
/** The most one session may weigh. It is held in memory to file and to show it. */
export const HEAVIEST_SESSION = 256 * 1024 * 1024;

export interface StoredChunk extends Chunk {
  page: string;
  seq: number;
  userAgent: string;
}

/** What a list of sessions shows, and what the analysis picks sessions by. */
export interface SessionSummary {
  project: string;
  session: string;
  startedAt: number;
  endedAt: number;
  release: string;
  tags: Record<string, string>;
  userAgent: string;
  pages: { at: number; url: string }[];
  clicks: number;
  inputs: number;
  errors: number;
  failedRequests: number;
  /** Chunks that never arrived. The replay can look wrong after one. */
  missingChunks: number;
}

/**
 * Where a project's sessions are and how they get there. A session's chunks
 * wait in `inbox/`. Once it is quiet they become one file in `sessions/`.
 */
export class Sessions {
  readonly #store: ReplayStore;

  constructor(store: ReplayStore) {
    this.#store = store;
  }

  async addChunk(project: string, session: string, chunk: StoredChunk): Promise<number> {
    const body = pack(chunk);
    await this.#store.put(
      `inbox/${project}/${session}/${chunk.page}-${chunk.seq}.json.gz`,
      body,
    );
    return body.length;
  }

  /**
   * Newest first, without the bots that were stored before their name was known
   * as one. `near` leaves out sessions whose ID is not of about that day.
   */
  async list(project: string, near?: number): Promise<SessionSummary[]> {
    const filed = await this.#store.list(`sessions/${project}/`);
    const bodies = await this.#getAll(
      filed.filter(
        ({ key }) =>
          key.endsWith(".summary.json") &&
          (near === undefined || Math.abs(dayOf(key.split("/")[2]!) - near) <= DAY_MS),
      ),
    );
    return bodies
      .map((body): SessionSummary => JSON.parse(body.toString("utf8")))
      .filter(({ userAgent }) => !isBot(userAgent))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  async events(project: string, session: string): Promise<ReplayEvent[] | null> {
    const body = await this.#store.get(sessionKey(project, session));
    return body && inOrder(parse<StoredChunk[]>(gunzipSync(body))).flatMap((chunk) => chunk.events);
  }

  async delete(project: string, session: string): Promise<void> {
    await this.#deleteAll(await this.#store.list(`inbox/${project}/${session}/`));
    await this.#store.delete(sessionKey(project, session));
    await this.#store.delete(summaryKey(project, session));
  }

  /** Files the sessions that have gone quiet. A late chunk joins its session. */
  async complete(project: string, quietSince: number): Promise<void> {
    const waiting = Map.groupBy(
      await this.#store.list(`inbox/${project}/`),
      ({ key }) => key.split("/")[2]!,
    );
    for (const [session, objects] of waiting)
      if (objects.every(({ updatedAt }) => updatedAt <= quietSince))
        await this.#file(project, session, objects);
  }

  async deleteExpired(project: Project, now: number): Promise<void> {
    const ids = new Set(
      [
        ...(await this.#store.list(`sessions/${project.id}/`)),
        ...(await this.#store.list(`inbox/${project.id}/`)),
      ].map(({ key }) => key.split("/")[2]!.split(".")[0]!),
    );
    for (const id of ids)
      if (now - dayOf(id) > (project.retentionDays + 1) * DAY_MS)
        await this.delete(project.id, id);
  }

  async #file(project: string, session: string, objects: StoredObject[]): Promise<void> {
    const chunks = new Map<string, StoredChunk>();
    const add = (chunk: StoredChunk) => chunks.set(`${chunk.page}-${chunk.seq}`, chunk);
    let room = HEAVIEST_SESSION;
    const filed = await this.#store.get(sessionKey(project, session));
    if (filed) {
      const json = gunzipSync(filed);
      room -= weightOf(json);
      parse<StoredChunk[]>(json).forEach(add);
    }
    // The server turns a session away once it is too heavy, but it starts
    // counting anew when it restarts. What came first is kept.
    const waiting = objects.toSorted((a, b) => a.updatedAt - b.updatedAt);
    for (let from = 0; from < waiting.length && room > 0; from += AT_ONCE)
      for (const body of await this.#getAll(waiting.slice(from, from + AT_ONCE))) {
        const json = gunzipSync(body);
        room -= weightOf(json);
        if (room <= 0) break;
        add(parse(json));
      }
    if (chunks.size) {
      const all = inOrder([...chunks.values()]);
      await this.#store.put(sessionKey(project, session), pack(all));
      await this.#store.put(
        summaryKey(project, session),
        Buffer.from(JSON.stringify(summarize(project, session, all))),
      );
    }
    // Last, so a crash before this only means filing the same chunks again.
    await this.#deleteAll(objects);
  }

  /** Leaves out what was deleted since it was listed. */
  async #getAll(objects: StoredObject[]): Promise<Buffer[]> {
    const bodies = await inBatches(objects, ({ key }) => this.#store.get(key));
    return bodies.filter((body) => body !== null);
  }

  async #deleteAll(objects: StoredObject[]): Promise<void> {
    await inBatches(objects, ({ key }) => this.#store.delete(key));
  }
}

async function inBatches<T, R>(
  items: T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let from = 0; from < items.length; from += AT_ONCE)
    results.push(...(await Promise.all(items.slice(from, from + AT_ONCE).map(work))));
  return results;
}

const sessionKey = (project: string, session: string) =>
  `sessions/${project}/${session}.json.gz`;
const summaryKey = (project: string, session: string) =>
  `sessions/${project}/${session}.summary.json`;

const pack = (value: unknown): Buffer => gzipSync(JSON.stringify(value));
const parse = <T>(json: Buffer): T => JSON.parse(json.toString("utf8"));

/** Pages by when they began, and each page's chunks by number. */
function inOrder(chunks: StoredChunk[]): StoredChunk[] {
  const began = new Map<string, number>();
  for (const { page, events } of chunks)
    began.set(page, Math.min(began.get(page) ?? Infinity, events[0]!.timestamp));
  return chunks.sort(
    (a, b) =>
      began.get(a.page)! - began.get(b.page)! ||
      a.page.localeCompare(b.page) ||
      a.seq - b.seq,
  );
}

function summarize(
  project: string,
  session: string,
  chunks: StoredChunk[],
): SessionSummary {
  const last = chunks.at(-1)!;
  const summary: SessionSummary = {
    project,
    session,
    startedAt: Infinity,
    endedAt: 0,
    release: last.release,
    tags: last.tags,
    userAgent: last.userAgent,
    pages: [],
    clicks: 0,
    inputs: 0,
    errors: 0,
    failedRequests: 0,
    missingChunks: 0,
  };
  for (const chunksOfPage of Map.groupBy(chunks, ({ page }) => page).values())
    summary.missingChunks += chunksOfPage.at(-1)!.seq + 1 - chunksOfPage.length;
  for (const { events } of chunks)
    for (const { type, timestamp, data } of events) {
      summary.startedAt = Math.min(summary.startedAt, timestamp);
      summary.endedAt = Math.max(summary.endedAt, timestamp);
      const { source, type: kind, tag, payload } = data as Record<string, any>;
      // rrweb's numbers: 3 incremental, 2 mouse, 2 click, 5 input; 5 custom.
      if (type === 3 && source === 2 && kind === 2) summary.clicks += 1;
      if (type === 3 && source === 5) summary.inputs += 1;
      if (type !== 5) continue;
      if (tag === "error") summary.errors += 1;
      if (tag === "request" && !(payload?.status > 0 && payload.status < 400))
        summary.failedRequests += 1;
      if (tag === "page" && summary.pages.length < 200)
        summary.pages.push({ at: timestamp, url: String(payload?.url).slice(0, 500) });
    }
  return summary;
}
