import { createHash } from "node:crypto";
import type { Project } from "./config.ts";
import type { Sessions, SessionSummary } from "./sessions.ts";
import type { ReplayStore } from "./store.ts";
import { type Finding, type ProblemKind, type Step, studySession, type Visit } from "./study.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
// A session that began before midnight runs for four hours at most, and then
// takes most of an hour to be filed.
const READY_AFTER_MS = 5 * HOUR_MS;
const FORGET_PROBLEM_AFTER_MS = 30 * DAY_MS;

const MOST_SESSIONS = 1_000;
const MOST_GROUPS = 1_000;
const MOST_PROBLEMS = 50;
const MOST_MOMENTS = 5;
const MOST_ROWS = 100;

export const REPORT_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** One time a problem happened, to look at in the viewer. */
export interface Moment {
  session: string;
  at: number;
  screen: string;
  release: string;
  userAgent: string;
  code: string[];
  ms?: number;
  /** What the person did up to here, oldest first. */
  trail: Step[];
}

/** The same thing going wrong, however many times and for however many people. */
export interface Problem {
  id: string;
  kind: ProblemKind;
  /** 3 stops people, 2 likely gets in their way, 1 may be nothing. */
  level: 1 | 2 | 3;
  what: string;
  count: number;
  sessions: number;
  /** The first report that had it. This one's own date means it is new. */
  firstSeen: string;
  moments: Moment[];
}

export interface Screen {
  url: string;
  visits: number;
  sessions: number;
  /** The median stay. */
  seconds: number;
  /** Sessions that ended here, and those that did with typing as the last act. */
  exits: number;
  exitsTyping: number;
}

export interface Report {
  project: string;
  date: string;
  timeZone: string;
  madeAt: number;
  /** `false` while sessions of that day may still arrive. */
  finished: boolean;
  sessions: number;
  /** Sessions that could not be read, or were too many to. */
  unread: number;
  /** Sessions with a part missing. What happened in it is not in the report. */
  incomplete: number;
  screens: Screen[];
  moves: { from: string; to: string; count: number }[];
  /** The worst first. */
  problems: Problem[];
  /** How many more there were. */
  moreProblems: number;
}

/** When a problem was first and last in a report. */
type Known = Record<string, { first: string; last: string }>;

/** What a project's people did in a day and what went wrong, one report a day. */
export class Reports {
  readonly #store: ReplayStore;
  readonly #sessions: Sessions;
  readonly #timeZone: string;

  constructor(store: ReplayStore, sessions: Sessions, timeZone = "UTC") {
    this.#store = store;
    this.#sessions = sessions;
    this.#timeZone = timeZone;
  }

  /** The dates of the filed reports, newest first. */
  async list(project: string): Promise<string[]> {
    const filed = await this.#store.list(`reports/${project}/`);
    return filed
      .map(({ key }) => key.split("/")[2]!.replace(/\.json$/, ""))
      .filter((date) => REPORT_DATE.test(date))
      .sort()
      .reverse();
  }

