import { EventType, IncrementalSource, NodeType } from "@rrweb/types";
import type { eventWithTime, serializedNodeWithId } from "@rrweb/types";

/**
 * What may leave the browser. rrweb hides text and inputs but not attributes,
 * so every event passes `createSanitizer` before it is queued. Everything fails
 * closed: an unknown attribute, event kind or piece of text is dropped or
 * hidden until it is allowed here.
 */

// Text starts with this only when `createTextMask` chose to show it. It is a
// Unicode noncharacter, so no page contains it. The sanitizer removes it.
const SHOWN = "\uFDD0";

const HIDDEN_VALUE = "***";

/** Keeps the shape of the text. Wide letters get a wide star, so lines wrap alike. */
export const maskText = (text: string): string =>
  text.replace(/\S/g, (letter) => (letter >= "\u1100" ? "＊" : "*"));

export const maskValue = (value: string): string => (value ? HIDDEN_VALUE : "");

/** rrweb's `maskTextFn`: hides all text except inside `showText` elements. */
export function createTextMask(showText: string) {
  const nearest = `${showText}, [data-replay-hide]`;
  return (text: string, element: HTMLElement | null): string => {
    if (element?.tagName.toUpperCase() === "STYLE") return SHOWN + text;
    const closest = element?.closest(nearest);
    return closest?.matches(showText) &&
      !closest.hasAttribute("data-replay-hide")
      ? SHOWN + text
      : maskText(text);
  };
}

const PLAIN_PART = /^(?:[a-z][a-z_.-]{0,29}|v\d{1,2})$/i;

