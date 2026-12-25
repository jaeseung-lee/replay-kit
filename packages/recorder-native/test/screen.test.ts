import assert from "node:assert/strict";
import { test } from "node:test";
import { WordMask } from "../../recorder/src/masking.ts";
import { Screen } from "../src/screen.ts";
import { Element, StyleSheet } from "./fake-react-native.ts";

const read = (...privateWords: string[]) =>
  new Screen(StyleSheet.flatten, new WordMask(new Set(privateWords)));
const HEIGHT = 800;

/** The tree as short words, the way a player would hold it. */
interface Node {
  id: number;
  tagName?: string;
  attributes?: Record<string, string>;
  textContent?: string;
  childNodes?: Node[];
}
const bodyOf = (snapshot: any): Node => snapshot.node.childNodes[1].childNodes[1];
const words = ({ tagName, attributes = {}, textContent, childNodes = [] }: Node): unknown =>
  tagName === undefined
    ? textContent
    : [tagName, attributes.role ?? attributes.class ?? "", ...childNodes.map(words)];
const button = (...children: Element[]) => new Element("View", { onClick() {} }, children);
const text = (value: string) => new Element("Paragraph", {}, value);

test("a screen is told as boxes, with what people entered hidden", () => {
  const root = new Element("View", {}, [
    new Element("View", {}, [text("Hanakoさん"), text("メモ：来週行きます"), button(text("申し込む"))]),
    new Element("Image", { source: { uri: "https://a.example/hanako.jpg" } }),
    new Element("RNSVGSvgView"),
    new Element("TextInput", { text: "来週行きます", placeholder: "お名前", mostRecentEventCount: 2 }),
    new Element("View", { style: { display: "none", backgroundColor: "red" } }),
  ]);
  const snapshot = read("Hanako").snapshot(root, HEIGHT);
  assert.deepEqual(words(bodyOf(snapshot)), [
    "body", "",
    ["div", "", "******さん"],
    ["div", "", "メモ：＊＊＊＊＊＊"],
    ["div", "button", ["div", "", "申し込む"]],
    ["div", "picture"],
    ["svg", "ChevronLeft"],
    ["input", ""],
  ]);
  const input = bodyOf(snapshot).childNodes!.at(-1)!.attributes!;
  assert.deepEqual([input.value, input.placeholder], ["***", "お名前"]);
  assert.doesNotMatch(JSON.stringify(snapshot), /hanako|来週|example/i);
});

test("only the open screen counts, and a window is on top of it", () => {
  const screen = (name: string, props = {}) => new Element("RNSScreen", props, [text(name)]);
  const root = new Element("View", {}, [
    new Element("RNSScreenStack", {}, [screen("a"), screen("bb")]),
    new Element("RNSScreenContainer", {}, [
      screen("ccc", { activityState: 0 }),
      screen("dddd", { activityState: 2 }),
    ]),
    new Element("ModalHostView", {}, [button(text("eeeee"))], [0, 900, 400, 800]),
  ]);
  assert.deepEqual(words(bodyOf(read().snapshot(root, HEIGHT))), [
    "body", "",
    ["main", "", ["div", "", "bb"]],
    ["main", "", ["div", "", "dddd"]],
    ["div", "dialog", ["div", "button", ["div", "", "eeeee"]]],
  ]);
});

test("a box stands inside the one around it", () => {
  const inner = new Element("Paragraph", { style: { color: "#111" } }, "a", [30, 50, 10, 10]);
  const outer = new Element(
    "View",
    { style: [{ backgroundColor: "#fff" }, { borderWidth: 2, borderColor: "red" }] },
    [inner],
    [20, 40, 100, 100],
  );
  const [box] = bodyOf(read().snapshot(new Element("View", {}, [outer]), HEIGHT)).childNodes!;
  assert.equal(
    box!.attributes!.style,
    "left:20px;top:40px;width:100px;height:100px;background:#fff;border:2px solid red",
  );
  assert.equal(
    box!.childNodes![0]!.attributes!.style,
    "left:8px;top:8px;width:10px;height:10px;color:#111",
  );
});

