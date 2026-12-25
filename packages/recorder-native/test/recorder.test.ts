import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, beforeEach, mock, test } from "node:test";
import { studySession } from "../../server/src/study.ts";
import { Element, native } from "./fake-react-native.ts";

const fake = new URL("./fake-react-native.ts", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "react-native" ? { url: fake, shortCircuit: true } : next(specifier, context),
});

const ENDPOINT = "https://replay.example.com";
const sent: { url: string; body: any }[] = [];
let answer = async (): Promise<Response> => new Response(null, { status: 204 });
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (!url.startsWith(ENDPOINT)) return new Response("", { status: 500 });
  sent.push({ url, body: JSON.parse(String(init?.body)) });
  return answer();
};
// React Native has it, Node does not.
globalThis.XMLHttpRequest = class {
  open() {}
  send() {}
} as never;
let onRejection: (id: number, error: unknown) => void = () => {};
Object.assign(globalThis, {
  HermesInternal: {
    enablePromiseRejectionTracker(options: { onUnhandled: typeof onRejection }) {
      onRejection = options.onUnhandled;
    },
  },
});
const consoleError = console.error;
console.error = () => {};
after(() => {
  console.error = consoleError;
});

const { appFrames, createNativeReplay } = await import("../src/index.ts");

const press = { onClick() {} };
const apply = new Element("View", press, [new Element("Paragraph", {}, "申し込む")]);
const cancel = new Element("View", press, [new Element("Paragraph", {}, "Cancel Hanako")]);
const root = new Element("View", {}, [apply, cancel]);

let replay: ReturnType<typeof createNativeReplay>;
const events = () => sent.flatMap(({ body }) => body.events);
const own = (tag: string) =>
  events().filter(({ data }) => data.tag === tag).map(({ data }) => data.payload);
/** Lets the promises run, too. */
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= 50) {
    mock.timers.tick(50);
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  }
};
const tap = (target: Element) => {
  const event = { target, nativeEvent: { pageX: 10, pageY: 10 } };
  replay.rootProps.onTouchStartCapture(event);
  replay.rootProps.onTouchEndCapture(event);
};
const begin = async (path = "/campaign/42", options = {}) => {
  replay = createNativeReplay({
    endpoint: ENDPOINT,
    projectKey: "demo-public-key-0001",
    app: "demo",
    shouldRecord: (path) => !path.startsWith("/login"),
    ...options,
  });
  replay.rootProps.ref(root);
  replay.showScreen(path);
  replay.start();
  await pass(200);
};

beforeEach(() => {
  replay?.stop();
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 24) });
  sent.length = 0;
  native.told.length = 0;
  answer = async () => new Response(null, { status: 204 });
});
after(() => replay.stop());

test("a visit to an app is studied like one to a web page", async () => {
  await begin("/campaign/42", { privateWords: new Set(["Hanako"]) });
  tap(cancel);
  await pass(1_000);
  await fetch("https://api.example.com/campaign/42/apply?name=hanako", { method: "POST" });
  replay.showScreen("/campaign/42/review");
  await pass(11_000);

  const { visits, findings } = studySession(events());
  assert.deepEqual(
    visits.map(({ url }) => url),
    ["app://demo/campaign/:id", "app://demo/campaign/:id/review"],
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.what, "POST https://api.example.com/campaign/:id/apply → 500");
  assert.ok(findings[0]!.trail.some(({ did, on }) => did === "click" && on === 'button 2 "Cancel"'));
  assert.match(JSON.stringify(sent), /申し込む/);
  assert.doesNotMatch(JSON.stringify(sent), /hanako/i);
});

test("a private screen is neither looked at nor told", async () => {
  await begin("/login");
  tap(apply);
  console.error(new Error("wrong password"));
  await pass(15_000);
  assert.equal(sent.length, 0);

  replay.showScreen("/home");
  await pass(15_000);
  assert.deepEqual(own("page"), [{ url: "app://demo/home" }]);
  assert.equal(own("error").length, 0);

  const count = events().length;
  replay.showScreen("/login/code");
  tap(apply);
  await pass(15_000);
  assert.equal(events().length, count);
});

test("nothing is recorded where the app cannot say whether it may", async () => {
  await begin("/home", {
    shouldRecord() {
      throw new Error("no");
    },
  });
  await pass(15_000);
  assert.equal(sent.length, 0);
});

test("stopping sends nothing more and puts all back", async () => {
  const before = [globalThis.fetch, console.error];
  await begin();
  replay.stop();
  tap(apply);
  console.error("later");
  await pass(15_000);
  assert.equal(sent.length, 0);
  assert.deepEqual([globalThis.fetch, console.error], before);
});

const crash = {
  isFatal: true,
  message: "TypeError: x is 'Hanako Sato'\n\nThis error is located at: Hanako",
  originalMessage: "x is 'Hanako Sato'",
  name: "TypeError",
  extraData: { rawStack: "TypeError: x\n    at press (address at /a/main.jsbundle:1:234)" },
};

test("a crash is told before the app closes", async () => {
  let arrive = (_: Response) => {};
  answer = () => new Promise((done) => (arrive = done));
  await begin();
  tap(apply);
  console.error(new TypeError("x is 'Hanako Sato'"));
  native.reportException(crash);
  await pass(300);
  assert.equal(native.told.length, 0);
  assert.deepEqual(own("error"), [
    {
      from: "uncaught",
      name: "TypeError",
      message: "x is '...'",
      frames: [{ fn: "press", file: "main.jsbundle", line: 1, column: 234 }],
    },
  ]);

  arrive(new Response(null, { status: 204 }));
  await pass(100);
  assert.deepEqual(native.told, [crash]);
});

test("a crash does not wait long for a slow network", async () => {
  answer = () => new Promise(() => {});
  await begin();
  native.reportException(crash);
  await pass(1_400);
  assert.equal(native.told.length, 0);
  await pass(300);
  assert.equal(native.told.length, 1);
});

test("other errors pass at once", async () => {
  await begin();
  native.reportException({ ...crash, isFatal: false });
  assert.equal(native.told.length, 1);
  onRejection(1, new Error("no answer"));
  console.error("Hanako's own words", new Error("known"));
  await pass(11_000);
  assert.deepEqual(
    own("error").map(({ from, message }) => [from, message]),
    [["promise", "no answer"], ["console", "known"]],
  );
});

test("a sign nobody touches tells only what goes wrong", async () => {
  await begin("/", { unattended: true });
  mock.timers.tick(6 * 60 * 60_000);
  await pass(100);
  const quiet = events().length;
  console.error(new Error("no picture"));
  await pass(11_000);
  assert.ok(events().length > quiet);
  assert.equal(own("error").length, 1);
  assert.doesNotMatch(JSON.stringify(events()), /button/);
});

test("Hermes stacks are read, whichever way they are written", () => {
  const stack = [
    "Error: at /Users/hana/x.js:1:2",
    "    at press (address at /private/var/containers/8A/Demo.app/main.jsbundle:1:234)",
    "    at async load (http://localhost:8081/index.bundle//&platform=ios:7:8)",
    "render@index.android.bundle:3:4",
    "    at apply (native)",
  ].join("\n");
  assert.deepEqual(
    appFrames(stack).map(({ fn, file, line, column }) => `${fn} ${file}:${line}:${column}`),
    ["press main.jsbundle:1:234", "load ios:7:8", "render index.android.bundle:3:4"],
  );
  assert.deepEqual(appFrames(undefined), []);
});
