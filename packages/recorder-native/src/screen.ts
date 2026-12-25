import { maskValue, WordMask } from "../../recorder/src/masking.ts";

/**
 * Draws an app's screen as a web page: every element that can be seen becomes a
 * box at its place. The player, the server and the study then need to know
 * nothing about apps. What people entered leaves here as stars, pictures as
 * empty boxes.
 */

/** What an element offers in React Native's new architecture, since 0.82. */
export interface HostElement {
  readonly nodeName: string;
  readonly nodeType: number;
  readonly parentNode: HostElement | null;
  readonly childNodes: Iterable<HostElement>;
  readonly textContent: string;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
}

type Values = Record<string, unknown>;

interface Box {
  element: HostElement;
  tag: string;
  attributes: Record<string, string>;
  /** Hidden once the whole screen is read, with all that is typed on it. */
  text?: string;
  /** For what is typed into: whether it holds anything, and how often it changed. */
  typed?: { value: string; count: number };
  children: Box[];
  id: number;
  textId: number;
}

interface Point {
  x: number;
  y: number;
}

const ELEMENT = 1;
const FOCUS = 5;
const MOST_BOXES = 3_000;

const ID = { document: 1, doctype: 2, html: 3, head: 4, style: 5, css: 6, body: 7 };
const CSS =
  "*{position:absolute;box-sizing:border-box;margin:0;padding:0;border:0 solid #000;" +
  "font:14px/1.2 sans-serif;white-space:pre-wrap;overflow-wrap:anywhere}" +
  "head,style{display:none}" +
  "html,body{inset:0;background:#fff;overflow:hidden}" +
  "input,textarea{background:none;resize:none}" +
  ".picture,svg{background:#8883}" +
  ".switch{background:#8886;border-radius:99px}.switch[data-state]{background:#3a5}";

/** Whether this version of React Native lets the screen be read at all. */
export const isReadable = (root: unknown): root is HostElement =>
  typeof (root as HostElement | null)?.getBoundingClientRect === "function" &&
  (root as HostElement).childNodes !== undefined;

export class Screen {
  readonly #flatten: (style: unknown) => Values | undefined;
  readonly #words: WordMask;
  #ids = new WeakMap<object, number>();
  #lastId = ID.body;
  #boxes: Box[] = [];

  constructor(flatten: (style: unknown) => Values | undefined, words = new WordMask()) {
    this.#flatten = flatten;
    this.#words = words;
  }

  /** The screen as a whole, as rrweb's full snapshot. Nothing before it counts. */
  snapshot(root: unknown, height: number): object {
    this.#ids = new WeakMap();
    this.#boxes = this.#read(root, height);
    const nodes = (boxes: Box[]): object[] =>
      boxes.map((box) => {
        this.#number(box);
        const childNodes = [...textOf(box), ...nodes(box.children)];
        return { ...nodeOf(box), childNodes };
      });
    const element = (tagName: string, id: number, childNodes: object[]) => ({
      type: 2, tagName, attributes: {}, childNodes, id,
    });
    const css = { type: 3, textContent: CSS, isStyle: true, id: ID.css };
    return {
      node: {
        type: 0,
        id: ID.document,
        childNodes: [
          { type: 1, name: "html", publicId: "", systemId: "", id: ID.doctype },
          element("html", ID.html, [
            element("head", ID.head, [element("style", ID.style, [css])]),
            element("body", ID.body, nodes(this.#boxes)),
          ]),
        ],
      },
      initialOffset: { left: 0, top: 0 },
    };
  }

  /** What rrweb would have reported since the last look, oldest first. */
  changes(root: unknown, height: number): object[] {
    const before = this.#boxes;
    this.#boxes = this.#read(root, height);
    const change: Change = { adds: [], removes: [], texts: [], attributes: [], inputs: [] };
    this.#compare(before, this.#boxes, ID.body, change);
    const { inputs, ...mutation } = change;
    const isChanged = Object.values(mutation).some((list) => list.length);
    return [...(isChanged ? [{ source: 0, ...mutation }] : []), ...inputs];
  }

  /** The recorded element at or around this one. */
  idOf(element: unknown): number {
    for (
      let at = element as HostElement | null | undefined;
      at && typeof at === "object";
      at = at.parentNode
    ) {
      const id = this.#ids.get(at);
      if (id) return id;
    }
    return ID.body;
  }

  #number(box: Box): void {
    box.id = this.#lastId += 1;
    if (box.text !== undefined) box.textId = this.#lastId += 1;
    this.#ids.set(box.element, box.id);
  }

  #compare(before: Box[], after: Box[], parentId: number, change: Change): void {
    const places = new Map(before.map((box, index) => [box.element, index]));
    const kept = new Set<Box>();
    let last = -1;
    for (const box of after) {
      const place = places.get(box.element) ?? -1;
      const old = before[place];
      // What changed places with another is taken out and put in again.
      if (!old || place < last || old.tag !== box.tag) continue;
      if ((old.text === undefined) !== (box.text === undefined)) continue;
      last = place;
      kept.add(old);
      box.id = old.id;
      box.textId = old.textId;
    }
    for (const old of before)
      if (!kept.has(old)) change.removes.push({ parentId, id: old.id });
    // From the last one, so what it stands before is always there already.
    let nextId: number | null = null;
    for (const box of [...after].reverse()) {
      const old = box.id ? before[places.get(box.element)!] : undefined;
      if (old) {
        this.#compareOne(old, box, change);
        this.#compare(old.children, box.children, box.id, change);
      } else this.#add(box, parentId, nextId, change);
      nextId = box.id;
    }
  }