test("a style cannot bring in an address or more CSS", () => {
  const styled = (backgroundColor: string) =>
    JSON.stringify(
      read().snapshot(
        new Element("View", {}, [new Element("ScrollView", { style: { backgroundColor } })]),
        HEIGHT,
      ),
    );
  assert.match(styled("rgba(0, 0, 0, 0.5)"), /background:rgba/);
  for (const bad of ["url(https://a.example/x)", "red;background:blue", "red}*{"])
    assert.doesNotMatch(styled(bad), /background:(url|red)/);
});

test("typing is told once, as stars", () => {
  const input = new Element("TextInput", { text: "", mostRecentEventCount: 0 });
  const root = new Element("View", {}, [input]);
  const screen = read();
  const id = bodyOf(screen.snapshot(root, HEIGHT)).childNodes![0]!.id;
  input.props = { text: "hanako", mostRecentEventCount: 6 };
  assert.deepEqual(screen.changes(root, HEIGHT), [
    { source: 2, type: 5, id },
    { source: 5, id, text: "***", isChecked: false },
  ]);
  assert.deepEqual(screen.changes(root, HEIGHT), []);
});

test("something that cannot be read leaves an empty screen", () => {
  for (const root of [null, {}, 7])
    assert.deepEqual(words(bodyOf(read().snapshot(root, HEIGHT))), ["body", ""]);
});

test("changes lead to the same screen as looking at it anew", () => {
  // Always the same numbers, so a failure can be looked at.
  let seed = 7;
  const upTo = (most: number) => (seed = (seed * 48271) % 2147483647) % most;

  const grow = (depth: number): Element => {
    const children = depth ? Array.from({ length: upTo(4) }, () => grow(depth - 1)) : [];
    const element =
      upTo(3) === 0
        ? text("x".repeat(1 + upTo(9)))
        : new Element("View", { role: "group" }, children);

    return element;
  };
  const root = new Element("View", {}, [grow(3), grow(3), grow(3)]);
  const screen = read();
  const body = bodyOf(screen.snapshot(root, HEIGHT));

  for (let round = 0; round < 300; round += 1) {
    const holders = [root];
    for (const holder of holders)
      holders.push(...holder.childNodes.filter((child) => child.nodeName === "RN:View"));
    const holder = holders[upTo(holders.length)]!;
    const children = [...holder.childNodes];
    const place = upTo(children.length + 1);
    if (upTo(3) === 0) children.splice(place, 1);
    else if (upTo(2) === 0) children.push(...children.splice(place, 1));
    else children.splice(place, 0, grow(2));
    holder.replaceChildren(children);
    if (upTo(4) === 0) holder.props = { role: ["group", "button"][upTo(2)] };

    for (const change of screen.changes(root, HEIGHT) as any[]) play(body, change);
    assert.deepEqual(words(body), words(bodyOf(read().snapshot(root, HEIGHT))), `round ${round}`);
  }
});

/** Plays a mutation as rrweb does: what goes, what comes, then the rest. */
function play(body: Node, change: any): void {
  const all = new Map<number, Node>();
  const note = (node: Node) => {
    all.set(node.id, node);
    node.childNodes?.forEach(note);
  };
  note(body);
  for (const { parentId, id } of change.removes) {
    const { childNodes } = all.get(parentId)!;
    const place = childNodes!.findIndex((child) => child.id === id);
    assert.notEqual(place, -1, "removed something that is not there");
    childNodes!.splice(place, 1);
  }
  for (const { parentId, nextId, node } of change.adds) {
    const { childNodes } = all.get(parentId)!;
    const place = nextId === null ? childNodes!.length : childNodes!.findIndex((c) => c.id === nextId);
    assert.notEqual(place, -1, "added before something that is not there");
    childNodes!.splice(place, 0, node);
    note(node);
  }
  for (const { id, value } of change.texts) all.get(id)!.textContent = value;
  for (const { id, attributes } of change.attributes)
    for (const [name, value] of Object.entries(attributes) as [string, string | null][])
      if (value === null) delete all.get(id)!.attributes![name];
      else all.get(id)!.attributes![name] = value;
}
