import { type Frame, maskAddress, scrubMessage, stackFrames } from "./privacy.ts";

const SLOW_MS = 10_000;
// An error in a loop must not fill the session.
const MOST_PER_PAGE = 300;

export interface Signals {
  error: {
    from: "uncaught" | "promise" | "console";
    name: string;
    message: string;
    frames: Frame[];
  };
  request: { method: string; url: string; status: number; ms: number };
}

export type Emit = <Tag extends keyof Signals>(
  tag: Tag,
  payload: Signals[Tag],
) => void;

/**
 * Reports errors and failed or slow requests. Never a request's body, headers
 * or query. Returns the function that puts the page back as it was.
 */
export function watchSignals(
  emit: Emit,
  maskUrl: (url: URL) => string,
  ownEndpoint: string,
): () => void {
  let left = MOST_PER_PAGE;
  const report: Emit = (tag, payload) => {
    if (left-- > 0) emit(tag, payload);
  };

  const reportError = (from: Signals["error"]["from"], value: unknown): void => {
    const isError = value instanceof Error;
    report("error", {
      from,
      name: isError ? value.name.slice(0, 100) : "",
      message: scrubMessage(
        isError ? value.message : typeof value === "string" ? value : "",
      ),
      frames: isError ? stackFrames(value.stack) : [],
    });
  };
  const onError = (event: ErrorEvent) =>
    // A picture that fails to load arrives here too, without either.
    (event.error || event.message) &&
    reportError("uncaught", event.error ?? event.message);
  const onRejection = (event: PromiseRejectionEvent) =>
    reportError("promise", event.reason);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);

  const consoleError = console.error;
  const watchedConsoleError = (...args: unknown[]) => {
    consoleError.apply(console, args);
    reportError("console", args.find((arg) => arg instanceof Error) ?? args[0]);
  };
  console.error = watchedConsoleError;

  const reportRequest = (
    method: string,
    address: string,
    status: number,
    startedAt: number,
  ): void => {
    const ms = Math.round(performance.now() - startedAt);
    if (status > 0 && status < 400 && ms < SLOW_MS) return;
    const url = new URL(address, location.href).href;
    if (url.startsWith(ownEndpoint)) return;
    report("request", {
      method: method.toUpperCase().slice(0, 10),
      url: maskAddress(url, maskUrl),
      status,
      ms,
    });
  };

  const pageFetch = window.fetch;
  const watchedFetch: typeof fetch = async (input, init) => {
    const mode = init?.mode ?? (input instanceof Request ? input.mode : "");
    // Analytics use this. The browser hides the answer, so nobody can tell
    // whether it failed: it always looks like status 0.
    if (mode === "no-cors") return pageFetch.call(window, input, init);
    const startedAt = performance.now();
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    const address = input instanceof Request ? input.url : String(input);
    try {
      const response = await pageFetch.call(window, input, init);
      quietly(() => reportRequest(method, address, response.status, startedAt));
      return response;
    } catch (error) {
      // The page itself gave up on this one.
      if ((error as Error | null)?.name !== "AbortError")
        quietly(() => reportRequest(method, address, 0, startedAt));
      throw error;
    }
  };
  window.fetch = watchedFetch;

  const xhr = XMLHttpRequest.prototype;
  const { open, send } = xhr;
  const requests = new WeakMap<XMLHttpRequest, { method: string; url: string }>();
  const watchedOpen = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    ...rest: [boolean?, string?, string?]
  ) {
    requests.set(this, { method, url: String(url) });
    return (open as (...args: unknown[]) => void).call(this, method, url, ...rest);
  };
  const watchedSend: typeof send = function (this: XMLHttpRequest, body) {
    const request = requests.get(this);
    if (request) {
      const startedAt = performance.now();
      const done = () =>
        quietly(() =>
          reportRequest(request.method, request.url, this.status, startedAt),
        );
      for (const type of ["load", "error", "timeout"])
        this.addEventListener(type, done, { once: true });
    }
    return send.call(this, body);
  };
  xhr.open = watchedOpen as typeof open;
  xhr.send = watchedSend;

  return () => {
    left = 0;
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    // Leave alone what someone else has wrapped since; `left` keeps it silent.
    if (console.error === watchedConsoleError) console.error = consoleError;
    if (window.fetch === watchedFetch) window.fetch = pageFetch;
    if (xhr.open === watchedOpen) xhr.open = open;
    if (xhr.send === watchedSend) xhr.send = send;
  };
}

/** Watching must never break what it watches. */
function quietly(action: () => void): void {
  try {
    action();
  } catch {
    // An address that does not parse, for example.
  }
}
