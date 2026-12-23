import { randomId } from "./transport.ts";

export const IDLE_MS = 30 * 60_000;
export const MAX_SESSION_MS = 4 * 60 * 60_000;

/** One stretch of use in one tab. `id` is empty when sampling left it out. */
export interface Session {
  id: string;
  startedAt: number;
  lastActiveAt: number;
}

export const isOver = (session: Session, now: number): boolean =>
  now - session.lastActiveAt > IDLE_MS || now - session.startedAt > MAX_SESSION_MS;

/** The ID starts with its UTC day, which is how the server files and expires it. */
export function newSession(now: number, sampleRate: number): Session {
  const day = new Date(now).toISOString().slice(0, 10).replaceAll("-", "");
  const id = Math.random() < sampleRate ? `${day}-${randomId()}` : "";
  return { id, startedAt: now, lastActiveAt: now };
}

/**
 * Carries a session from one page load to the next in the same tab. It is in
 * storage only between the two: a duplicated tab copies the storage, and must
 * not go on with the same session.
 */
export class SessionStore {
  readonly #key: string;

  constructor(projectKey: string) {
    this.#key = `replay-kit:${projectKey}`;
  }

  take(now: number): Session | null {
    try {
      const saved = sessionStorage.getItem(this.#key);
      sessionStorage.removeItem(this.#key);
      const session = saved && (JSON.parse(saved) as Session);
      return session && !isOver(session, now) ? session : null;
    } catch {
      return null;
    }
  }

  leave(session: Session): void {
    try {
      sessionStorage.setItem(this.#key, JSON.stringify(session));
    } catch {
      // Storage is off or full: the next page starts its own session.
    }
  }
}
