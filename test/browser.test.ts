// Drives the example in a real Chrome and reads what the server stored.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { type Browser, chromium, type Page } from "playwright-core";
import { startExample } from "../examples/basic/serve.ts";

// Typed by the person, or written in the example's pages.
const TYPED = ["Hanako-typed", "pw-typed", "memo-typed"];
const PRIVATE = [...TYPED, "SECRET", "야마다", "하나코", "1234-5678"];

let browser: Browser;
before(async () => {
  browser = await chromium.launch({ channel: "chrome" });
});
after(() => browser?.close());

const unpack = (body: Buffer) =>
  (body[0] === 0x1f ? gunzipSync(body) : body).toString("utf8");

/** An example app, a server and a browser profile that no other test shares. */
async function open(t: TestContext) {
  const example = await startExample();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(async () => {
    await context.close();
    await example.close();
  });

  // Every request to the replay server, unpacked.
  const bodies: string[] = [];
  context.on("request", (request) => {
    if (!request.url().startsWith(`${example.replayUrl}/v1/chunks/`)) return;
    const body = request.postDataBuffer();
    if (body) bodies.push(request.url() + unpack(body));
  });
  const page = await context.newPage();
  await page.goto(example.appUrl);

  const api = (path: string) =>
    fetch(`${example.replayUrl}/v1/projects/demo/sessions${path}`, {
      headers: { authorization: `Bearer ${example.adminToken}` },
    });
  return {
    example,
    page,
    bodies,
    api,
    async sessions() {
      await example.replay.maintain(Date.now() + 60 * 60_000);
      return (await (await api("")).json()) as any[];
    },
    async stored(): Promise<string> {
      const entries = await readdir(example.dataDir, { recursive: true, withFileTypes: true });
      const texts = entries
        .filter((entry) => entry.isFile())
        .map(async ({ parentPath, name }) => unpack(await readFile(join(parentPath, name))));
      return (await Promise.all(texts)).join("\n");
    },
  };
}

const recording = (page: Page) =>
  page.waitForRequest((request) => request.url().includes("/v1/chunks/"), { timeout: 15_000 });

/** Leaving makes the recorder hand over the rest. */
async function leave(page: Page) {
  await page.goto("about:blank");
  await page.waitForTimeout(500);
}

