/**
 * How text, addresses and errors are hidden. Shared with the recorder for
 * native apps, so nothing here may need a browser or rrweb.
 */

const HIDDEN_VALUE = "***";

/** Keeps the shape of the text. Wide letters get a wide star, so lines wrap alike. */
export const maskText = (text: string): string =>
  text.replace(/\S/g, (letter) => (letter >= "\u1100" ? "＊" : "*"));

export const maskValue = (value: string): string => (value ? HIDDEN_VALUE : "");

const EMAIL = /[\w.%+-]{1,64}@[\w-]+(?:\.[\w-]+)+/g;
// Starts as a phone number does, so that dates and prices stay.
const PHONE = /(?<![\d.,/-])(?:\+\d{1,3}[\s(.-]*|\(?0)\d(?:[\s().-]{0,2}\d){7,11}(?!\d)/g;

// "Li" is not in "Link", nor a short name in a longer word of katakana. Other
// scripts put words together without a sign, so there it is hidden.
const RUNS = [/[a-z\d]/i, /[\u30a1-\u30fa\u30fc]/];
const isOneRun = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && RUNS.some((run) => run.test(a) && run.test(b));

/** One letter or a small number is everywhere, and says nothing about anybody. */
const isTelling = (word: string): boolean => word.length > 1 && !/^[\d\s.,]{0,3}$/.test(word);

// Somebody may be called "통" or "翼". One such letter is a name only on its own,
// or before what is written right after a name. Ranges, as an old Hermes cannot
// read \p{L} and would not start the app.
const HIRAGANA = "\u3041-\u3096";
const HAN = "\u3400-\u9fff";
const SYLLABLE = `${HIRAGANA}\u30a1-\u30fa${HAN}\uac00-\ud7a3`;
const isOneSyllable = (word: string): boolean => new RegExp(`^[${SYLLABLE}]$`).test(word);
const LETTER = `a-zA-Z\\d\u00c0-\u024f\u30fc${SYLLABLE}`;
const AFTER_NAME = "(?:씨)?(?:이|가|은|는|을|를|의|에|에게|에서|와|과|도|만)?";
function findOneSyllables(names: string[]): RegExp {
  const name = `[${names.join("")}]`;
  // Japanese has no spaces: there, hiragana is what stands around a name.
  const hanName = `(?=[${HAN}])${name}`;
  const wordBefore = LETTER.replace(HIRAGANA, "");
  return new RegExp(
    `${name}(?=님|さん|様)` +
      `|(?<![${LETTER}])${name}(?=${AFTER_NAME}(?![${LETTER}]))` +
      `|(?<![${wordBefore}])${hanName}(?=[はがをのにともへで]|(?![${LETTER}]))`,
    "g",
  );
}

/**
 * Text of the page is recorded as it is, except what somebody entered: the app
 * names such words, and what stands in a field is known here.
 */
export class WordMask {
  readonly #privateWords: ReadonlySet<string>;
  #known = 0;
  /** By their first two letters, so thousands of them cost no time. */
  readonly #byStart = new Map<string, Set<string>>();
  #oneSyllables: RegExp | undefined;
  /** A picture of a person often shows the first letter of the name instead. */
  readonly #initials = new Set<string>();
  readonly #fields = new WeakMap<object, { value: string }>();
  readonly #typed = new Set<{ value: string }>();

  /** The app may add to `privateWords` at any time. */
  constructor(privateWords: ReadonlySet<string> = new Set()) {
    this.#privateWords = privateWords;
  }

  /** What stands in a field now. It stays hidden after the field is gone. */
  type(field: object, value: string): void {
    let entry = this.#fields.get(field);
    if (!entry) {
      if (!value) return;
      this.#fields.set(field, (entry = { value }));
      this.#typed.add(entry);
    }
    entry.value = value;
  }

  hide(text: string): string {
    if (!/\S/.test(text)) return text;
    this.#learn();
    if (this.#initials.has(text.trim())) return maskText(text);
    const hidden = text.replace(EMAIL, maskText).replace(PHONE, maskText).split("");
    for (let at = 0; at < text.length - 1; at += 1)
      for (const word of this.#byStart.get(text.slice(at, at + 2)) ?? [])
        if (text.startsWith(word, at)) this.#star(text, hidden, at, word);
    if (this.#oneSyllables)
      for (const { 0: name, index } of text.matchAll(this.#oneSyllables))
        hidden[index] = maskText(name);
    for (const { value } of this.#typed)
      for (const word of linesOf(value))
        for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
          this.#star(text, hidden, at, word);
    return hidden.join("");
  }

  #star(text: string, hidden: string[], at: number, word: string): void {
    const end = at + word.length;
    if (isOneRun(text[at - 1], text[at]) || isOneRun(text[end - 1], text[end])) return;
    for (let i = at; i < end; i += 1) hidden[i] = maskText(text[i]!);
  }

  #learn(): void {
    if (this.#privateWords.size === this.#known) return;
    this.#known = this.#privateWords.size;
    for (const value of this.#privateWords)
      for (const word of linesOf(value)) {
        const start = word.slice(0, 2);
        if (/[a-z\u00c0-\uffff]/i.test(word[0]!)) this.#initials.add(word[0]!);
        const words = this.#byStart.get(start);
        if (words) words.add(word);
        else this.#byStart.set(start, new Set([word]));
      }
    const names = [...this.#privateWords].map((word) => word.trim()).filter(isOneSyllable);
    if (names.length) this.#oneSyllables = findOneSyllables(names);
  }
}

/** A page may show each line on its own. */
const linesOf = (value: string): string[] =>
  value.split("\n").map((line) => line.trim()).filter(isTelling);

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

/** `maskUrl` for places whose `URL` cannot be relied on, such as React Native. */
export function maskWebAddress(address: string): string {
  const parts = /^(https?:\/\/)(?:[^/?#@]*@)?([^/?#@]+)([^?#]*)/i.exec(address);
  return parts ? parts[1] + parts[2]! + (maskPath(parts[3]!) || "/") : "";
}

/**
 * An error's words may quote what a person typed or a server answered. English
 * prose and identifiers stay; the code location travels separately.
 */
export function scrubMessage(text: string): string {
  return text
    .slice(0, 2000)
    .replace(/https?:\/\/[^\s"'`<>)]+/g, maskWebAddress)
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
