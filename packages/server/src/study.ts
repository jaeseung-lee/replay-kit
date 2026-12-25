import type { ReplayEvent } from "./chunk.ts";

/**
 * Reads one session the way a person would watch it: which screens, in what
 * order, and where something went wrong. No AI. Anyone can send a recording, so
 * nothing in it is trusted: every loop here has an end, whatever it says.
 */

// A click that changes nothing within this time did nothing, as far as the
// person can tell.
const ANSWER_MS = 2_500;
// Moving the mouse this long after a click shows the person is still there. A
// click that opened another tab or a file window leaves this one without them.
const STAYED_MS = 300;
const NEXT_CLICK_MS = 1_000;
const SAME_PLACE_PX = 30;

const MOST_FINDINGS = 500;
const MOST_VISITS = 1_000;
const MOST_NAMES = 1_000;
const MOST_NODES_PER_NAME = 5_000;
const MOST_NODES_IN_NAME = 20;
const MOST_PARENTS = 100;
const TRAIL = 10;

export type ProblemKind = "error" | "request" | "slow" | "rage" | "dead";

export interface Step {
  at: number;
  did: "page" | "click" | "input" | "request" | "error";
  /** The address, the element, or what went wrong. */
  on: string;
}

export interface Finding {
  kind: ProblemKind;
  /** 3 stops people, 2 likely gets in their way, 1 may be nothing. */
  level: 1 | 2 | 3;
  /** Says the same for the same problem, in any session. */
  what: string;
  screen: string;
  at: number;
  /** Where in the code, for an error. */
  code: string[];
  /** How long a request took. */
  ms?: number;
  /** What the person did up to here, oldest first. */
  trail: Step[];
}

export interface Visit {
  url: string;
  at: number;
  until: number;
  /** Typing was the last thing done here. */
  endsTyping: boolean;
}

export interface Study {
  visits: Visit[];
  findings: Finding[];
}

interface Burst {
  target: number;
  screen: string;
  name: string;
  control: boolean;
  /** Pressing it always shows something, so silence is a problem. */
  owesAnswer: boolean;
  clicks: number;
  at: number;
  x: number;
  y: number;
  stayed: boolean;
}

