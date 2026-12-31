import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { Reports } from "../src/reports.ts";
import { FileStore, Sessions } from "../src/index.ts";

const APP = "https://app.example.com";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const PAGE = "a".repeat(24);
const demo = { id: "demo", key: "demo-public-key-0001", origins: [APP], retentionDays: 7 };

const dirs: string[] = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function setUp(timeZone?: string) {
  const dir = await mkdtemp(join(tmpdir(), "replay-kit-test-"));
  dirs.push(dir);
  const store = new FileStore(dir);
  const sessions = new Sessions(store);
  let made = 0;
  return {
    store,
    sessions,
    reports: new Reports(store, sessions, timeZone),
    /** Files a session that starts at `at`: a screen, then `signals` a second apart. */
    async record(at: number, signals: [string, object][] = [], userAgent = "browser") {
      const id = (made += 1).toString(16).padStart(24, "0");
      const session = `${new Date(at).toISOString().slice(0, 10).replaceAll("-", "")}-${id}`;
      const events = [["page", { url: `${APP}/orders` }] as const, ...signals].map(
        ([tag, payload], n) => ({ type: 5, timestamp: at + n * 1000, data: { tag, payload } }),
      );
      await sessions.addChunk("demo", session, {
        release: "r1", tags: {}, events, page: PAGE, seq: 0, userAgent,
      });
      await sessions.complete("demo", Infinity);
      return session;
    },
  };
}
const crash = (message: string): [string, object] => [
  "error",
  { from: "uncaught", name: "TypeError", message },
];
const failed = (status: number): [string, object] => [
  "request",
  { method: "GET", url: `${APP}/api`, status, ms: 5 },
];

const MONDAY = Date.UTC(2026, 11, 21);

test("a day's report is filed once, five hours after its midnight", async () => {
  // Nine hours ahead: Monday there is from 15:00 on Sunday.
  const { record, reports } = await setUp("Asia/Tokyo");
  const monday = MONDAY - 9 * HOUR;
  await record(monday - 1, [crash("sunday")]);
  await record(monday, [crash("first")]);
  await record(monday + DAY - 1, [crash("last")]);
  await record(monday + DAY, [crash("tuesday")]);

  await reports.file("demo", monday + DAY + 5 * HOUR - 1);
  assert.deepEqual(await reports.list("demo"), ["2026-12-20"]);
  await reports.file("demo", monday + DAY + 5 * HOUR);
  assert.deepEqual(await reports.list("demo"), ["2026-12-21", "2026-12-20"]);

  const report = (await reports.get("demo", "2026-12-21", monday + 2 * DAY))!;
  assert.equal(report.timeZone, "Asia/Tokyo");
  assert.equal(report.finished, true);
  assert.equal(report.sessions, 2);
  assert.deepEqual(report.problems.map(({ what }) => what).sort(), [
    "TypeError: first",
    "TypeError: last",
  ]);

  // One that comes later does not change what was read in the morning.
  await record(monday + 1000);
  await reports.file("demo", monday + DAY + 6 * HOUR);
  assert.equal((await reports.get("demo", "2026-12-21", monday + 2 * DAY))!.sessions, 2);
});

test("a day that is not over is shown so far, and is not filed", async () => {
  const { record, reports } = await setUp();
  await record(MONDAY, [crash("x")]);
  const now = MONDAY + 2 * HOUR;
  const report = (await reports.get("demo", "2026-12-21", now))!;
  assert.equal(report.finished, false);
  assert.equal(report.problems.length, 1);
  assert.deepEqual(await reports.list("demo"), []);
  // Yesterday's is still open at two in the morning.
  assert.equal((await reports.get("demo", "2026-12-20", now))!.finished, false);
  for (const date of ["2026-12-19", "2026-12-22"])
    assert.equal(await reports.get("demo", date, now), null, date);
});

