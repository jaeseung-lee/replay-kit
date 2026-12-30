import assert from "node:assert/strict";
import { test } from "node:test";
import {
  maskAddress,
  maskText,
  maskUrl,
  maskWebAddress,
  scrubMessage,
  stackFrames,
  WordMask,
} from "../src/masking.ts";
import { createSanitizer } from "../src/privacy.ts";

const sanitize = createSanitizer({
  maskUrl,
  words: new WordMask(new Set(["Hana"])),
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

test("a font that cannot load leaves its place only, the other rules stay", () => {
  const css =
    "@font-face{font-family:A;src:url(/a.woff2)format('woff2');unicode-range:U+3042}" +
    "@font-face { src: local('B') }@font-face{font-family:C;src:url(data:font/x)}a{color:red}";
  const { adds } = mutation({
    adds: [{ parentId: 9, nextId: null, node: { id: 2, type: 3, textContent: css } }],
  }).data;
  assert.equal(
    adds[0].node.textContent,
    "@font-face{}@font-face{}@font-face{font-family:C;src:url(data:font/x)}a{color:red}",
  );
});

test("text keeps its shape only", () => {
  assert.equal(maskText("Hana 花子 1!"), "**** ＊＊ **");
});

test("the page's words stay, and what people entered does not", () => {
  const privateWords = new Set(["이재승", "Li", "スン", "A", "12", "1行目の話\n2行目の話"]);
  const mask = new WordMask(privateWords);
  const cases = {
    "이재승님의 신청": "＊＊＊님의 신청",
    // Not inside a longer word, where the writing tells.
    "Link Li, Li2": "Link **, Li2",
    "レッスン・スンさん": "レッスン・＊＊さん",
    "A 12 / 1,200円": "A 12 / 1,200円",
    "2行目の話": "*＊＊＊＊",
    "문의 hana@example.com 090-1234-5678 +81 90 1234 5678":
      "문의 **************** ************* *** ** **** ****",
    "連絡先はhana.y@example.co.jpです": "連絡先は********************です",
    "2026-12-25 10:30 ~ 2026.12.31, 0.5% 100,000,000원 1234567890":
      "2026-12-25 10:30 ~ 2026.12.31, 0.5% 100,000,000원 1234567890",
    " \n ": " \n ",
  };
  for (const [text, expected] of Object.entries(cases)) assert.equal(mask.hide(text), expected);
  privateWords.add("신청");
  assert.equal(mask.hide("이재승님의 신청"), "＊＊＊님의 ＊＊", "a word that came later");
});

test("a name of one letter is hidden where it stands as a name", () => {
  const mask = new WordMask(new Set(["통", "켄 ", "翼", "이", "い", "A", "7"]));
  const cases = {
    "통": "＊",
    "통, 켄 외 2명": "＊, ＊ 외 2명",
    "통을(를) 배정했습니다": "＊을(를) 배정했습니다",
    "통님의 하루": "＊님의 하루",
    "翼さんは休み": "＊さんは休み",
    "担当は翼さんです": "担当は＊さんです",
    "担当を翼に変更": "担当を＊に変更",
    "翼を選択、担当は翼。": "＊を選択、担当は＊。",
    // Not where it is a part of a word.
    "통합 통화 보통 교통이 이번 A 7": "통합 통화 보통 교통이 이번 A 7",
    "右翼手 翼竜の本 尾翼を": "右翼手 翼竜の本 尾翼を",
    "はい、いいえ": "はい、いいえ",
  };
  for (const [text, hidden] of Object.entries(cases)) assert.equal(mask.hide(text), hidden);
});

test("the first letter of a name is hidden where it stands alone, as in a picture's place", () => {
  const mask = new WordMask(new Set(["분미", "ບຸນມີ", "Anna", "10-20"]));
  const cases = {
    "분": "＊",
    " 분 ": " ＊ ",
    "ບ": "*",
    "A": "*",
    "30분": "30분",
    "분 단위": "분 단위",
    "1": "1",
    "명": "명",
  };
  for (const [text, hidden] of Object.entries(cases)) assert.equal(mask.hide(text), hidden);
});

test("what stands in a field is hidden elsewhere, not what stood there on the way", () => {
  const mask = new WordMask();
  const field = {};
  for (const value of ["캠", "캠페인", "캠페인 참여하고 싶어요\n감사합니다"]) mask.type(field, value);
  assert.equal(mask.hide("캠페인 목록"), "캠페인 목록");
  assert.equal(mask.hide("미리보기: 캠페인 참여하고 싶어요"), "미리보기: ＊＊＊ ＊＊＊＊ ＊＊＊");
  assert.equal(mask.hide("감사합니다"), "＊＊＊＊＊");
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

test("addresses are hidden alike without the browser's URL", () => {
  for (const address of [
    "https://a.example/ja-JP/orders/1042?name=x#y",
    "https://hana:pw@a.example:8080/v1/invite/AB12",
    "https://a.example?email=hana@example.com",
  ])
    assert.equal(maskWebAddress(address), maskUrl(new URL(address)));
  assert.equal(maskWebAddress("file:///Users/hana/x"), "");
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
    placeholder: "Hana 様",
  };
  const { data } = mutation({ attributes: [{ id: 1, attributes }] });
  assert.deepEqual(data.attributes[0].attributes, {
    class: "row",
    "data-kept": "1",
    value: "***",
    placeholder: "**** 様",
  });
});

test("an attribute the page is styled by stays, with no more of its value than the CSS says", () => {
  const styled: string[][] = [];
  const sanitize = createSanitizer({
    maskUrl,
    words: new WordMask(),
    keepAttributes: [],
    isStyle: () => false,
    onStyled: (names) => styled.push(names),
  });
  const css = String.raw`
    .data-\[size\=sm\]\:h-6[data-size=sm], [data-size="lg" i] > a, [data-checked] { top: 0 }
    [data-slot$="-title"], [data-edge^='in'], [aria-label], [title], [data-tag~="x"] { top: 0 }
    [data-url="a\"b"] { top: 0 }`;
  const clean = (attributes: object) =>
    (sanitize({
      ...at,
      type: 3,
      data: { source: 0, adds: [], removes: [], texts: [], attributes: [{ id: 1, attributes }] },
    } as never) as any).data.attributes[0].attributes;
  const attributes = {
    "data-size": "sm",
    "data-checked": "SECRET",
    "data-slot": "SECRET-title",
    "data-edge": "SECRET-in",
    "aria-label": "SECRET",
    "data-tag": "SECRET x",
    "data-url": "SECRET",
    "data-other": "SECRET",
    "data-closed": "",
    title: "SECRET",
  };
  assert.deepEqual(clean({ ...attributes }), {}, "no style has named them yet");

  // The elements come before the style in the page, and after it in the replay's rules.
  const element = (id: number, tagName: string, attributes: object) => ({
    id, type: 2, tagName, attributes, childNodes: [],
  });
  const snapshot = sanitize({
    ...at,
    type: 2,
    data: {
      node: {
        id: 1,
        type: 0,
        childNodes: [element(2, "p", { ...attributes }), element(3, "link", { _cssText: css })],
      },
    },
  } as never) as any;
  const kept = {
    "data-size": "sm",
    "data-checked": "",
    "data-slot": "-title",
    "data-edge": "",
    "aria-label": "",
    "data-tag": "x",
  };
  assert.deepEqual(snapshot.data.node.childNodes[0].attributes, kept);
  assert.deepEqual(styled, [], "a snapshot needs no second look");

  assert.deepEqual(clean({ "data-checked": null, "data-size": "SECRET" }), {
    "data-checked": null,
    "data-size": "",
  });
  sanitize({
    ...at,
    type: 3,
    data: { source: 8, id: 3, adds: [{ rule: "[data-size=sm],[data-other=on]{}" }] },
  } as never);
  assert.deepEqual(styled, [["data-other"]], "only what is new");
  assert.deepEqual(clean({ "data-other": "on" }), { "data-other": "on" });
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