export function studySession(events: ReplayEvent[]): Study {
  const page = new PageTree();
  const visits: Visit[] = [];
  const findings: Finding[] = [];
  const trail: Step[] = [];
  let screen = "";
  let burst: Burst | undefined;
  let focused: unknown;

  const step = (at: number, did: Step["did"], on: string): void => {
    const last = trail.at(-1);
    if (did === "input" && last?.did === did && last.on === on) return;
    trail.push({ at, did, on });
    if (trail.length > TRAIL) trail.shift();
  };
  const find = (
    finding: Omit<Finding, "trail" | "screen" | "code"> & Partial<Finding>,
  ): void => {
    if (findings.length < MOST_FINDINGS)
      findings.push({ screen, code: [], ...finding, trail: [...trail] });
  };

  /** Whoever clicked has waited long enough, or something else happened. */
  const settle = (at: number, event: "mouse" | "start" | "change"): void => {
    if (!burst) return;
    const late = at > burst.at + ANSWER_MS;
    if (!late && event === "mouse") return;
    // A recording that starts here was off before, perhaps on a private screen.
    const isDead = late && event !== "start" && burst.stayed;
    if (isDead && burst.owesAnswer && burst.clicks < 3)
      find({
        kind: "dead",
        level: 1,
        what: `${burst.name} @ ${burst.screen}`,
        screen: burst.screen,
        at: burst.at,
      });
    burst = undefined;
  };

  const click = (at: number, data: Record<string, unknown>): void => {
    const target = page.controlAt(Number(data.id));
    const [x, y] = [Number(data.x) || 0, Number(data.y) || 0];
    const name = page.nameOf(target.id);
    step(at, "click", name);
    if (
      burst?.target === target.id &&
      at - burst.at <= NEXT_CLICK_MS &&
      Math.hypot(x - burst.x, y - burst.y) <= SAME_PLACE_PX
    ) {
      burst = { ...burst, clicks: burst.clicks + 1, at, x, y, stayed: false };
      // Three quick clicks on a text select it.
      if (burst.clicks === (burst.control ? 3 : 4))
        find({ kind: "rage", level: 2, what: `${name} @ ${screen}`, at });
      return;
    }
    burst = target.typing
      ? undefined
      : { ...target, target: target.id, screen, name, clicks: 1, at, x, y, stayed: false };
  };

  for (const { type, timestamp: at, data: raw } of events) {
    const data = raw as Record<string, any>;
    const source = type === 3 ? Number(data.source) : -1;
    const byMouse = MOUSE_SOURCES.has(source);
    const isPage = type === 5 && data.tag === "page";
    if (burst && byMouse) {
      const later = lastMove(at, data) - burst.at;
      if (later > STAYED_MS && later <= ANSWER_MS) burst.stayed = true;
    }
    settle(at, byMouse ? "mouse" : isPage || type === 2 || type === 4 ? "start" : "change");

    const visit = visits.at(-1);
    if (visit && !isPage) visit.until = at;

    if (type === 2) page.reset(data.node);
    else if (source === 0) page.change(data);
    else if (source === 2) {
      if (data.type === 5) focused = data.id;
      if (data.type === 6) focused = undefined;
      if (data.type !== 2) continue;
      if (visit) visit.endsTyping = false;
      click(at, data);
    } else if (source === 5) {
      // Also sent when the page itself fills in or empties a field.
      if (data.id !== focused || !data.text || !page.isWrittenIn(data.id)) continue;
      if (visit) visit.endsTyping = true;
      step(at, "input", page.nameOf(Number(data.id)));
    } else if (type === 5) {
      const payload = (data.payload ?? {}) as Record<string, unknown>;
      if (data.tag === "page") {
        screen = text(payload.url, 500);
        step(at, "page", screen);
        if (visits.length < MOST_VISITS)
          visits.push({ url: screen, at, until: at, endsTyping: false });
      } else if (data.tag === "error") {
        const { what, code } = readError(payload);
        step(at, "error", what);
        find({ kind: "error", level: payload.from === "console" ? 1 : 3, what, code, at });
      } else if (data.tag === "request") {
        const status = Number(payload.status) || 0;
        const ms = Number(payload.ms) || 0;
        const asked = `${text(payload.method, 10)} ${text(payload.url, 500)}`;
        const slow = status > 0 && status < 400;
        const what = slow ? asked : `${asked} → ${status || "no answer"}`;
        step(at, "request", what);
        // 401 is mostly a login that ran out, which the app then renews.
        const level = status >= 500 ? 3 : slow || status === 401 ? 1 : 2;
        find({ kind: slow ? "slow" : "request", level, what, ms, at });
      }
    }
  }
  return { visits, findings };
}

// rrweb's numbers: mouse moves, mouse clicks and presses, touch moves, drags.
const MOUSE_SOURCES = new Set([1, 2, 6, 12]);

/** Moves are sent twice a second, each with how long before that it was. */
function lastMove(at: number, data: Record<string, any>): number {
  if (!Array.isArray(data.positions)) return at;
  return at + (Number(data.positions.at(-1)?.timeOffset) || 0);
}

function readError(payload: Record<string, unknown>): { what: string; code: string[] } {
  const frames = Array.isArray(payload.frames) ? payload.frames.slice(0, 5) : [];
  const code = frames.map(
    (frame) =>
      `${text(frame?.fn, 100) || "(anonymous)"} ${text(frame?.file, 300)}` +
      `:${Number(frame?.line) || 0}:${Number(frame?.column) || 0}`,
  );
  const words = [text(payload.name, 100), text(payload.message, 500)].filter(Boolean);
  // Without a message only its place tells it from another error.
  const place = payload.message ? "" : ` at ${code[0] ?? "an unknown place"}`;
  return { what: (words.join(": ") || "error") + place, code };
}

