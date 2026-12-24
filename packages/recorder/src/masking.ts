/**
 * How text, addresses and errors are hidden. Shared with the recorder for
 * native apps, so nothing here may need a browser or rrweb.
 */

const HIDDEN_VALUE = "***";

/** Keeps the shape of the text. Wide letters get a wide star, so lines wrap alike. */
export const maskText = (text: string): string =>
  text.replace(/\S/g, (letter) => (letter >= "\u1100" ? "＊" : "*"));

export const maskValue = (value: string): string => (value ? HIDDEN_VALUE : "");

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
