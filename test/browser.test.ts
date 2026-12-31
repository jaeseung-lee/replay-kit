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
  // By itself this Chrome says it is headless, and bots are not recorded. A name
  // given to a page later would be missing from what the page sends as it closes.
  const name = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
  browser = await chromium.launch({ channel: "chrome", args: [`--user-agent=${name}`] });
});
after(() => browser?.close());

const unpack = (body: Buffer) =>
  (body[0] === 0x1f ? gunzipSync(body) : body).toString("utf8");

/** An example app, a server and a browser profile that no other test shares. */
async function open(t: TestContext, userAgent?: string) {
  const example = await startExample();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, userAgent });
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
  test("stops at once for a bot, and leaves the page as it was", async (t) => {
    const errors: Error[] = [];
    const { page, sessions } = await open(t, "Examplebot/1.0");
    page.on("pageerror", (error) => errors.push(error));
    let sent = 0;
    page.on("request", (request) => {
      if (request.url().includes("/v1/chunks/")) sent += 1;
    });
    const answered = page.waitForResponse((response) => response.url().includes("/v1/chunks/"));
    await page.click("#agree");
    const refused = await answered;
    assert.equal(refused.status(), 403);
    await page.mouse.move(200, 200, { steps: 5 });
    // Longer than the recorder keeps events before it sends them.
    await page.waitForTimeout(6_000);
    await leave(page);
    assert.equal(sent, 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(await sessions(), []);
  });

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

  test("the replay is laid out as the page was", async (t) => {
    const { example, page, bodies, sessions } = await open(t);
    const boxes = () =>
      [...document.querySelectorAll<HTMLElement>("main *")].map((element) => {
        const { width, height } = element.getBoundingClientRect();
        return `${element.tagName} ${Math.round(width)}x${Math.round(height)}`;
      });
    await page.evaluate(() => {
      document.head.insertAdjacentHTML(
        "beforeend",
        `<style>
          .switch { display: block; }
          .switch[data-size="sm"] { width: 24px; height: 14px; }
          .switch[data-size="sm"][aria-checked="true"] { width: 30px; }
          .fill { position: relative; width: 90px; height: 60px; }
          textarea.grows { field-sizing: content; }
        </style>`,
      );
      document.querySelector("#screen")!.innerHTML = `
        <h1>배치</h1>
        <span class="switch" role="switch" data-size="sm" aria-checked="false" aria-label="SECRET"></span>
        <div class="late" data-late="wide">나중에 온 스타일</div>
        <picture><img id="slow" alt="SECRET" /></picture>
        <div class="fill"><img style="position: absolute; inset: 0; width: 100%; height: 100%" /></div>
        <video controls width="160" height="90"></video>
        <textarea class="grows"></textarea>`;
    });
    await page.click("#agree");
    await recording(page);
    await page.fill("textarea", "memo-typed\n".repeat(6));
    await page.evaluate(async () => {
      document.querySelector(".switch")!.setAttribute("aria-checked", "true");
      const picture = document.querySelector<HTMLImageElement>("#slow")!;
      picture.src = `data:image/svg+xml,${encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"/>',
      )}`;
      await picture.decode();
      const style = document.createElement("style");
      style.textContent = '[data-late="wide"] { width: 333px; height: 44px; }';
      document.head.append(style);
    });
    // The viewer opens a moment a second early.
    await page.waitForTimeout(1_500);
    const live = await page.evaluate(boxes);
    for (const box of ["SPAN 30x14", "DIV 333x44", "IMG 120x80", "IMG 90x60", "VIDEO 160x90"])
      assert.ok(live.includes(box), `the page itself has ${box}: ${live}`);
    const at = await page.evaluate(() => {
      setTimeout(() => {
        throw new TypeError("here");
      });
      return Date.now();
    });
    await page.waitForTimeout(100);
    await leave(page);
    for (const words of ["SECRET", "memo-typed"])
      assert.ok(!bodies.join("\n").includes(words), `leaked: ${words}`);

    const [summary] = await sessions();
    await page.goto(`${example.replayUrl}/#project=demo&session=${summary.session}&at=${at}`);
    await page.fill("#token", example.adminToken);
    await page.click("#login button");
    const replayed = page.frameLocator("#player iframe");
    await replayed.locator("h1:has-text('배치')").waitFor({ timeout: 5_000 });
    await page.waitForTimeout(300);
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
    assert.deepEqual(await replayed.locator("body").evaluate(boxes), live);
  });

  test("the mouse goes where the person's went", async (t) => {
    const { example, page, api, sessions } = await open(t);
    await page.click("#agree");
    await recording(page);
    const at = Date.now();
    const path: string[] = [];
    for (let step = 0; step <= 20; step++) {
      const [x, y] = [100 + step * 40, 200 + step * 20];
      await page.mouse.move(x, y);
      path.push(`${x},${y}`);
      // rrweb notes a place every 50 ms.
      await page.waitForTimeout(60);
    }
    // It sends the places together, every half second.
    await page.waitForTimeout(700);
    await leave(page);

    const [summary] = await sessions();
    const events = (await (await api(`/${summary.session}`)).json()) as any[];
    const recorded = events
      .filter(({ type, data }) => type === 3 && data.source === 1)
      .flatMap(({ data }) => data.positions.map(({ x, y }: any) => `${x},${y}`));
    assert.deepEqual(recorded, path);

    // The viewer opens a moment a second early.
    const link = `#project=demo&session=${summary.session}&at=${at + 1_000}`;
    await page.goto(`${example.replayUrl}/${link}`);
    await page.fill("#token", example.adminToken);
    await page.click("#login button");
    await page.click(".rr-controller button");
    const seen = new Set<string>();
    while (!seen.has(path.at(-1)!)) {
      const place = await page.evaluate(() => {
        const { left, top } = document.querySelector<HTMLElement>(".replayer-mouse")!.style;
        return left && `${parseFloat(left)},${parseFloat(top)}`;
      });
      if (place) seen.add(place);
      if (process.env.SCREENSHOT && place === path[15])
        await page.screenshot({ path: process.env.SCREENSHOT });
      await page.waitForTimeout(20);
    }
    assert.ok(seen.size > 5, `it moves step by step: ${[...seen]}`);
    for (const place of seen) assert.ok(path.includes(place), `the person was never at ${place}`);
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
