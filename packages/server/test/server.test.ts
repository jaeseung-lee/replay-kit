import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, utimes } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { Transport } from "../../recorder/src/transport.ts";
import { allowsOrigin, checkConfig, type Project } from "../src/config.ts";
import { createReplayServer, FileStore, Sessions } from "../src/index.ts";

const ORIGIN = "https://app.example.com";
const TOKEN = "test-token-that-is-long-enough";
const REPORT_TOKEN = "test-token-for-the-reports-only";
const DAY_MS = 24 * 60 * 60_000;
const PAGE = "a".repeat(24);

const project = (changes: Partial<Project> = {}): Project => ({
  id: "demo",
  key: "demo-public-key-0001",
  origins: [ORIGIN],
  retentionDays: 7,
  ...changes,
});
const sessionId = (at = Date.now(), end = "b") =>
  `${new Date(at).toISOString().slice(0, 10).replaceAll("-", "")}-${end.repeat(24)}`;
const event = (type: number, data: object = {}, timestamp = Date.now()) => ({
  type,
  data,
  timestamp,
});

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

async function start(...projects: Project[]) {
  const dir = await mkdtemp(join(tmpdir(), "replay-kit-test-"));
  const server = createReplayServer({
    config: { projects: projects.length ? projects : [project()] },
    store: new FileStore(dir),
    adminToken: TOKEN,
    reportToken: REPORT_TOKEN,
  });
  await new Promise<void>((done) => server.http.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.http.address() as AddressInfo).port}`;
  cleanups.push(async () => {
    server.http.close();
    server.http.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    url,
    server,
    /** Files everything now, as if nothing had arrived for an hour. */
    settle: () => server.maintain(Date.now() + 60 * 60_000),
    send(options: {
      session?: string;
      page?: string;
      seq?: number | string;
      key?: string;
      origin?: string;
      userAgent?: string;
      body?: BodyInit;
      events?: unknown[];
      extra?: object;
    } = {}) {
      const { session = sessionId(), page = PAGE, seq = 0 } = options;
      const { key = "demo-public-key-0001", origin = ORIGIN } = options;
      const { events = [event(4)], extra, userAgent = "node" } = options;
      return fetch(`${url}/v1/chunks/${session}/${page}/${seq}?key=${key}`, {
        method: "POST",
        headers: { origin, "user-agent": userAgent },
        body: options.body ?? JSON.stringify({ v: 1, events, ...extra }),
      });
    },
    read: (path: string, method = "GET", token = TOKEN) =>
      fetch(`${url}/v1/projects${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      }),
  };
}

test("a session arrives, is filed in order and can be read and deleted", async () => {
  const { send, settle, read, dir } = await start();
  const at = Date.now();
  const session = sessionId();
  const later = "0".repeat(24);
  const extra = { release: "r1", tags: { role: "staff" } };
  const page = (n: number) =>
    event(5, { tag: "page", payload: { url: `${ORIGIN}/${n}` } }, at + n);
  const sent = [
    // Out of order, one of them twice, and one of the first page is missing.
    { page: later, seq: 0, events: [page(50)] },
    { page: PAGE, seq: 1, events: [event(3, { source: 2, type: 2 }, at + 2)] },
    { page: PAGE, seq: 0, events: [page(1)] },
    { page: PAGE, seq: 0, events: [page(1)] },
    {
      page: PAGE,
      seq: 3,
      events: [
        event(3, { source: 5, text: "***" }, at + 4),
        event(5, { tag: "error", payload: {} }, at + 5),
        event(5, { tag: "request", payload: { status: 500 } }, at + 6),
        event(5, { tag: "request", payload: { status: 200, ms: 12_000 } }, at + 7),
      ],
    },
  ];
  for (const chunk of sent)
    assert.equal((await send({ session, extra, ...chunk })).status, 204);

  assert.deepEqual(await (await read("/demo/sessions")).json(), []);
  await settle();
  const [summary, ...others] = await (await read("/demo/sessions")).json();
  assert.equal(others.length, 0);
  assert.deepEqual(summary, {
    project: "demo",
    session,
    startedAt: at + 1,
    endedAt: at + 50,
    ...extra,
    userAgent: "node",
    pages: [
      { at: at + 1, url: `${ORIGIN}/1` },
      { at: at + 50, url: `${ORIGIN}/50` },
    ],
    clicks: 1,
    inputs: 1,
    errors: 1,
    failedRequests: 1,
    missingChunks: 1,
  });
  const times = async () => {
    const events = await (await read(`/demo/sessions/${session}`)).json();
    return events.map((item: { timestamp: number }) => item.timestamp - at);
  };
  assert.deepEqual(await times(), [1, 2, 4, 5, 6, 7, 50]);

  // The missing chunk comes late and joins the filed session.
  await send({ session, extra, page: PAGE, seq: 2, events: [event(3, { source: 3 }, at + 3)] });
  await settle();
  assert.deepEqual(await times(), [1, 2, 3, 4, 5, 6, 7, 50]);
  assert.equal((await (await read("/demo/sessions")).json())[0].missingChunks, 0);

  assert.equal((await read(`/demo/sessions/${session}`, "DELETE")).status, 204);
  assert.equal((await read(`/demo/sessions/${session}`)).status, 404);
  const left = await readdir(dir, { recursive: true, withFileTypes: true });
  assert.deepEqual(
    left.filter((entry) => entry.isFile() && !entry.parentPath.endsWith("reports/demo")),
    [],
  );
});