test("the same problem is one, the worst comes first, and only the first day calls it new", async () => {
  const { record, reports } = await setUp();
  const [a, b, c] = [
    await record(MONDAY, [failed(404), crash("x"), crash("x"), crash("x")], "one browser"),
    await record(MONDAY + HOUR, [crash("x"), failed(404)]),
    await record(MONDAY + 2 * HOUR, [failed(404), failed(401)]),
  ];
  const nextMorning = MONDAY + DAY + 6 * HOUR;
  await reports.file("demo", nextMorning);
  const report = (await reports.get("demo", "2026-12-21", nextMorning))!;
  assert.deepEqual(
    report.problems.map(({ what, level, count, sessions, moments, firstSeen }) => [
      what, level, count, sessions, moments.map(({ session }) => session), firstSeen,
    ]),
    [
      ["TypeError: x", 3, 4, 2, [a, b], "2026-12-21"],
      [`GET ${APP}/api → 404`, 2, 3, 3, [a, b, c], "2026-12-21"],
      [`GET ${APP}/api → 401`, 1, 1, 1, [c], "2026-12-21"],
    ],
  );
  const [moment] = report.problems[0]!.moments;
  assert.equal(moment!.at, MONDAY + 2000);
  assert.equal(moment!.screen, `${APP}/orders`);
  assert.equal(moment!.release, "r1");
  assert.equal(moment!.userAgent, "one browser");
  assert.deepEqual(moment!.trail.map(({ did }) => did), ["page", "request", "error"]);

  await record(MONDAY + DAY + HOUR, [crash("x"), crash("y")]);
  await reports.file("demo", nextMorning + DAY);
  const next = (await reports.get("demo", "2026-12-22", nextMorning + DAY))!;
  const firstSeen = Object.fromEntries(next.problems.map((item) => [item.what, item.firstSeen]));
  assert.deepEqual(firstSeen, { "TypeError: x": "2026-12-21", "TypeError: y": "2026-12-22" });

  // After more than a month without it, it is news again.
  const later = MONDAY + 40 * DAY;
  await record(later, [crash("x")]);
  await reports.file("demo", later + DAY + 6 * HOUR);
  const back = (await reports.get("demo", "2027-01-30", later + 2 * DAY))!;
  assert.equal(back.problems[0]!.firstSeen, "2027-01-30");
});

test("the screens and moves add up over sessions", async () => {
  const { record, reports } = await setUp();
  const page = (path: string): [string, object] => ["page", { url: APP + path }];
  await record(MONDAY, [page("/a"), page("/orders"), page("/a")]);
  await record(MONDAY + HOUR, [page("/a"), ["other", {}], ["other", {}], ["other", {}]]);
  const report = (await reports.get("demo", "2026-12-21", MONDAY + 2 * HOUR))!;
  assert.deepEqual(report.moves, [
    { from: `${APP}/orders`, to: `${APP}/a`, count: 3 },
    { from: `${APP}/a`, to: `${APP}/orders`, count: 1 },
  ]);
  assert.deepEqual(report.screens, [
    { url: `${APP}/orders`, visits: 3, sessions: 2, seconds: 0, exits: 0, exitsTyping: 0 },
    { url: `${APP}/a`, visits: 3, sessions: 2, seconds: 0, exits: 2, exitsTyping: 0 },
  ]);
});

test("a session that cannot be read does not cost the others their report", async (t) => {
  t.mock.method(console, "error", () => {});
  const { record, reports, store } = await setUp();
  const broken = await record(MONDAY);
  await store.put(
    `sessions/demo/${broken}.json.gz`,
    gzipSync(JSON.stringify([{ page: PAGE, seq: 0, events: [{ type: 5, timestamp: 1, data: null }] }])),
  );
  await record(MONDAY + HOUR, [crash("x")]);
  const report = (await reports.get("demo", "2026-12-21", MONDAY + 2 * HOUR))!;
  assert.equal(report.unread, 1);
  assert.equal(report.problems.length, 1);
});

test("a deleted session and an old report leave nothing behind", async () => {
  const { record, reports, store } = await setUp();
  const gone = await record(MONDAY, [crash("x")]);
  const kept = await record(MONDAY + HOUR, [crash("x")]);
  const morning = MONDAY + DAY + 6 * HOUR;
  await reports.file("demo", morning);
  await reports.forget("demo", gone);
  const report = (await reports.get("demo", "2026-12-21", morning))!;
  assert.deepEqual(report.problems[0]!.moments.map(({ session }) => session), [kept]);
  assert.equal(report.problems[0]!.sessions, 2);

  await reports.deleteExpired(demo, MONDAY + 8 * DAY);
  assert.deepEqual(await reports.list("demo"), ["2026-12-21"]);
  await reports.deleteExpired(demo, MONDAY + 8 * DAY + 1);
  assert.deepEqual(await reports.list("demo"), []);
  // What is left tells when a problem was seen, not who had it.
  const known = JSON.parse((await store.get("reports/demo/known.json"))!.toString());
  assert.deepEqual(Object.values(known), [{ first: "2026-12-21", last: "2026-12-21" }]);
  assert.ok(Object.keys(known).every((id) => /^[0-9a-f]{12}$/.test(id)));
});

test("what a bot did is not in the report", async () => {
  const { record, reports } = await setUp();
  await record(MONDAY, [failed(500)]);
  await record(MONDAY, [failed(403), crash("bot")], "Examplebot/1.0");
  await reports.file("demo", MONDAY + DAY + 5 * HOUR);
  const report = (await reports.get("demo", "2026-12-21", MONDAY + 2 * DAY))!;
  assert.equal(report.sessions, 1);
  assert.deepEqual(report.problems.map(({ what }) => what), [`GET ${APP}/api → 500`]);
  assert.equal(report.screens[0]!.visits, 1);
});