describe("in Chrome", { concurrency: true }, () => {
  test("records what a person did, and nothing they entered", async (t) => {
    const { example, page, bodies, api, sessions, stored } = await open(t);
    await page.waitForTimeout(300);
    assert.equal(bodies.length, 0, "nothing goes out before the person agrees");

    const first = recording(page);
    await page.click("#agree");
    await page.fill("[name=name]", TYPED[0]!);
    await page.fill("[name=password]", TYPED[1]!);
    await page.fill("[name=memo]", TYPED[2]!);
    await page.check("[name=gift]");
    await page.click("form button:not([type])");
    await page.waitForSelector(".failed");
    await page.click("#crash");
    await first;
    await page.click("text=주문 1042");
    await page.waitForSelector("text=SECRET-added");
    // A second page load in the same tab goes on with the same session.
    await page.reload();
    await page.waitForTimeout(500);
    await leave(page);

    const everything = bodies.join("\n") + (await stored());
    for (const words of PRIVATE) assert.ok(!everything.includes(words), `leaked: ${words}`);
    for (const words of ["새 주문", "받는 사람", "저장하지 못했습니다", "미리보기", "주문 상세", '"placeholder":"이름"'])
      assert.ok(everything.includes(words), `the page's own words are shown: ${words}`);

    const [summary, ...others] = await sessions();
    assert.equal(others.length, 0, "one session");
    assert.equal(summary.missingChunks, 0);
    assert.equal(summary.errors, 1);
    assert.equal(summary.failedRequests, 1);
    assert.ok(summary.clicks >= 4 && summary.inputs >= 4);
    assert.deepEqual(
      summary.pages.map(({ url }: { url: string }) => new URL(url).pathname),
      ["/", "/orders/:id", "/orders/:id"],
    );

    const events = (await (await api(`/${summary.session}`)).json()) as any[];
    const signal = (tag: string) =>
      events.find(({ type, data }) => type === 5 && data.tag === tag).data.payload;
    const { frames, ...error } = signal("error");
    assert.deepEqual(error, {
      from: "uncaught",
      name: "TypeError",
      message: 'Cannot save order for [email]: "..."',
    });
    assert.match(frames[0].file, /\/app\.js$/);
    const { ms, ...request } = signal("request");
    assert.deepEqual(request, {
      method: "POST",
      url: `${example.appUrl}/api/orders/:id`,
      status: 500,
    });
    assert.equal(events.filter(({ type }) => type === 2).length, 2, "a snapshot per page load");
  });

  test("a request whose answer the browser hides is not a failed one", async (t) => {
    const { page, api, sessions } = await open(t);
    await page.route("https://other.example/**", (route) =>
      route.request().url().includes("blocked") ? route.abort() : route.fulfill({ body: "" }),
    );
    await page.click("#agree");
    await recording(page);
    const kinds = await page.evaluate(async () => {
      const ask = (path: string, mode: RequestMode) =>
        fetch(`https://other.example/${path}`, { method: "POST", mode }).then(
          ({ type }) => type,
          () => "refused",
        );
      return [
        await ask("analytics", "no-cors"),
        await fetch(new Request("https://other.example/analytics", { mode: "no-cors" })).then(
          ({ type }) => type,
        ),
        await ask("analytics/blocked", "no-cors"),
        await ask("payment/blocked", "cors"),
      ];
    });
    assert.deepEqual(kinds, ["opaque", "opaque", "refused", "refused"]);
    await leave(page);

    const [summary] = await sessions();
    const events = (await (await api(`/${summary.session}`)).json()) as any[];
    assert.deepEqual(
      events
        .filter(({ type, data }) => type === 5 && data.tag === "request")
        .map(({ data }) => [data.payload.url, data.payload.status]),
      [["https://other.example/payment/blocked", 0]],
    );
  });

  test("a private screen is never recorded, and recording goes on after it", async (t) => {
    const { page, api, sessions } = await open(t);
    await page.click("#agree");
    await recording(page);
    await page.click("text=개인정보 화면");
    await page.waitForSelector(".private-screen");
    await page.mouse.move(200, 200);
    await page.waitForTimeout(300);
    await page.goBack();
    await page.waitForSelector("form");
    await page.waitForTimeout(1_500);
    await page.goForward();
    await page.waitForSelector(".private-screen");
    await page.waitForTimeout(300);
    await leave(page);

    const [summary] = await sessions();
    assert.deepEqual(
      summary.pages.map(({ url }: { url: string }) => new URL(url).pathname),
      ["/", "/"],
    );
    const text = await (await api(`/${summary.session}`)).text();
    assert.ok(!text.includes("private-screen"), "not even its structure");
  });

  test("a withdrawal stops it at once and puts the page back", async (t) => {
    const { example, page, bodies } = await open(t);
    const functions = () =>
      page.evaluate(() =>
        [fetch, console.error, history.pushState, XMLHttpRequest.prototype.send]
          .map((item) => /native code/.test(Function.prototype.toString.call(item))),
      );
    await page.click("#agree");
    await recording(page);
    assert.ok((await functions()).includes(false));
    const before = bodies.length;
    await page.fill("[name=memo]", "x");
    await page.click("#withdraw");
    assert.deepEqual(await functions(), [true, true, true, true]);
    await page.click("#dead");
    const nextPage = await page.context().newPage();
    await nextPage.goto(example.appUrl);
    await nextPage.click("#dead");
    // Longer than the recorder waits before it sends.
    await page.waitForTimeout(6_000);
    await leave(page);
    await leave(nextPage);
    assert.equal(bodies.length, before);
  });

  test("half an hour without anyone starts a new session that plays by itself", async (t) => {
    const { page, api, sessions } = await open(t);
    await page.clock.install();
    await page.click("#agree");
    await recording(page);
    await page.clock.fastForward(31 * 60_000);
    // The page changes by itself, and nobody is there to see it.
    await page.evaluate(() => document.body.append("alone"));
    await page.waitForTimeout(200);
    await page.click("#dead");
    await leave(page);

    const found = await sessions();
    assert.equal(found.length, 2);
    for (const { session, missingChunks, endedAt, startedAt } of found) {
      assert.equal(missingChunks, 0);
      assert.ok(endedAt - startedAt < 60_000, "the empty half hour is in neither");
      const events = (await (await api(`/${session}`)).json()) as any[];
      assert.equal(events.filter(({ type }) => type === 2).length, 1, "its own snapshot");
    }
    assert.ok(found[0].clicks >= 1, "the click that ended the silence is there");
  });

  test("the viewer lists a session and plays it", async (t) => {
    const { example, page, sessions } = await open(t);
    await page.click("#agree");
    await page.waitForTimeout(500);
    await page.fill("[name=name]", TYPED[0]!);
    await page.click("form button:not([type])");
    await page.waitForSelector(".failed");
    await page.click("#crash");
    await page.waitForTimeout(500);
    await leave(page);
    assert.equal((await sessions()).length, 1);

    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(String(error)));
    page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
    await page.goto(example.replayUrl);
    await page.fill("#token", example.adminToken);
    await page.click("#login button");
    await page.click("#sessions button");
    const replayed = page.frameLocator("#player iframe");
    await page.click("#moments button:has-text('TypeError')");
    await replayed.locator("h1:has-text('새 주문')").waitFor({ timeout: 5_000 });
    assert.equal(await replayed.locator("[name=name]").count(), 0, "names are not kept");
    await page.click(".rr-controller button");
    while ((await replayed.locator("input").first().inputValue()) !== "***")
      await page.waitForTimeout(50);
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
    assert.deepEqual(problems, []);
  });

  test("the day's report finds what went wrong and leads to its replay", async (t) => {
    const { example, page, sessions, stored } = await open(t);
    await page.click("#agree");
    await recording(page);
    // Pressed, and the person waits for something to happen.
    await page.click("#dead");
    await page.waitForTimeout(600);
    await page.mouse.move(300, 300);
    await page.waitForTimeout(2_500);
    await page.click("h1");
    await page.fill("[name=name]", TYPED[0]!);
    await page.click("form button:not([type])");
    await page.waitForSelector(".failed");
    // The viewer opens a second early, when the failure must be on the screen.
    await page.waitForTimeout(1_200);
    await page.click("#crash");
    await page.click("text=주문 1042");
    await page.waitForTimeout(300);
    await page.click("text=새 주문");
    await page.waitForSelector("form");
    await page.waitForTimeout(300);
    // Nobody waits for this one.
    await page.click("#dead", { clickCount: 4, delay: 20 });
    await page.waitForTimeout(500);
    await leave(page);

    const [summary] = await sessions();
    const today = new Date().toISOString().slice(0, 10);
    const report = (await (
      await fetch(`${example.replayUrl}/v1/projects/demo/reports/${today}`, {
        headers: { authorization: `Bearer ${example.adminToken}` },
      })
    ).json()) as any;
    assert.deepEqual(
      report.problems.map(({ kind, what, sessions }: any) => [kind, what, sessions]).sort(),
      [
        ["dead", `main > form > button 3 "반응 없는 버튼" @ ${example.appUrl}/`, 1],
        ["error", 'TypeError: Cannot save order for [email]: "..."', 1],
        ["rage", `main > form > button 3 "반응 없는 버튼" @ ${example.appUrl}/`, 1],
        ["request", `POST ${example.appUrl}/api/orders/:id → 500`, 1],
      ],
    );
    const momentsOf = (wanted: string) =>
      report.problems.find(({ kind }: any) => kind === wanted).moments;
    assert.deepEqual(
      momentsOf("request")[0].trail.slice(-4).map(({ did, on }: any) => [did, on]),
      [
        ["click", 'main > h1 1 "새 주문"'],
        ["input", "main > form > input 1"],
        ["click", 'main > form > button 1 "저장"'],
        ["request", `POST ${example.appUrl}/api/orders/:id → 500`],
      ],
    );
    assert.deepEqual(
      report.moves.map(({ from, to }: any) => [from, to].map((url) => new URL(url).pathname)),
      [["/", "/orders/:id"], ["/orders/:id", "/"]],
    );
    const everything = JSON.stringify(report) + (await stored());
    for (const words of PRIVATE) assert.ok(!everything.includes(words), `leaked: ${words}`);

    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(String(error)));
    page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
    await page.goto(`${example.replayUrl}/#project=demo&report=${today}`);
    await page.fill("#token", example.adminToken);
    await page.click("#login button");
    const found = page.locator(".found", { has: page.locator(".what:has-text('TypeError')") });
    await found.locator("summary").click();
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT, fullPage: true });
    await found.locator("button").click();
    const replayed = page.frameLocator("#player iframe");
    await replayed.locator("p.failed").waitFor({ timeout: 5_000 });
    // The same moment by its link, as the morning's message has it.
    await page.goto("about:blank");
    await page.goto(
      `${example.replayUrl}/#project=demo&session=${summary.session}&at=${momentsOf("error")[0].at}`,
    );
    await replayed.locator("p.failed").waitFor({ timeout: 5_000 });
    assert.deepEqual(problems, []);
  });
});