  #compareOne(old: Box, box: Box, change: Change): void {
    const attributes: Record<string, string | null> = {};
    for (const [name, value] of Object.entries(box.attributes))
      if (old.attributes[name] !== value) attributes[name] = value;
    for (const name of Object.keys(old.attributes))
      if (!(name in box.attributes)) attributes[name] = null;
    if (Object.keys(attributes).length) change.attributes.push({ id: box.id, attributes });
    if (old.text !== box.text) change.texts.push({ id: box.textId, value: box.text! });
    if (!box.typed) return;
    const { value, count } = box.typed;
    // React Native counts only what a person does, not what the app fills in.
    if (old.typed!.count !== count) change.inputs.push({ source: 2, type: FOCUS, id: box.id });
    if (old.typed!.count !== count || old.typed!.value !== value)
      change.inputs.push({ source: 5, id: box.id, text: value, isChecked: false });
  }

  #add(box: Box, parentId: number, nextId: number | null, change: Change): void {
    this.#number(box);
    change.adds.push({ parentId, nextId, node: { ...nodeOf(box), childNodes: [] } });
    for (const node of textOf(box)) change.adds.push({ parentId: box.id, nextId: null, node });
    let next: number | null = null;
    for (const child of [...box.children].reverse()) {
      this.#add(child, box.id, next, change);
      next = child.id;
    }
  }

  #read(root: unknown, screenHeight: number): Box[] {
    const boxes: Box[] = [];
    if (!isReadable(root)) return boxes;
    let left = MOST_BOXES;
    const texts: Box[] = [];

    const readAll = (parent: HostElement, corner: Point, into: Box[], keep = false): void => {
      const children = [...parent.childNodes].filter((child) => child.nodeType === ELEMENT);
      // Only the top one can be seen. The others stay in the tree beneath it.
      const top = /ScreenStack$/.test(nameOf(parent)) ? children.filter(isScreen).at(-1) : undefined;
      for (const child of children)
        if (!top || child === top || !isScreen(child)) read(child, corner, into, keep);
    };

    const read = (element: HostElement, corner: Point, into: Box[], keep: boolean): void => {
      if (left <= 0) return;
      const props = propsOf(element);
      const style = this.#flatten(props.style) ?? {};
      if (style.display === "none" || (isScreen(element) && props.activityState === 0)) return;

      const kind = kindOf(element, props);
      const look = lookOf(style);
      // Most views only hold others. They would triple the size of a recording.
      if (kind.isPlain && !look && !keep) return readAll(element, corner, into);

      const { x, y, width, height } = element.getBoundingClientRect();
      // The end of a long list comes when somebody scrolls near it. What is above
      // stays, because a button is told by how many come before it.
      if (y > screenHeight * 2) return;
      left -= 1;
      const place = kind.isWindow
        ? "position:fixed;left:0;top:0"
        : `left:${Math.round(x - corner.x)}px;top:${Math.round(y - corner.y)}px`;
      const size = `width:${Math.round(width)}px;height:${Math.round(height)}px`;
      const clip = kind.isScroller ? "overflow:hidden" : "";
      const box: Box = {
        element,
        tag: kind.tag,
        attributes: {
          ...kind.attributes,
          style: [place, size, clip, look].filter(Boolean).join(";"),
        },
        ...kind.content,
        children: [],
        id: 0,
        textId: 0,
      };
      into.push(box);
      if (box.text !== undefined) texts.push(box);
      if (box.typed && typeof props.text === "string") this.#words.type(element, props.text);
      if (box.attributes.placeholder)
        box.attributes.placeholder = this.#words.hide(box.attributes.placeholder);
      if (!kind.isLeaf)
        readAll(
          element,
          // A window is measured on its own, and a border moves what is inside.
          kind.isWindow
            ? { x: 0, y: 0 }
            : { x: x + borderOf(style, "Left"), y: y + borderOf(style, "Top") },
          box.children,
          // What scrolls is one box, so scrolling is one change.
          kind.isScroller,
        );
    };

    readAll(root, { x: 0, y: 0 }, boxes);
    for (const box of texts) box.text = this.#words.hide(box.text!);
    return boxes;
  }
}