const text = (value: unknown, most: number): string =>
  typeof value === "string" ? value.slice(0, most) : "";

/** Linked both ways, so a page that changes a million times stays quick. */
interface PageNode {
  id: number;
  tag: string;
  /** `null` for a text. */
  attributes: Record<string, unknown> | null;
  text: string;
  parent?: PageNode | undefined;
  first?: PageNode | undefined;
  last?: PageNode | undefined;
  before?: PageNode | undefined;
  after?: PageNode | undefined;
}

const CONTROL_ROLES = new Set(
  "button link menuitem menuitemcheckbox menuitemradio option switch tab checkbox radio".split(" "),
);
const TYPED_INTO = new Set(["input", "textarea", "select", "option", "label"]);
const BUTTON_TYPES = new Set(["button", "submit", "reset", "image"]);
// What people see as a part of the screen. Rows are parts, so the same button
// in every row has one name.
const PARTS = new Set(
  "main nav header footer aside form dialog table tr ul ol li section article menu".split(" "),
);
const PART_ROLES = new Set(
  ("dialog alertdialog menu listbox tablist navigation toolbar search table grid row " +
    "list listitem").split(" "),
);

/** The page's elements as they are at one moment, to say what was clicked. */
class PageTree {
  readonly #nodes = new Map<number, PageNode>();
  #root: PageNode | undefined;
  #namesLeft = MOST_NAMES;

  reset(root: unknown): void {
    this.#nodes.clear();
    this.#root = this.#add(root);
  }