test("a session still in use is not filed", async () => {
  const { send, server, read } = await start();
  await send();
  await server.maintain();
  assert.deepEqual(await (await read("/demo/sessions")).json(), []);
});

test("only a known project's own site can send", async () => {
  const { send } = await start();
  assert.equal((await send({ key: "wrong" })).status, 403);
  assert.equal((await send({ origin: "https://evil.example" })).status, 403);
  const accepted = await send();
  assert.equal(accepted.headers.get("access-control-allow-origin"), ORIGIN);
});

test("a bot is turned away, and one stored earlier is not listed", async () => {
  const { dir, send, settle, read } = await start();
  const userAgent = "Mozilla/5.0 (compatible; Examplebot/1.0; +https://example.com/bot)";
  const refused = await send({ userAgent });
  assert.equal(refused.status, 403);
  // Without it the recorder would take this for a lost connection and try again.
  assert.equal(refused.headers.get("access-control-allow-origin"), ORIGIN);
  assert.deepEqual(await readdir(dir), []);

  const person = sessionId(Date.now(), "c");
  const bot = sessionId(Date.now(), "d");
  await send({ session: person });
  await new Sessions(new FileStore(dir)).addChunk("demo", bot, {
    release: "", tags: {}, events: [event(4)], page: PAGE, seq: 0, userAgent,
  });
  await settle();
  const listed = await (await read("/demo/sessions")).json();
  assert.deepEqual(listed.map((item: { session: string }) => item.session), [person]);
  // It can still be looked at and deleted.
  assert.equal((await read(`/demo/sessions/${bot}`)).status, 200);
  assert.equal((await read(`/demo/sessions/${bot}`, "DELETE")).status, 204);
  assert.equal((await read(`/demo/sessions/${bot}`)).status, 404);
});

test("addresses and bodies that are not a recorder's are refused", async () => {
  const { send, dir } = await start();
  const bad = {
    "another day": { session: sessionId(Date.now() - 3 * DAY_MS) },
    "a day to come": { session: sessionId(Date.now() + 2 * DAY_MS) },
    "a path out": { session: "..%2F..%2Fx" },
    "a page name": { page: "x" },
    "a number": { seq: "-1" },
    "a large number": { seq: 999_999 },
    "not JSON": { body: "hello" },
    "broken gzip": { body: new Uint8Array([0x1f, 0x8b, 1, 2]) },
    "a gzip bomb": { body: gzipSync(Buffer.alloc(40 * 1024 * 1024)) },
    "few bytes that fill the memory": { events: [event(3, Array(700_000).fill({}))] },
    "another version": { body: '{"v":2,"events":[{}]}' },
    null: { body: "null" },
    "no events": { events: [] },
    "an old event": { events: [event(4, {}, 1)] },
    "an event without data": { events: [{ type: 4, timestamp: Date.now() }] },
    "a null event": { events: [null] },
    "a long tag": { extra: { tags: { role: "x".repeat(201) } } },
    "a tag that is not text": { extra: { tags: { role: {} } } },
  };
  for (const [name, options] of Object.entries(bad))
    assert.equal((await send(options as never)).status, 400, name);
  assert.deepEqual(await readdir(dir), []);
});

test("a flood is cut off", async () => {
  const { send } = await start(project({ maxBytesPerDay: 10_000 }));
  assert.equal((await send({ seq: 0 })).status, 204);
  assert.equal((await send({ seq: 1 })).status, 204);
  assert.equal((await send({ seq: 2 })).status, 403);
  const large = await send({ body: Buffer.alloc(9 * 1024 * 1024) }).catch(() => null);
  assert.ok(!large || large.status === 413);
});