interface Change {
  adds: object[];
  removes: object[];
  texts: object[];
  attributes: object[];
  inputs: object[];
}

interface Kind {
  tag: string;
  attributes: Record<string, string>;
  content?: Pick<Box, "text" | "typed">;
  isLeaf?: boolean;
  isPlain?: boolean;
  isScroller?: boolean;
  isWindow?: boolean;
}

function nodeOf({ tag, attributes, typed, id }: Box): object {
  return {
    type: 2,
    tagName: tag,
    attributes: typed ? { ...attributes, value: typed.value } : attributes,
    ...(tag === "svg" && { isSVG: true }),
    id,
  };
}

const textOf = ({ text, textId }: Box): object[] =>
  text === undefined ? [] : [{ type: 3, textContent: text, id: textId }];

// Asking the native side for it takes longer than all else here, and it never changes.
const names = new WeakMap<HostElement, string>();
function nameOf(element: HostElement): string {
  let name = names.get(element);
  if (name === undefined) names.set(element, (name = element.nodeName.replace(/^RN:/, "")));
  return name;
}

const isScreen = (element: HostElement): boolean => /Screen$/.test(nameOf(element));

function kindOf(element: HostElement, props: Values): Kind {
  const name = nameOf(element);
  const attributes = controlOf(props);
  if (name === "ModalHostView")
    return { tag: "div", attributes: { role: "dialog" }, isWindow: true };
  if (/TextInput/.test(name)) {
    const count = Number(props.mostRecentEventCount) || 0;
    // What it holds is not always known, but whoever typed left something.
    const isFilled = typeof props.text === "string" ? props.text !== "" : count > 0;
    return {
      tag: props.multiline === true ? "textarea" : "input",
      attributes: { ...attributes, placeholder: wordsOf(props.placeholder) },
      content: { typed: { value: maskValue(isFilled ? "filled" : ""), count } },
      isLeaf: true,
    };
  }
  if (name === "Paragraph")
    return {
      tag: "div",
      attributes,
      content: { text: element.textContent },
      isLeaf: true,
    };
  if (/^RNSVGSvgView/.test(name)) {
    const icon = iconOf(element);
    return { tag: "svg", attributes: { ...attributes, ...(icon && { class: icon }) }, isLeaf: true };
  }
  if (/Image|Video|WebView|Map/.test(name))
    return { tag: "div", attributes: { ...attributes, class: "picture" } };
  if (/Switch$/.test(name)) return { tag: "div", attributes: { ...attributes, class: "switch" } };
  if (isScreen(element)) return { tag: "main", attributes };
  const isScroller = /ScrollView$/.test(name);
  const isPlain = !isScroller && !Object.keys(attributes).length;
  return { tag: "div", attributes, isScroller, isPlain };
}

