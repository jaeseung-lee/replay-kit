import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReplayEvent } from "../src/chunk.ts";
import { studySession } from "../src/study.ts";

const APP = "https://app.example.com";

let nextId = 100;
type Attributes = Record<string, unknown>;
const el = (id: number, tagName: string, attributes: Attributes = {}, ...childNodes: unknown[]) => ({
  type: 2,
  id,
  tagName,
  attributes,
  childNodes,
});
const words = (textContent: string) => ({ type: 3, id: nextId++, textContent });

// Two rows with the same buttons, a form, and a menu.
const SAVE = 10;
const DELETE_FIRST = 21;
const DELETE_SECOND = 31;
const ICON_INSIDE = 32;
const LINK = 40;
const PLAIN = 41;
const NAME = 11;
const AGREE = 12;
const CHOSEN_TAB = 42;
const OFF = 43;
const pageOf = () => ({
  type: 0,
  id: 1,
  childNodes: [
    el(2, "html", {}, el(3, "body", {},
      el(4, "main", {},
        el(5, "form", {},
          el(NAME, "input", { type: "text" }),
          el(AGREE, "input", { type: "checkbox" }),
          el(SAVE, "button", {}, words("저장"))),
        el(6, "table", {},
          el(20, "tr", {}, el(22, "button"), el(DELETE_FIRST, "button", {}, words("** **"))),
          el(30, "tr", {}, el(33, "button"),
            el(DELETE_SECOND, "button", {},
              el(ICON_INSIDE, "svg", { class: "lucide lucide-trash size-4" })))),
        el(LINK, "a"),
        el(PLAIN, "div"),
        el(CHOSEN_TAB, "button", { role: "tab", "data-state": "active" }),
        el(OFF, "button", { disabled: "" })))),
  ],
});

/** Events written down as what happened and when, in milliseconds. */
function session(...happened: [number, ReplayEvent["type"], object][]) {
  return studySession(happened.map(([timestamp, type, data]) => ({ timestamp, type, data })));
}
const custom = (tag: string, payload: object) => ({ tag, payload });
const start = (path = "/orders"): [number, number, object][] => [
  [0, 5, custom("page", { url: APP + path })],
  [1, 4, { href: APP + path }],
  [2, 2, { node: pageOf() }],
];
const click = (at: number, id: number, x = 5): [number, number, object] => [
  at, 3, { source: 2, type: 2, id, x, y: 5 },
];
const move = (at: number): [number, number, object] => [
  at + 100, 3, { source: 1, positions: [{ x: 1, y: 1, id: 1, timeOffset: -100 }] },
];
const change = (at: number, data: object = {}): [number, number, object] => [
  at, 3, { source: 0, adds: [], removes: [], texts: [], attributes: [], ...data },
];
const input = (at: number, id: number, text = "***"): [number, number, object] => [
  at, 3, { source: 5, id, text, isChecked: false },
];
const focus = (at: number, id: number): [number, number, object] => [
  at, 3, { source: 2, type: 5, id },
];
const kinds = (...happened: [number, number, object][]) =>
  session(...start(), ...happened).findings.map(({ kind, what }) => [kind, what]);

test("a button that changes nothing is found, and named by its place", () => {
  const dead = (id: number) => kinds(click(1_000, id), move(2_000), change(9_000));
  assert.deepEqual(dead(SAVE), [["dead", `main > form > button 1 "저장" @ ${APP}/orders`]]);
  // The same button of another row has the same name. Hidden words do not count.
  assert.deepEqual(dead(DELETE_FIRST), [["dead", `main > table > tr > button 2 @ ${APP}/orders`]]);
  // The click lands on the picture inside.
  assert.deepEqual(dead(ICON_INSIDE), [
    ["dead", `main > table > tr > button 2 (lucide lucide-trash) @ ${APP}/orders`],
  ]);
});

