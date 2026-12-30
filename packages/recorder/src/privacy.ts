import { EventType, IncrementalSource, NodeType } from "@rrweb/types";
import type { eventWithTime, serializedNodeWithId } from "@rrweb/types";
import { maskAddress, maskText, maskValue, type WordMask } from "./masking.ts";

/**
 * What may leave the browser. rrweb hides text and inputs but not attributes,
 * so every event passes `createSanitizer` before it is queued. Everything fails
 * closed: an unknown attribute, event kind or piece of text is dropped or
 * hidden until it is allowed here.
 */

// Text starts with this only when `createTextMask` has seen it. It is a
// Unicode noncharacter, so no page contains it. The sanitizer removes it.
const SHOWN = "\uFDD0";

// The title may be named after a person, and no recording shows it.
const HIDDEN_TEXT =
  "[data-replay-hide], title, textarea, [contenteditable]:not([contenteditable=false])";

function isHidden(element: Element): boolean {
  if (element.closest(HIDDEN_TEXT)) return true;
  const root = element.getRootNode();
  return root instanceof ShadowRoot && isHidden(root.host);
}

/** rrweb's `maskTextFn`: hides what people entered and shows the rest. */
export function createTextMask(words: WordMask) {
  return (text: string, element: HTMLElement | null): string => {
    if (element?.tagName.toUpperCase() === "STYLE") return SHOWN + text;
    return element && !isHidden(element) ? SHOWN + words.hide(text) : maskText(text);
  };
}

/**
 * Whether the page may show its value again, which is then to be hidden. Not a
 * search or a choice from a list, because what is looked for is the page's own,
 * and not a password, which need not be remembered.
 */
export const isWrittenIn = (field: unknown): field is HTMLInputElement | HTMLTextAreaElement =>
  field instanceof HTMLTextAreaElement ||
  (field instanceof HTMLInputElement &&
    !/^(?:password|search|checkbox|radio|button|submit|reset|image|range|color)$/.test(field.type) &&
    !field.closest("[role=search], [role=combobox]"));

// What the layout is drawn from. Names, links, titles, labels and values are
// not on it.
const KEPT_ATTRIBUTES = (
  "class style _cssText rel type media dir lang role hidden open disabled " +
  "checked selected colspan rowspan rows cols size width height viewBox xmlns " +
  "d fill stroke stroke-width stroke-linecap stroke-linejoin fill-rule " +
  "clip-rule preserveAspectRatio cx cy r rx ry x y x1 x2 y1 y2 points " +
  "transform opacity data-state data-side data-align data-orientation " +
  "data-disabled multiple rr_width rr_height rr_scrollLeft rr_scrollTop rr_open_mode"
).split(" ");