  change(data: Record<string, any>): void {
    for (const { id } of list(data.removes)) this.#remove(Number(id));
    for (const { parentId, nextId, node } of list(data.adds)) {
      const parent = this.#nodes.get(Number(parentId));
      const added = this.#add(node);
      // Still there: nothing may end up inside itself.
      if (parent && this.#nodes.get(parent.id) === parent)
        attach(added, parent, this.#nodes.get(Number(nextId)));
    }
    for (const { id, value } of list(data.texts)) {
      const node = this.#nodes.get(Number(id));
      if (node) node.text = text(value, 200);
    }
    for (const { id, attributes } of list(data.attributes)) {
      const node = this.#nodes.get(Number(id));
      if (node?.attributes) Object.assign(node.attributes, attributes);
    }
  }

  /** The button or link around an element, or the element itself. */
  controlAt(id: number): Pick<Burst, "control" | "owesAnswer"> & { id: number; typing: boolean } {
    for (const node of upFrom(this.#nodes.get(id))) {
      if (!node.attributes) continue;
      const role = text(node.attributes.role, 30);
      const isButton =
        node.tag === "button" ||
        node.tag === "summary" ||
        (node.tag === "input" && BUTTON_TYPES.has(text(node.attributes.type, 20)));
      if (!isButton && TYPED_INTO.has(node.tag))
        return { id: node.id, control: false, owesAnswer: false, typing: true };
      if (!isButton && node.tag !== "a" && !CONTROL_ROLES.has(role)) continue;
      const { disabled, "data-state": state } = node.attributes;
      const isOff = disabled !== undefined && disabled !== null && disabled !== false;
      const isChosen = state === "active" || state === "checked" || state === "on";
      // A link may open a new tab, a download or the screen it is on.
      const owesAnswer = node.tag !== "a" && role !== "link" && !isOff && !isChosen;
      return { id: node.id, control: true, owesAnswer, typing: false };
    }
    return { id, control: false, owesAnswer: false, typing: false };
  }

  /** Unlike a checkbox, whose click says it all. */
  isWrittenIn(id: number): boolean {
    const type = text(this.#nodes.get(id)?.attributes?.type, 20);
    return type !== "checkbox" && type !== "radio";
  }

  /**
   * Such as `dialog > form > button 2 "Save"`. Words alone do not tell which one
   * it is, so an element is told by where it is, too.
   */
  nameOf(id: number): string {
    const node = this.#nodes.get(id);
    if (!node) return "(unknown)";
    const kind = kindOf(node);
    if (this.#namesLeft-- <= 0) return kind;
    const parts = [...upFrom(node.parent)].filter(isPart);
    let number = 0;
    // Not into the parts inside this one: a table may have any number of rows.
    for (const other of within(parts[0] ?? this.#root ?? node, MOST_NODES_PER_NAME, isPart)) {
      if (other.attributes && kindOf(other) === kind) number += 1;
      if (other === node) break;
    }
    let words = "";
    let icon = "";
    const inside = [...within(node, MOST_NODES_IN_NAME + 1)];
    // What a larger one shows first says nothing about it.
    for (const inner of inside.length > MOST_NODES_IN_NAME ? [] : inside) {
      if (!inner.attributes) words += inner.text;
      if (inner.tag === "svg" && !icon)
        icon = text(inner.attributes?.class, 60).split(/\s+/).slice(0, 2).join(" ");
    }
    // What people entered is only stars.
    words = words.replace(/[*＊\s]+/g, " ").trim().slice(0, 40);
    const own = `${kind} ${number}${words && ` "${words}"`}${icon && ` (${icon})`}`;
    return [...parts.slice(0, 3).reverse().map(kindOf), own].join(" > ");
  }

  #add(value: any): PageNode {
    let root: PageNode | undefined;
    const waiting: { value: any; parent?: PageNode }[] = [{ value }];
    // It grows as it goes, so brothers and sisters stay in order.
    for (const { value, parent } of waiting) {
      const id = Number(value?.id);
      this.#remove(id);
      const node: PageNode = {
        id,
        tag: text(value?.tagName, 50).toLowerCase(),
        attributes: value?.type === 2 ? { ...value.attributes } : null,
        text: text(value?.textContent, 200),
      };
      this.#nodes.set(id, node);
      root ??= node;
      if (parent) attach(node, parent);
      for (const child of list(value?.childNodes)) waiting.push({ value: child, parent: node });
    }
    return root!;
  }

  #remove(id: number): void {
    const node = this.#nodes.get(id);
    if (!node) return;
    for (const gone of within(node, Infinity)) this.#nodes.delete(gone.id);
    detach(node);
  }
}

function attach(node: PageNode, parent: PageNode, after?: PageNode): void {
  const next = after?.parent === parent ? after : undefined;
  const before = next ? next.before : parent.last;
  Object.assign(node, { parent, before, after: next });
  if (before) before.after = node;
  else parent.first = node;
  if (next) next.before = node;
  else parent.last = node;
}

function detach(node: PageNode): void {
  const { parent, before, after } = node;
  if (before) before.after = after;
  else if (parent) parent.first = after;
  if (after) after.before = before;
  else if (parent) parent.last = before;
  node.parent = node.before = node.after = undefined;
}

function* upFrom(node: PageNode | undefined): Generator<PageNode> {
  for (let left = MOST_PARENTS; node && left > 0; left -= 1, node = node.parent) yield node;
}

/** The node and everything in it, in the order of the page. `isClosed` ones stay shut. */
function* within(
  top: PageNode,
  most = MOST_NODES_PER_NAME,
  isClosed = (_node: PageNode) => false,
): Generator<PageNode> {
  let node: PageNode | undefined = top;
  for (let left = most; node && left > 0; left -= 1) {
    yield node;
    const isOpen: boolean = node === top || !isClosed(node);
    let next: PageNode | undefined = isOpen ? node.first : undefined;
    while (!next && node && node !== top) {
      next = node.after;
      node = node.parent;
    }
    node = next;
  }
}

const isPart = (node: PageNode): boolean =>
  PARTS.has(node.tag) || PART_ROLES.has(text(node.attributes?.role, 30));

function kindOf(node: PageNode): string {
  const role = text(node.attributes?.role, 30);
  return /^[a-z]+$/.test(role) ? role : node.tag || "text";
}

const list = (value: unknown): any[] =>
  Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : [];