test("a session too heavy to hold in memory ends early", async () => {
  const { send, settle, read, dir } = await start();
  const session = sessionId();
  const at = Date.now();
  const heavy = (seq: number) => [event(3, Array(400_000).fill({}), at + seq)];
  const statuses: number[] = [];
  for (let seq = 0; seq < 7; seq += 1)
    statuses.push((await send({ session, seq, events: heavy(seq) })).status);
  assert.deepEqual(statuses, [204, 204, 204, 204, 204, 204, 403]);

  // A server that restarted has lost count and takes more.
  await new Sessions(new FileStore(dir)).addChunk("demo", session, {
    release: "",
    tags: {},
    events: heavy(7),
    page: PAGE,
    seq: 7,
    userAgent: "",
  });
  await settle();
  const events = await (await read(`/demo/sessions/${session}`)).json();
  const kept = events.map((item: { timestamp: number }) => item.timestamp - at);
  assert.deepEqual(kept, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(await readdir(join(dir, "inbox/demo", session)), []);
});

test("anyone may ask for upkeep, but not more than once a minute", async (t) => {
  const { send, read, url, dir } = await start();
  const askAfter = async (session: string) => {
    await send({ session });
    const anHourAgo = new Date(Date.now() - 60 * 60_000);
    const chunk = join(dir, "inbox/demo", session, `${PAGE}-0.json.gz`);
    await utimes(chunk, anHourAgo, anHourAgo);
    assert.equal((await fetch(`${url}/v1/upkeep`, { method: "POST" })).status, 204);
    return (await (await read("/demo/sessions")).json()).length;
  };
  assert.equal(await askAfter(sessionId(Date.now(), "c")), 1);
  assert.equal(await askAfter(sessionId(Date.now(), "d")), 1);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  assert.equal(await askAfter(sessionId(Date.now(), "e")), 3);
});

test("reading needs the admin token, and one project never shows another's", async () => {
  const other = project({ id: "other", key: "other-public-key-0001" });
  const { send, settle, read, url } = await start(project(), other);
  const session = sessionId();
  await send({ session });
  await settle();
  for (const path of ["", "/demo/sessions", `/demo/sessions/${session}`]) {
    assert.equal((await fetch(`${url}/v1/projects${path}`)).status, 401);
    assert.equal((await read(path, "GET", "demo-public-key-0001")).status, 401);
    assert.equal((await read(path)).status, 200);
  }
  assert.deepEqual(await (await read("")).json(), ["demo", "other"]);
  assert.deepEqual(await (await read("/other/sessions")).json(), []);
  assert.equal((await read(`/other/sessions/${session}`)).status, 404);
  assert.equal((await read("/unknown/sessions")).status, 404);
  assert.equal((await read("/demo/sessions/..%2F..%2Fx")).status, 404);
});

test("the report token reads reports and nothing else", async () => {
  const { send, settle, read } = await start();
  const session = sessionId();
  const error = event(5, { tag: "error", payload: { name: "Error", message: "x" } });
  await send({ session, events: [event(5, { tag: "page", payload: {} }), error] });
  await settle();
  const today = new Date().toISOString().slice(0, 10);
  const asReporter = (path: string, method?: string) => read(path, method, REPORT_TOKEN);

  assert.deepEqual(await (await asReporter("")).json(), ["demo"]);
  const report = await (await asReporter(`/demo/reports/${today}`)).json();
  assert.equal(report.problems[0].what, "Error: x");
  assert.equal(report.problems[0].moments[0].session, session);
  const dates = await (await asReporter("/demo/reports")).json();
  assert.ok(dates.length && !dates.includes(today), "upkeep filed a day that is over");
  assert.equal((await asReporter(`/demo/reports/${dates[0]}`)).status, 200);

  assert.equal((await asReporter("/demo/sessions")).status, 403);
  assert.equal((await asReporter(`/demo/sessions/${session}`)).status, 403);
  assert.equal((await asReporter(`/demo/sessions/${session}`, "DELETE")).status, 403);
  for (const path of ["known", "2020-01-01", "..%2Fknown", `${today}/x`])
    assert.notEqual((await asReporter(`/demo/reports/${path}`)).status, 200, path);
  assert.equal((await read("/demo/reports", "GET", "demo-public-key-0001")).status, 401);

  // Deleting a session takes what it did out of the reports.
  assert.equal((await read(`/demo/sessions/${session}`, "DELETE")).status, 204);
  const after = await (await read(`/demo/reports/${today}`)).json();
  assert.equal(after.sessions, 0);
});

test("a report token must be its own secret", () => {
  const make = (reportToken: string) => () =>
    createReplayServer({
      config: { projects: [project()] },
      store: new FileStore("/nowhere"),
      adminToken: TOKEN,
      reportToken,
    });
  assert.throws(make("short"), /report token must be at least/);
  assert.throws(make(TOKEN), /must not be the admin token/);
});

test("sessions past their days are deleted, filed or not", async () => {
  const { send, settle, server, dir, read } = await start();
  await send({ session: sessionId(Date.now(), "c") });
  await settle();
  await send({ session: sessionId(Date.now(), "d") });
  await server.maintain(Date.now() + 6 * DAY_MS);
  assert.equal((await (await read("/demo/sessions")).json()).length, 2);
  await server.maintain(Date.now() + 9 * DAY_MS);
  const left = await readdir(dir, { recursive: true, withFileTypes: true });
  // The report of the last day, which had nobody, and the list of known problems.
  assert.deepEqual(
    left.filter((entry) => entry.isFile() && !entry.parentPath.endsWith("reports/demo")),
    [],
  );
});

test("stored files are for this user only", async () => {
  const { send, dir } = await start();
  await send();
  const name = join(dir, "inbox/demo", sessionId(), `${PAGE}-0.json.gz`);
  assert.equal((await stat(name)).mode & 0o777, 0o600);
  assert.equal((await stat(join(name, ".."))).mode & 0o777, 0o700);
});

test("the viewer is served under a strict policy", async () => {
  const { url } = await start();
  for (const path of ["/", "/viewer.js", "/viewer.css", "/player.js", "/player.css"]) {
    const response = await fetch(url + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-security-policy")!, /default-src 'none'/);
  }
  assert.equal((await fetch(`${url}/package.json`)).status, 404);
});

test("the recorder's own transport is understood", async () => {
  const { url, settle, read } = await start();
  const session = sessionId();
  let answered = 0;
  const transport = new Transport({
    endpoint: url,
    projectKey: "demo-public-key-0001",
    tags: { role: "staff" },
    fetch: async (to, init) => {
      const response = await fetch(to, { ...init, headers: { origin: ORIGIN } });
      answered += 1;
      return response;
    },
    beacon: () => false,
    onGiveUp: () => assert.fail("refused"),
  });
  transport.begin(session);
  transport.push(event(4, { href: "花子" }));
  transport.flush();
  while (!answered) await new Promise((done) => setTimeout(done, 5));
  await settle();
  const [stored] = await (await read(`/demo/sessions/${session}`)).json();
  assert.equal(stored.data.href, "花子");
});

test("only an app's project takes what names no origin", async () => {
  const app = project({ id: "app", key: "app-public-key-00001", origins: [], nativeApp: true });
  const { url } = await start(project(), app);
  const send = (key: string, headers = {}) =>
    fetch(`${url}/v1/chunks/${sessionId()}/${PAGE}/0?key=${key}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ v: 1, events: [event(4)] }),
    });
  const accepted = await send(app.key);
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers.get("access-control-allow-origin"), null);
  assert.equal((await send(project().key)).status, 403);
  // A page that found the app's key in the store is still a page.
  assert.equal((await send(app.key, { origin: "https://evil.example" })).status, 403);
});

test("a wildcard origin stands for subdomains only", () => {
  const wild = project({ origins: ["https://*.example.com"] });
  const cases = {
    "https://a.example.com": true,
    "https://a.b.example.com": true,
    "https://example.com": false,
    "http://a.example.com": false,
    "https://evil-example.com": false,
    "https://a.example.com.evil.net": false,
    "https://evil.net/.example.com": false,
  };
  for (const [origin, allowed] of Object.entries(cases))
    assert.equal(allowsOrigin(wild, origin), allowed, origin);
});

test("a wrong config says what is wrong", () => {
  const cases: [Partial<Project>, RegExp][] = [
    [{ id: "Bad id" }, /id must be/],
    [{ key: "short" }, /key must be/],
    [{ origins: ["https://a.example/path"] }, /origins must/],
    [{ origins: [] }, /origins must/],
    [{ nativeApp: "yes" as never }, /nativeApp must/],
    [{ retentionDays: 0 }, /retentionDays/],
    [{ maxBytesPerDay: -1 }, /maxBytesPerDay/],
  ];
  for (const [changes, message] of cases)
    assert.throws(() => checkConfig({ projects: [project(changes)] }), message);
  assert.throws(() => checkConfig({ projects: [project(), project()] }), /used twice/);
  assert.throws(() => checkConfig({}), /projects must be/);
  assert.throws(() => checkConfig({ projects: [project()], timeZone: "Tokio" }), /timeZone/);
});