  /** The filed report, or how a day that is not over looks so far. */
  async get(project: string, date: string, now: number): Promise<Report | null> {
    const filed = await this.#read<Report>(reportKey(project, date));
    if (filed) return filed;
    if (date <= this.#lastFinished(now) || date > this.#dayOf(now)) return null;
    return (await this.#make(project, date, now)).report;
  }

  /** Files the report of the last day that is over, once. */
  async file(project: string, now: number): Promise<void> {
    const date = this.#lastFinished(now);
    if (await this.#store.get(reportKey(project, date))) return;
    const { report, known } = await this.#make(project, date, now);
    // First, so a crash before the report only means making both again.
    await this.#write(knownKey(project), known);
    await this.#write(reportKey(project, date), report);
  }

  async deleteExpired(project: Project, now: number): Promise<void> {
    for (const date of await this.list(project.id))
      if (now - Date.parse(date) > (project.retentionDays + 1) * DAY_MS)
        await this.#store.delete(reportKey(project.id, date));
  }

  /** What one session did leaves with it. Only the counts stay. */
  async forget(project: string, session: string): Promise<void> {
    for (const date of await this.list(project)) {
      const report = await this.#read<Report>(reportKey(project, date));
      let found = false;
      for (const problem of report?.problems ?? []) {
        const left = problem.moments.filter((moment) => moment.session !== session);
        found ||= left.length < problem.moments.length;
        problem.moments = left;
      }
      if (found) await this.#write(reportKey(project, date), report);
    }
  }

  async #make(
    project: string,
    date: string,
    now: number,
  ): Promise<{ report: Report; known: Known }> {
    const ofDay = (await this.#sessions.list(project, Date.parse(date)))
      .filter(({ startedAt }) => this.#dayOf(startedAt) === date)
      .reverse();
    const read = ofDay.slice(0, MOST_SESSIONS);
    let unread = ofDay.length - read.length;
    const problems = new ProblemList();
    const flow = new Flow();
    for (const summary of read) {
      // One at a time: a session can be large.
      const events = await this.#sessions.events(project, summary.session);
      try {
        const { visits, findings } = studySession(events ?? []);
        flow.add(visits);
        problems.add(summary, findings);
      } catch (error) {
        // Not a recorder's. It must not cost everyone else their report.
        console.error("replay-kit: a session could not be read", (error as Error).name);
        unread += 1;
      }
    }

    const known = await this.#known(project, date);
    const found = problems.worstFirst((id) => {
      known[id] = { first: known[id]?.first ?? date, last: date };
      return known[id].first;
    });
    return {
      known,
      report: {
        project,
        date,
        timeZone: this.#timeZone,
        madeAt: now,
        finished: date <= this.#lastFinished(now),
        sessions: ofDay.length,
        unread,
        incomplete: ofDay.filter(({ missingChunks }) => missingChunks).length,
        screens: flow.screens(),
        moves: flow.moves(),
        problems: found.slice(0, MOST_PROBLEMS),
        moreProblems: Math.max(0, found.length - MOST_PROBLEMS),
      },
    };
  }

  /** One that was away for a month counts as new when it comes back. */
  async #known(project: string, date: string): Promise<Known> {
    const known = (await this.#read<Known>(knownKey(project))) ?? {};
    return Object.fromEntries(
      Object.entries(known).filter(
        ([, { last }]) => Date.parse(date) - Date.parse(last) <= FORGET_PROBLEM_AFTER_MS,
      ),
    );
  }

  #dayOf(at: number): string {
    const parts = new Intl.DateTimeFormat("en", {
      timeZone: this.#timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(at);
    const part = (type: string) => parts.find((item) => item.type === type)!.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  }

  #lastFinished(now: number): string {
    const day = Date.parse(this.#dayOf(now - READY_AFTER_MS));
    return new Date(day - DAY_MS).toISOString().slice(0, 10);
  }

  async #read<T>(key: string): Promise<T | null> {
    const body = await this.#store.get(key);
    return body && (JSON.parse(body.toString("utf8")) as T);
  }

  #write(key: string, value: unknown): Promise<void> {
    return this.#store.put(key, Buffer.from(JSON.stringify(value)));
  }
}

const reportKey = (project: string, date: string) => `reports/${project}/${date}.json`;
const knownKey = (project: string) => `reports/${project}/known.json`;

class ProblemList {
  readonly #groups = new Map<string, Omit<Problem, "id" | "firstSeen">>();

  add(summary: SessionSummary, findings: Finding[]): void {
    const { session, release, userAgent } = summary;
    const counted = new Set<object>();
    for (const { kind, level, what, ...found } of findings) {
      const key = `${kind} ${what}`;
      let group = this.#groups.get(key);
      if (!group) {
        if (this.#groups.size >= MOST_GROUPS) continue;
        group = { kind, level, what, count: 0, sessions: 0, moments: [] };
        this.#groups.set(key, group);
      }
      group.count += 1;
      // The same error can be logged once and stop the page the next time.
      if (level > group.level) group.level = level;
      if (counted.has(group)) continue;
      counted.add(group);
      group.sessions += 1;
      if (group.moments.length < MOST_MOMENTS)
        group.moments.push({ session, release, userAgent, ...found });
    }
  }

  worstFirst(firstSeen: (id: string) => string): Problem[] {
    return [...this.#groups]
      .map(([key, group]) => {
        const id = createHash("sha256").update(key).digest("hex").slice(0, 12);
        return { id, ...group, firstSeen: firstSeen(id) };
      })
      .sort((a, b) => b.level - a.level || b.sessions - a.sessions || b.count - a.count);
  }
}

class Flow {
  readonly #screens = new Map<
    string,
    { visits: number; sessions: number; stays: number[]; exits: number; exitsTyping: number }
  >();
  readonly #moves = new Map<string, { from: string; to: string; count: number }>();

  add(visits: Visit[]): void {
    const seen = new Set<string>();
    visits.forEach(({ url, at, until, endsTyping }, index) => {
      let screen = this.#screens.get(url);
      if (!screen) {
        screen = { visits: 0, sessions: 0, stays: [], exits: 0, exitsTyping: 0 };
        this.#screens.set(url, screen);
      }
      screen.visits += 1;
      if (!seen.has(url)) screen.sessions += 1;
      seen.add(url);
      screen.stays.push(Math.max(0, until - at));
      const to = visits[index + 1]?.url;
      if (to === undefined) {
        screen.exits += 1;
        if (endsTyping) screen.exitsTyping += 1;
      } else if (to !== url) {
        const key = `${url} ${to}`;
        const move = this.#moves.get(key) ?? { from: url, to, count: 0 };
        move.count += 1;
        this.#moves.set(key, move);
      }
    });
  }

  screens(): Screen[] {
    return [...this.#screens]
      .map(([url, { stays, ...counts }]) => ({
        url,
        ...counts,
        seconds: Math.round(stays.sort((a, b) => a - b)[stays.length >> 1]! / 1000),
      }))
      .sort((a, b) => b.visits - a.visits)
      .slice(0, MOST_ROWS);
  }

  moves(): Report["moves"] {
    return [...this.#moves.values()].sort((a, b) => b.count - a.count).slice(0, MOST_ROWS);
  }
}
