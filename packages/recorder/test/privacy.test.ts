import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSanitizer,
  maskAddress,
  maskText,
  maskUrl,
  scrubMessage,
  stackFrames,
} from "../src/privacy.ts";

const sanitize = createSanitizer({
  maskUrl,
  keepAttributes: ["data-kept"],
  isStyle: (id) => id === 9,
});
const at = { timestamp: 1 };
const mutation = (change: object) =>
  sanitize({
    ...at,
    type: 3,
    data: { source: 0, adds: [], removes: [], texts: [], attributes: [], ...change },
  } as never) as any;

test("text keeps its shape only", () => {
  assert.equal(maskText("Hana 花子 1!"), "**** ＊＊ **");
});

test("addresses keep plain words of the path only", () => {
  const cases = {
    "https://a.example/ja-JP/orders/1042?name=x#y": "https://a.example/ja-JP/orders/:id",
    "https://a.example/v1/invite/AB12": "https://a.example/v1/invite/:id",
    "https://a.example/u/%E8%8A%B1%E5%AD%90": "https://a.example/u/:id",
    "https://a.example/t/abcdefghijabcdefghijabcdefghijk": "https://a.example/t/:id",
    "mailto:hana@example.com": "mailto:",
    "not an address": "",
  };
  for (const [address, expected] of Object.entries(cases))
    assert.equal(maskAddress(address, maskUrl), expected);
});

test("error messages lose what people typed and keep what the code says", () => {
  const cases = {
    "Cannot read properties of undefined (reading 'items')":
      "Cannot read properties of undefined (reading 'items')",
    "Minified React error #418; visit https://react.dev/errors/418?args[]=Hana":
      "Minified React error #418; visit https://react.dev/errors/:id",
    'Unexpected token \'h\', "hello from Hana" is not valid JSON':
      "Unexpected token 'h', \"...\" is not valid JSON",
    "No user hana@example.com, tel 090-1234-5678": "No user [email], tel [number]",
    "GET /api/users/42?q=Hana failed": "GET /api/users/:id failed",
    "야마다 not found": "* not found",
  };
  for (const [message, expected] of Object.entries(cases))
    assert.equal(scrubMessage(message), expected);
});

test("a stack keeps code locations in Chrome, Firefox and Safari form", () => {
  const frames = stackFrames(
    [
      "TypeError: secret words",
      "    at save (https://a.example/_next/static/ab12.js?v=1:10:20)",
      "    at https://a.example/orders/1042:3:4",
      "submit@https://a.example/app.js:5:6",
      "    at native code",
    ].join("\n"),
  );
  assert.deepEqual(frames, [
    { fn: "save", file: "https://a.example/_next/static/ab12.js", line: 10, column: 20 },
    { fn: "", file: "https://a.example/orders/:id", line: 3, column: 4 },
    { fn: "submit", file: "https://a.example/app.js", line: 5, column: 6 },
  ]);
});

test("text rrweb failed to hide is hidden here", () => {
  const { data } = mutation({
    adds: [{ parentId: 1, nextId: null, node: { id: 2, type: 3, textContent: "Hana" } }],
    texts: [{ id: 3, value: "Hana" }],
  });
  assert.equal(data.adds[0].node.textContent, "****");
  assert.equal(data.texts[0].value, "****");
});

test("styles keep working without their addresses", () => {
  const css = "a{color:red;background:url(/x?SECRET)}b{src:url(data:font/x)}";
  const { data } = mutation({
    adds: [{ parentId: 9, nextId: null, node: { id: 2, type: 3, textContent: css } }],
    attributes: [
      { id: 1, attributes: { style: { background: "url('/x?SECRET')", color: ["red", "important"], top: false } } },
    ],
  });
  assert.equal(
    data.adds[0].node.textContent,
    "a{color:red;background:none}b{src:url(data:font/x)}",
  );
  assert.deepEqual(data.attributes[0].attributes.style, {
    background: "none",
    color: ["red", "important"],
    top: false,
  });
});

test("only attributes that shape the layout stay", () => {
  const attributes = {
    class: "row",
    "data-kept": "1",
    title: "SECRET",
    href: "/SECRET",
    "data-name": "SECRET",
    "aria-label": "SECRET",
    rr_src: "/SECRET",
    value: "SECRET",
    placeholder: "Hana",
  };
  const { data } = mutation({ attributes: [{ id: 1, attributes }] });
  assert.deepEqual(data.attributes[0].attributes, {
    class: "row",
    "data-kept": "1",
    value: "***",
    placeholder: "****",
  });
});

test("event kinds that are not on the list are dropped", () => {
  const event = (type: number, data: object) => sanitize({ ...at, type, data } as never);
  assert.equal(event(6, { plugin: "x", payload: "SECRET" }), null);
  assert.equal(event(3, { source: 9, id: 1 }), null);
  assert.equal(event(3, { source: 11, payload: ["SECRET"] }), null);
  assert.deepEqual(event(3, { source: 5, id: 1, text: "SECRET", isChecked: false }), {
    ...at,
    type: 3,
    data: { source: 5, id: 1, text: "***", isChecked: false },
  });
});