const ATTRIBUTE_SELECTOR =
  /(?<!\\)\[([a-z][a-z\d]*-[\w-]+)(?:([~|^$*]?)=(?:"([^"\\]*)"|'([^'\\]*)'|([\w-]+))(?:\s+[is])?)?\]/gi;

/** Whether a value fits what a selector says of it, as in `[name^="said"]`. */
const FITS: Record<string, (value: string, said: string) => boolean> = {
  "": (value, said) => value === said,
  "~": (value, said) => value.split(/\s+/).includes(said),
  "|": (value, said) => value === said || value.startsWith(`${said}-`),
  "^": (value, said) => value.startsWith(said),
  $: (value, said) => value.endsWith(said),
  "*": (value, said) => value.includes(said),
};

/**
 * The attributes a page is styled by, such as `[data-size="sm"]`. A component
 * library gives buttons, switches and tabs their size this way, so without them
 * the replay falls apart. Only what the CSS itself says of a value stays, or
 * that it is on or off, so nothing about a person can be in it.
 */
class StyledBy {
  /** What the CSS says of each attribute's values, and how. */
  readonly #names = new Map<string, Map<string, string>>();
  /** Those it has said something new of since this was last emptied. */
  readonly news = new Set<string>();

  read(css: string): void {
    for (const [, name, operator, ...values] of css.matchAll(ATTRIBUTE_SELECTOR)) {
      const key = name!.toLowerCase();
      const known = this.#names.get(key);
      const said = values.find((item) => item !== undefined) ?? "";
      const rule = `${operator ?? ""}=${said}`;
      if (known?.has(rule)) continue;
      if (known) known.set(rule, said);
      else this.#names.set(key, new Map([[rule, said]]));
      this.news.add(key);
    }
  }

  /** `undefined` when no style asks for it. `null` stands for one taken away. */
  shown(name: string, value: unknown): string | boolean | null | undefined {
    const known = this.#names.get(name);
    if (!known) return undefined;
    if (value === null || typeof value === "boolean") return value;
    const text = String(value);
    if (/^(?:true|false)?$/.test(text) || known.has(`=${text}`)) return text;
    for (const [rule, said] of known)
      if (said && FITS[rule.slice(0, rule.indexOf("="))]!(text, said)) return said;
    return "";
  }
}

/**
 * The player loads nothing from outside, so an address in CSS is only a leak,
 * and a font without its file only weight: a Japanese one is hundreds of rules,
 * nine tenths of a snapshot. An emptied rule keeps the others' places.
 */
const stripCssUrls = (css: string): string =>
  css
    .replace(/url\(\s*(?!["']?data:)(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi, "none")
    .replace(/@font-face\s*\{(?![^}]*url\()[^}]*\}/gi, "@font-face{}");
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
  words: WordMask;
  keepAttributes: readonly string[];
  /** Whether the recorded node with this ID is a `<style>`. */
  isStyle: (id: number) => boolean;
  /**
   * The `style` of an element that is not recorded as it is, only its size. Asked
   * for each one whose size rrweb gives, and each field.
   */
  boxStyle?: (id: number) => string | null | undefined;
  /** A style that came after the elements it is for names these attributes. */
  onStyled?: (names: string[]) => void;
}

/** Cleans an rrweb event in place. `null` means: do not send it. */
export function createSanitizer(options: SanitizerOptions) {
  const kept = new Set([...KEPT_ATTRIBUTES, ...options.keepAttributes]);
  const styledBy = new StyledBy();

  const css = (value: string): string => {
    styledBy.read(value);
    return stripCssUrls(value);
  };

  const text = (value: string, inStyle: boolean): string => {
    const shown = value.startsWith(SHOWN);
    const plain = shown ? value.slice(SHOWN.length) : value;
    if (inStyle) return css(plain);
    return shown ? plain : maskText(plain);
  };

  const attribute = (name: string, value: unknown): unknown => {
    if (name === "value") return maskValue(String(value ?? ""));
    if (name === "placeholder") return options.words.hide(String(value ?? ""));
    if (!kept.has(name)) return styledBy.shown(name, value);
    if (name === "_cssText") return css(String(value));
    if (name === "style") return inlineStyle(value);
    return value;
  };

  /** Styles come first: they say which attributes of the others stay. */
  const attributes = (every: Record<string, unknown>[]): void => {
    const isStyled = (all: object): boolean => "_cssText" in all;
    for (const all of [...every.filter(isStyled), ...every.filter((all) => !isStyled(all))])
      for (const [name, value] of Object.entries(all)) {
        const clean = attribute(name, value);
        if (clean === undefined) delete all[name];
        else all[name] = clean;
      }
  };

  const nodes = (items: { node: serializedNodeWithId; inStyle: boolean }[]): void => {
    const found: Record<string, unknown>[] = [];
    const read = (item: serializedNodeWithId, inStyle: boolean): void => {
      if (item.type === NodeType.Text || item.type === NodeType.CDATA)
        item.textContent = text(item.textContent, inStyle) as "";
      else if (item.type === NodeType.Comment) item.textContent = "";
      else if (item.type === NodeType.Element) {
        if ("rr_width" in item.attributes || /^(?:input|textarea)$/i.test(item.tagName)) {
          const style = options.boxStyle?.(item.id);
          if (style) item.attributes.style = style;
        }
        found.push(item.attributes);
      }
      if ("childNodes" in item) {
        const isStyle =
          item.type === NodeType.Element &&
          item.tagName.toLowerCase() === "style";
        for (const child of item.childNodes) read(child, isStyle);
      }
    };
    for (const { node, inStyle } of items) read(node, inStyle);
    attributes(found);
  };

  const clean = (event: eventWithTime): eventWithTime | null => {
    switch (event.type) {
      case EventType.DomContentLoaded:
      case EventType.Load:
        return { type: event.type, data: {}, timestamp: event.timestamp };
      case EventType.Meta:
        event.data.href = maskAddress(event.data.href, options.maskUrl);
        return event;
      case EventType.FullSnapshot:
        nodes([{ node: event.data.node, inStyle: false }]);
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
        nodes(
          data.adds.map(({ node, parentId }) => ({ node, inStyle: options.isStyle(parentId) })),
        );
        for (const change of data.texts)
          if (change.value !== null)
            // A style's text carries the mark: `createTextMask` saw its element.
            change.value = change.value.startsWith(SHOWN)
              ? css(change.value.slice(SHOWN.length))
              : maskText(change.value);
        attributes(data.attributes.map((change) => change.attributes));
        break;
      case IncrementalSource.Input:
        data.text = maskValue(data.text);
        break;
      case IncrementalSource.StyleSheetRule:
        for (const add of data.adds ?? []) add.rule = css(add.rule);
        if (data.replace) data.replace = css(data.replace);
        if (data.replaceSync) data.replaceSync = css(data.replaceSync);
        break;
      case IncrementalSource.AdoptedStyleSheet:
        for (const sheet of data.styles ?? [])
          for (const add of sheet.rules) add.rule = css(add.rule);
        break;
      case IncrementalSource.StyleDeclaration:
        if (data.set?.value) data.set.value = stripInlineUrls(data.set.value);
        break;
    }
    return event;
  };

  return (event: eventWithTime): eventWithTime | null => {
    const cleaned = clean(event);
    if (styledBy.news.size) {
      // A snapshot has read its styles before its elements.
      if (event.type !== EventType.FullSnapshot) options.onStyled?.([...styledBy.news]);
      styledBy.news.clear();
    }
    return cleaned;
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