test("a click is not blamed when it was answered, or nobody can tell", () => {
  const silent = {
    "the page changed": [click(1_000, SAVE), move(1_500), change(3_000)],
    "a request failed, which is its own problem": [
      click(1_000, SAVE),
      move(1_500),
      [3_000, 5, custom("error", { from: "uncaught", name: "E", message: "x" })],
      change(9_000),
    ],
    "the person went to another tab": [click(1_000, SAVE), move(8_000), change(9_000)],
    "it led to a screen that is not recorded": [
      click(1_000, SAVE),
      move(1_500),
      [9_000, 5, custom("page", { url: `${APP}/orders` })],
    ],
    "the recording ends": [click(1_000, SAVE), move(1_500)],
    "a link": [click(1_000, LINK), move(2_000), change(9_000)],
    "not a button": [click(1_000, PLAIN), move(2_000), change(9_000)],
    "the tab that is open": [click(1_000, CHOSEN_TAB), move(2_000), change(9_000)],
    "a disabled button": [click(1_000, OFF), move(2_000), change(9_000)],
    "a field": [click(1_000, NAME), move(2_000), change(9_000)],
  } as Record<string, [number, number, object][]>;
  for (const [name, happened] of Object.entries(silent))
    assert.deepEqual(kinds(...happened).filter(([kind]) => kind !== "error"), [], name);
});

test("clicking again and again without an answer is one problem", () => {
  const again = (id: number, times: number, gap = 300) =>
    Array.from({ length: times }, (_, n) => click(1_000 + n * gap, id));
  const name = `main > form > button 1 "저장" @ ${APP}/orders`;
  assert.deepEqual(kinds(...again(SAVE, 5), move(3_000), change(9_000)), [["rage", name]]);
  assert.deepEqual(kinds(...again(SAVE, 3, 1_100), change(4_000)), [], "slowly");
  assert.deepEqual(kinds(...again(PLAIN, 3), change(2_000)), [], "a text being selected");
  assert.equal(kinds(...again(PLAIN, 4), change(2_000)).length, 1);
  // A button that counts up, such as "one more".
  const counting = again(SAVE, 5).flatMap((one) => [one, change(one[0] + 50)]);
  assert.deepEqual(kinds(...counting), []);
});

test("a click beside everything is not named after something in the page", () => {
  const { findings } = session(
    ...start(),
    click(1_000, 2),
    [1_010, 5, custom("error", { from: "uncaught", name: "E", message: "x" })],
  );
  assert.equal(findings[0]!.trail[1]!.on, "html 1");
});

test("names follow the page as it changes", () => {
  const added = { ...el(50, "button", {}, words("새로 만들기")) };
  const happened = [
    change(500, {
      adds: [{ parentId: 5, nextId: SAVE, node: added }],
      removes: [{ parentId: 6, id: 20 }],
      attributes: [{ id: OFF, attributes: { disabled: null } }],
    }),
    click(1_000, SAVE), move(1_500), change(4_000),
    click(5_000, 50), move(5_500), change(9_000),
    click(10_000, OFF), move(10_500), change(14_000),
    // It was in the row that is gone.
    click(15_000, DELETE_FIRST), move(15_500), change(19_000),
  ];
  assert.deepEqual(kinds(...happened).map(([, what]) => what.split(" @")[0]), [
    'main > form > button 2 "저장"',
    'main > form > button 1 "새로 만들기"',
    "main > button 1",
  ]);
});