/** `/users/42?tab=a#b` → `/users/:id`. Only plain words stay. */
export const maskPath = (path: string): string =>
  path
    .replace(/[?#][^]*$/, "")
    .split("/")
    .map((part) => (!part || PLAIN_PART.test(part) ? part : ":id"))
    .join("/");

export const maskUrl = (url: URL): string => url.origin + maskPath(url.pathname);

/** The project's own `maskUrl`, for an address that may not even parse. */
export function maskAddress(
  address: string,
  mask: (url: URL) => string,
  base?: string,
): string {
  try {
    const url = new URL(address, base);
    return /^https?:$/.test(url.protocol) ? mask(url) : url.protocol;
  } catch {
    return "";
  }
}

/**
 * An error's words may quote what a person typed or a server answered. English
 * prose and identifiers stay; the code location travels separately.
 */
export function scrubMessage(text: string): string {
  return text
    .slice(0, 2000)
    .replace(/https?:\/\/[^\s"'`<>)]+/g, (url) => maskAddress(url, maskUrl))
    .replace(/(?<=^|[\s("'`])\/[^\s"'`<>)]+/g, maskPath)
    .replace(/(?<!\w)(["'`])(.*?)\1(?!\w)/gs, (quoted, quote, inner) =>
      /^[\w$.-]{0,40}$/.test(inner) ? quoted : `${quote}...${quote}`,
    )
    .replace(/[^\s@"'`<>=,;:()]+(?:@|%40)[^\s@"'`<>=,;:()]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{3,}\d/g, "[number]")
    .replace(/[^\x20-\x7e\s]+/g, "*")
    .slice(0, 500);
}

export interface Frame {
  fn: string;
  file: string;
  line: number;
  column: number;
}

/** Where the code was, without the message a stack repeats. */
export function stackFrames(stack: unknown): Frame[] {
  if (typeof stack !== "string") return [];
  const frames: Frame[] = [];
  for (const line of stack.split("\n")) {
    const place = /(https?:\/\/[^\s()]+?):(\d+):(\d+)\)?$/.exec(line.trim());
    if (!place) continue;
    const fn = /^\s*(?:at (?:async )?([\w$.<>]+) \(|([\w$.<>]*)@)/.exec(line);
    const url = new URL(place[1]!);
    frames.push({
      fn: fn?.[1] ?? fn?.[2] ?? "",
      // A build file's hash is needed to find its source map.
      file: /\.[cm]?[jt]sx?$/.test(url.pathname)
        ? url.origin + url.pathname
        : maskUrl(url),
      line: Number(place[2]),
      column: Number(place[3]),
    });
    if (frames.length === 20) break;
  }
  return frames;
}

// What the layout is drawn from. Names, links, titles, labels and values are
// not on it.
const KEPT_ATTRIBUTES = (
  "class style _cssText rel type media dir lang role hidden open disabled " +
  "checked selected colspan rowspan rows cols size width height viewBox xmlns " +
  "d fill stroke stroke-width stroke-linecap stroke-linejoin fill-rule " +
  "clip-rule preserveAspectRatio cx cy r rx ry x y x1 x2 y1 y2 points " +
  "transform opacity data-state data-side data-align data-orientation " +
  "data-disabled rr_width rr_height rr_scrollLeft rr_scrollTop rr_open_mode"
).split(" ");

/** The player loads nothing from outside, so an address in CSS is only a leak. */
const stripCssUrls = (css: string): string =>
  css.replace(
    /url\(\s*(?!["']?data:)(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi,
    "none",
  );
const stripInlineUrls = (css: string): string =>
  css.replace(/url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi, "none");

const KEPT_SOURCES = new Set<IncrementalSource>([
  IncrementalSource.Mutation,
  IncrementalSource.MouseMove,
  IncrementalSource.MouseInteraction,
  IncrementalSource.Scroll,
  IncrementalSource.ViewportResize,
  IncrementalSource.Input,
  IncrementalSource.TouchMove,
  IncrementalSource.StyleSheetRule,
  IncrementalSource.Drag,
  IncrementalSource.StyleDeclaration,
  IncrementalSource.AdoptedStyleSheet,
]);

export interface SanitizerOptions {
  maskUrl: (url: URL) => string;
  keepAttributes: readonly string[];
  /** Whether the recorded node with this ID is a `<style>`. */
  isStyle: (id: number) => boolean;
}

/** Cleans an rrweb event in place. `null` means: do not send it. */
export function createSanitizer(options: SanitizerOptions) {
  const kept = new Set([...KEPT_ATTRIBUTES, ...options.keepAttributes]);

  const text = (value: string, inStyle: boolean): string => {
    const shown = value.startsWith(SHOWN);
    const plain = shown ? value.slice(SHOWN.length) : value;
    if (inStyle) return stripCssUrls(plain);
    return shown ? plain : maskText(plain);
  };

  const attribute = (name: string, value: unknown): unknown => {
    if (name === "value") return maskValue(String(value ?? ""));
    if (name === "placeholder") return maskText(String(value ?? ""));
    if (!kept.has(name)) return undefined;
    if (name === "_cssText") return stripCssUrls(String(value));
    if (name === "style") return inlineStyle(value);
    return value;
  };

  const attributes = (all: Record<string, unknown>): void => {
    for (const [name, value] of Object.entries(all)) {
      const clean = attribute(name, value);
      if (clean === undefined) delete all[name];
      else all[name] = clean;
    }
  };

  const node = (item: serializedNodeWithId, inStyle: boolean): void => {
    if (item.type === NodeType.Text || item.type === NodeType.CDATA)
      item.textContent = text(item.textContent, inStyle) as "";
    else if (item.type === NodeType.Comment) item.textContent = "";
    else if (item.type === NodeType.Element) attributes(item.attributes);
    if ("childNodes" in item) {
      const isStyle =
        item.type === NodeType.Element &&
        item.tagName.toLowerCase() === "style";
      for (const child of item.childNodes) node(child, isStyle);
    }
  };

  return (event: eventWithTime): eventWithTime | null => {
    switch (event.type) {
      case EventType.DomContentLoaded:
      case EventType.Load:
        return { type: event.type, data: {}, timestamp: event.timestamp };
      case EventType.Meta:
        event.data.href = maskAddress(event.data.href, options.maskUrl);
        return event;
      case EventType.FullSnapshot:
        node(event.data.node, false);
        return event;
      case EventType.IncrementalSnapshot:
        break;
      default:
        return null;
    }

    const { data } = event;
    if (!KEPT_SOURCES.has(data.source)) return null;
    switch (data.source) {
      case IncrementalSource.Mutation:
        for (const add of data.adds) node(add.node, options.isStyle(add.parentId));
        for (const change of data.texts)
          if (change.value !== null)
            // A style's text carries the mark: `createTextMask` saw its element.
            change.value = change.value.startsWith(SHOWN)
              ? stripCssUrls(change.value.slice(SHOWN.length))
              : maskText(change.value);
        for (const change of data.attributes) attributes(change.attributes);
        break;
      case IncrementalSource.Input:
        data.text = maskValue(data.text);
        break;
      case IncrementalSource.StyleSheetRule:
        for (const add of data.adds ?? []) add.rule = stripCssUrls(add.rule);
        if (data.replace) data.replace = stripCssUrls(data.replace);
        if (data.replaceSync) data.replaceSync = stripCssUrls(data.replaceSync);
        break;
      case IncrementalSource.AdoptedStyleSheet:
        for (const sheet of data.styles ?? [])
          for (const add of sheet.rules) add.rule = stripCssUrls(add.rule);
        break;
      case IncrementalSource.StyleDeclaration:
        if (data.set?.value) data.set.value = stripInlineUrls(data.set.value);
        break;
    }
    return event;
  };
}

/** A string, or rrweb's `{ property: value | [value, priority] | false }`. */
function inlineStyle(value: unknown): unknown {
  if (typeof value === "string") return stripInlineUrls(value);
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(inlineStyle);
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, inlineStyle(item)]),
  );
}
