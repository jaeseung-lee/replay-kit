import { gunzipSync } from "node:zlib";

export const SESSION_ID = /^\d{8}-[0-9a-f]{24}$/;
export const PAGE_ID = /^[0-9a-f]{24}$/;

const MOST_BYTES_UNPACKED = 32 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60_000;

export interface ReplayEvent {
  type: number;
  timestamp: number;
  data: unknown;
}

/** One request from the recorder. Anyone can send one: nothing in it is trusted. */
export interface Chunk {
  release: string;
  tags: Record<string, string>;
  events: ReplayEvent[];
}

export class BadRequest extends Error {}

export function readChunk(body: Buffer, now: number): Chunk {
  let value: Record<string, unknown>;
  try {
    const json =
      body[0] === 0x1f && body[1] === 0x8b
        ? gunzipSync(body, { maxOutputLength: MOST_BYTES_UNPACKED })
        : body;
    value = JSON.parse(json.toString("utf8"));
  } catch {
    throw new BadRequest("unreadable body");
  }
  if (value?.v !== 1) throw new BadRequest("unknown version");
  const { events, release = "", tags = {} } = value;
  if (typeof release !== "string" || release.length > 200)
    throw new BadRequest("bad release");
  if (!isTags(tags)) throw new BadRequest("bad tags");
  if (!Array.isArray(events) || !events.length)
    throw new BadRequest("no events");
  for (const event of events)
    if (
      !Number.isInteger(event?.type) ||
      !Number.isFinite(event.timestamp) ||
      Math.abs(event.timestamp - now) > DAY_MS ||
      !event.data ||
      typeof event.data !== "object"
    )
      throw new BadRequest("bad event");
  return { release, tags, events };
}

function isTags(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= 10 &&
    entries.every(
      ([name, item]) =>
        name.length <= 50 && typeof item === "string" && item.length <= 200,
    )
  );
}

/** `20261223-…` → midnight UTC of that day. */
export const dayOf = (sessionId: string): number =>
  Date.UTC(
    Number(sessionId.slice(0, 4)),
    Number(sessionId.slice(4, 6)) - 1,
    Number(sessionId.slice(6, 8)),
  );

/** A session starts today, or yesterday when it runs past midnight. */
export const isCurrent = (sessionId: string, now: number): boolean =>
  now - dayOf(sessionId) > -DAY_MS && now - dayOf(sessionId) < 2 * DAY_MS;