test("errors and requests are told by what they say, not by where they are", () => {
  const frame = { fn: "save", file: `${APP}/app-1a2b.js`, line: 3, column: 14 };
  const { findings } = session(
    ...start(),
    click(1_000, SAVE),
    [1_010, 5, custom("error", { from: "uncaught", name: "TypeError", message: "x is null", frames: [frame] })],
    [1_020, 5, custom("error", { from: "console", name: "", message: "", frames: [frame] })],
    [1_030, 5, custom("request", { method: "POST", url: `${APP}/api/orders/:id`, status: 500, ms: 40 })],
    [1_040, 5, custom("request", { method: "GET", url: `${APP}/api/me`, status: 401, ms: 40 })],
    [1_050, 5, custom("request", { method: "GET", url: `${APP}/api/me`, status: 0, ms: 40 })],
    [1_060, 5, custom("request", { method: "GET", url: `${APP}/api/slow`, status: 200, ms: 12_000 })],
  );
  assert.deepEqual(
    findings.map(({ kind, level, what }) => [kind, level, what]),
    [
      ["error", 3, "TypeError: x is null"],
      ["error", 1, `error at save ${APP}/app-1a2b.js:3:14`],
      ["request", 3, `POST ${APP}/api/orders/:id → 500`],
      ["request", 1, `GET ${APP}/api/me → 401`],
      ["request", 2, `GET ${APP}/api/me → no answer`],
      ["slow", 1, `GET ${APP}/api/slow`],
    ],
  );
  assert.deepEqual(findings[0]!.code, [`save ${APP}/app-1a2b.js:3:14`]);
  assert.deepEqual(findings[0]!.trail, [
    { at: 0, did: "page", on: `${APP}/orders` },
    { at: 1_000, did: "click", on: 'main > form > button 1 "저장"' },
    { at: 1_010, did: "error", on: "TypeError: x is null" },
  ]);
});

test("visits say how long a screen was open and whether it ended in typing", () => {
  const next = (at: number): [number, number, object] => [
    at, 5, custom("page", { url: `${APP}/next` }),
  ];
  const typing = [focus(2_000, NAME), input(2_500, NAME)];
  const { visits } = session(...start(), ...typing, next(3_000), change(4_000));
  assert.deepEqual(visits, [
    { url: `${APP}/orders`, at: 0, until: 2_500, endsTyping: true },
    { url: `${APP}/next`, at: 3_000, until: 4_000, endsTyping: false },
  ]);
  const ends = (...happened: [number, number, object][]) =>
    session(...start(), ...happened).visits.at(-1)!.endsTyping;
  assert.equal(ends(...typing, change(3_000)), true);
  assert.equal(ends(...typing, click(3_000, SAVE), input(3_100, NAME, "")), false);
  assert.equal(ends(input(100, NAME)), false, "the page filled it in");
  assert.equal(ends(focus(2_000, AGREE), click(2_001, AGREE), input(2_002, AGREE, "on")), false);
});

test("a recording made to hurt the server is read in little time", () => {
  const many = 200_000;
  const wide = el(2, "div");
  wide.childNodes = Array.from({ length: many }, (_, n) => el(n + 10, "button"));
  let deep: any = el(9, "button");
  for (let id = many + 20; id < many + 5_000; id += 1) deep = el(id, "div", {}, deep);
  const began = performance.now();
  const flood = Array.from({ length: many }, (_, n): [number, number, object] =>
    n % 2 ? click(3 + n, 10 + n) : change(3 + n, { adds: [{ parentId: 2, nextId: 10, node: el(10 + n, "b") }] }),
  );
  studySession(
    [...start().slice(0, 1), [1, 2, { node: wide }] as const, ...flood].map(
      ([timestamp, type, data]) => ({ timestamp, type, data }),
    ),
  );
  session([0, 2, { node: deep }], click(1, 9), move(1_000), change(9_000));
  // Itself inside itself, twice the same, no shape at all.
  const strange = [
    { parentId: 5, node: el(4, "div", {}, el(4, "div")) },
    { parentId: 4, node: el(4, "div") },
    { parentId: "x", node: { id: "x" } },
    { node: null },
    null,
  ];
  session(...start(), change(5, { adds: strange, removes: [null, { id: 1 }] }), click(6, 4), [7, 3, []]);
  assert.ok(performance.now() - began < 5_000, `${performance.now() - began} ms`);
});
