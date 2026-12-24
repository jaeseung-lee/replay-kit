import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { Transport } from "../src/transport.ts";

const settle = () => new Promise<void>((done) => setImmediate(() => setImmediate(done)));
// Compressing takes several turns of the event loop.
const until = async (done: () => boolean) => {
  const latest = performance.now() + 10_000;
  while (!done() && performance.now() < latest) await settle();
  assert.ok(done(), "nothing happened");
};

type Answer = number | "offline";

function transport(...answers: Answer[]) {
  const sent: { url: string; body: any }[] = [];
  const beacons: { url: string; body: Blob }[] = [];
  const seen = { sent, beacons, gaveUp: 0 };
  const made = new Transport({
    endpoint: "https://replay.example",
    projectKey: "a key",
    release: "r1",
    fetch: (async (url: string, init: RequestInit) => {
      const answer = answers.shift() ?? 204;
      const body = Buffer.from(await (init.body as Blob).arrayBuffer());
      sent.push({ url, body: JSON.parse(gunzipSync(body).toString()) });
      if (answer === "offline") throw new TypeError("offline");
      return { status: answer };
    }) as never,
    beacon: (url, body) => beacons.push({ url, body }) <= 2,
    onGiveUp: () => (seen.gaveUp += 1),
  });
  made.begin("20261223-aa");
  return { made, seen, sent, beacons };
}

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout"] });
});

test("sends what gathered in five seconds as one numbered chunk", async () => {
  const { made, sent } = transport();
  made.push({ n: 1 });
  made.push({ n: 2 });
  await settle();
  assert.equal(sent.length, 0);
  mock.timers.tick(5_000);
  await until(() => sent.length === 1);
  made.push({ n: 3 });
  made.flush();
  await until(() => sent.length === 2);
  assert.match(
    sent[0]!.url,
    /^https:\/\/replay\.example\/v1\/chunks\/20261223-aa\/[0-9a-f]{24}\/0\?key=a%20key$/,
  );
  assert.deepEqual(sent[0]!.body, { v: 1, release: "r1", events: [{ n: 1 }, { n: 2 }] });
  assert.equal(sent[1]!.url, sent[0]!.url.replace("/0?", "/1?"));
});

test("a chunk that failed goes again before the next one", async () => {
  const { made, sent, seen } = transport("offline", 503);
  made.push({ n: 1 });
  made.flush();
  await until(() => sent.length === 1);
  made.push({ n: 2 });
  made.flush();
  await settle();
  assert.equal(sent.length, 1);
  await settle();
  mock.timers.tick(2_000);
  await until(() => sent.length === 2);
  await settle();
  mock.timers.tick(2_000);
  await settle();
  assert.equal(sent.length, 2, "the second wait is longer");
  mock.timers.tick(2_000);
  await until(() => sent.length === 4);
  assert.deepEqual(sent.map(({ body }) => body.events[0].n), [1, 1, 1, 2]);
  assert.equal(seen.gaveUp, 0);
});

test("a refusal ends it", async () => {
  const { made, sent, seen } = transport(403);
  made.push({ n: 1 });
  made.flush();
  await until(() => seen.gaveUp === 1);
  assert.equal(sent.length, 1);
});

test("gives up once too much has piled up for a server that is away", async () => {
  const { made, seen } = transport(...Array<Answer>(50).fill("offline"));
  for (let turn = 0; turn < 60 && !seen.gaveUp; turn += 1) {
    made.push("x".repeat(100_000));
    made.flush();
    await settle();
  }
  assert.equal(seen.gaveUp, 1);
});

test("one screen larger than that limit still arrives", async () => {
  const { made, sent, seen } = transport();
  made.push("x".repeat(5_000_000));
  made.push({ n: 2 });
  made.flush();
  await until(() => sent.length === 2);
  assert.equal(seen.gaveUp, 0);
});

test("closing the page hands over the rest until the browser takes no more", () => {
  const { made, beacons } = transport();
  for (let n = 0; n < 4; n += 1) {
    made.push({ n });
    made.flush();
  }
  made.push({ n: 4 });
  made.unload();
  assert.equal(beacons.length, 3, "stops at the first refusal, so there is no gap");
  assert.equal(beacons[0]!.body.type, "text/plain");
});

test("nothing unsent survives a withdrawal", async () => {
  const { made, sent, beacons } = transport("offline");
  made.push({ n: 1 });
  made.flush();
  await until(() => sent.length === 1);
  made.push({ n: 2 });
  made.discard();
  mock.timers.tick(120_000);
  await settle();
  made.unload();
  assert.equal(sent.length, 1);
  assert.equal(beacons.length, 0);
});

test("a chunk still being compressed at a withdrawal does not go out", async () => {
  const { made, sent } = transport();
  made.push({ n: 1 });
  made.flush();
  made.discard();
  for (let turn = 0; turn < 50; turn += 1) await settle();
  assert.equal(sent.length, 0);
});