/** The study tells a button by its role, and whether it is off or chosen. */
function controlOf(props: Values): Record<string, string> {
  const state = (props.accessibilityState ?? {}) as Values;
  const named = [props.role, props.accessibilityRole].find(
    (role) => typeof role === "string" && /^[a-z]{2,20}$/.test(role) && role !== "none",
  ) as string | undefined;
  const role = named ?? (typeof props.onClick === "function" ? "button" : undefined);
  const isOff = props["aria-disabled"] === true || state.disabled === true;
  const isOn = props["aria-checked"] === true || state.checked === true || props.value === true;
  const isChosen = props["aria-selected"] === true || state.selected === true;
  return {
    ...(role && { role }),
    ...(isOff && { disabled: "" }),
    ...((isOn || isChosen) && { "data-state": isOn ? "checked" : "active" }),
  };
}

/**
 * React keeps an element's props on its fiber and gives no public way to them.
 * Without them the boxes are still there, only plain.
 */
const fiberOf = (element: HostElement): Values | undefined =>
  (element as unknown as { __internalInstanceHandle?: Values }).__internalInstanceHandle;

function propsOf(element: HostElement): Values {
  const fiber = fiberOf(element);
  // There are two fibers for each element, and this may be the one of a moment ago.
  // What they share knows the latest.
  const instance = fiber?.stateNode as { canonical?: { currentProps?: Values } } | null | undefined;
  return instance?.canonical?.currentProps ?? (fiber?.memoizedProps as Values | undefined) ?? {};
}

/** The name of the component that drew it, such as `ChevronLeft`. */
function iconOf(element: HostElement): string | undefined {
  let fiber = fiberOf(element)?.return as Values | null | undefined;
  for (let left = 8; fiber && left > 0; left -= 1, fiber = fiber.return as Values | null) {
    const name = (fiber.type as Values | null)?.displayName;
    if (
      typeof name === "string" &&
      /^[A-Z][A-Za-z0-9]{1,39}$/.test(name) &&
      !/^(Svg|G|Path|Icon|View|Text)$/.test(name)
    )
      return name;
  }
  return undefined;
}

const wordsOf = (value: unknown): string => (typeof value === "string" ? value : "");

const SIDES = ["Top", "Right", "Bottom", "Left"] as const;
const CORNERS = {
  borderTopLeftRadius: "border-top-left-radius",
  borderTopRightRadius: "border-top-right-radius",
  borderBottomLeftRadius: "border-bottom-left-radius",
  borderBottomRightRadius: "border-bottom-right-radius",
};

const isSize = (value: unknown): value is number => typeof value === "number" && value > 0;

/** Only a plain color: whatever else a style holds must not become CSS. */
const colorOf = (value: unknown): string | undefined =>
  typeof value === "string" && /^#?[\w(),.%\s/-]{3,60}$/.test(value) && !/url|transparent/i.test(value)
    ? value
    : undefined;

function borderOf(style: Values, side: (typeof SIDES)[number]): number {
  const width = style[`border${side}Width`] ?? style.borderWidth;
  return isSize(width) ? width : 0;
}

/** What can be seen of a style, as CSS. Nothing when there is nothing to see. */
function lookOf(style: Values): string {
  const css: string[] = [];
  const background = colorOf(style.backgroundColor);
  if (background) css.push(`background:${background}`);
  const borders = SIDES.map((side) => {
    const color = colorOf(style[`border${side}Color`]) ?? colorOf(style.borderColor) ?? "#000";
    return `${borderOf(style, side)}px solid ${color}`;
  });
  const isAround = new Set(borders).size === 1;
  for (const [index, border] of (isAround ? borders.slice(0, 1) : borders).entries())
    if (!border.startsWith("0px"))
      css.push(`border${isAround ? "" : `-${SIDES[index]!.toLowerCase()}`}:${border}`);
  if (isSize(style.borderRadius)) css.push(`border-radius:${style.borderRadius}px`);
  for (const [name, property] of Object.entries(CORNERS))
    if (isSize(style[name])) css.push(`${property}:${style[name] as number}px`);
  if (typeof style.opacity === "number" && style.opacity < 1) css.push(`opacity:${style.opacity}`);
  if (style.overflow === "hidden") css.push("overflow:hidden");
  const color = colorOf(style.color);
  if (color) css.push(`color:${color}`);
  if (isSize(style.fontSize)) css.push(`font-size:${style.fontSize}px`);
  if (isSize(style.lineHeight)) css.push(`line-height:${style.lineHeight}px`);
  if (/^(center|right)$/.test(String(style.textAlign))) css.push(`text-align:${style.textAlign}`);
  return css.join(";");
}
