import { type Frame, maskAddress, scrubMessage, stackFrames } from "./masking.ts";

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

export interface ReporterOptions {
  emit: Emit;
  /** Makes a request's address whole. */
  resolve: (address: string) => string;
  mask: (address: string) => string;
  framesOf: (stack: unknown) => Frame[];
  /** Requests to here are the recorder's own. */
  ownEndpoint: string;
}

export interface Reporter {
  error(from: Signals["error"]["from"], value: unknown): void;
  request(method: string, address: string, status: number, startedAt: number): void;
  close(): void;
}

/** Never a request's body, headers or query, nor an error's words as they are. */
export function createReporter(options: ReporterOptions): Reporter {
  let left = MOST_PER_PAGE;
  const report: Emit = (tag, payload) => {
    if (left-- > 0) options.emit(tag, payload);
  };
  return {
    error(from, value) {
      const isError = value instanceof Error;
      report("error", {
        from,
        name: isError ? value.name.slice(0, 100) : "",
        message: scrubMessage(
          isError ? value.message : typeof value === "string" ? value : "",
        ),
        frames: isError ? options.framesOf(value.stack) : [],
      });
    },
    request(method, address, status, startedAt) {
      const ms = Math.round(performance.now() - startedAt);
      if (status > 0 && status < 400 && ms < SLOW_MS) return;
      const url = options.resolve(address);
      if (url.startsWith(options.ownEndpoint)) return;
      report("request", {
        method: method.toUpperCase().slice(0, 10),
        url: options.mask(url),
        status,
        ms,
      });
    },
    close() {
      left = 0;
    },
  };
}

export function watchConsole(reporter: Reporter): () => void {
  const consoleError = console.error;
  const watched = (...args: unknown[]) => {
    consoleError.apply(console, args);
    reporter.error("console", args.find((arg) => arg instanceof Error) ?? args[0]);
  };
  console.error = watched;
  return () => {
    // Leave alone what someone else has wrapped since; `close` keeps it silent.
    if (console.error === watched) console.error = consoleError;
  };
}

/** Reports failed or slow requests. Returns the function that puts all back. */
export function watchRequests(reporter: Reporter): () => void {
  // React Native's `fetch` makes an XMLHttpRequest, which must not count twice.
  let inFetch = false;
  const ownFetch = globalThis.fetch;
  const watchedFetch: typeof fetch = async (input, init) => {
    const mode = init?.mode ?? (input instanceof Request ? input.mode : "");
    // Analytics use this. The browser hides the answer, so nobody can tell
    // whether it failed: it always looks like status 0.
    if (mode === "no-cors") return ownFetch.call(globalThis, input, init);
    const startedAt = performance.now();
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    const address = input instanceof Request ? input.url : String(input);
    try {
      let answer: Promise<Response>;
      inFetch = true;
      try {
        answer = ownFetch.call(globalThis, input, init);
      } finally {
        inFetch = false;
      }
      const response = await answer;
      quietly(() => reporter.request(method, address, response.status, startedAt));
      return response;
    } catch (error) {
      // The page itself gave up on this one.
      if ((error as Error | null)?.name !== "AbortError")
        quietly(() => reporter.request(method, address, 0, startedAt));
      throw error;
    }
  };
  globalThis.fetch = watchedFetch;

  const xhr = XMLHttpRequest.prototype;
  const { open, send } = xhr;
  const requests = new WeakMap<XMLHttpRequest, { method: string; url: string }>();
  const watchedOpen = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    ...rest: [boolean?, string?, string?]
  ) {
    if (!inFetch) requests.set(this, { method, url: String(url) });
    return (open as (...args: unknown[]) => void).call(this, method, url, ...rest);
  };
  const watchedSend: typeof send = function (this: XMLHttpRequest, body) {
    const request = requests.get(this);
    if (request) {
      const startedAt = performance.now();
      const done = () =>
        quietly(() =>
          reporter.request(request.method, request.url, this.status, startedAt),
        );
      for (const type of ["load", "error", "timeout"])
        this.addEventListener(type, done, { once: true });
    }
    return send.call(this, body);
  };
  xhr.open = watchedOpen as typeof open;
  xhr.send = watchedSend;

  return () => {
    if (globalThis.fetch === watchedFetch) globalThis.fetch = ownFetch;
    if (xhr.open === watchedOpen) xhr.open = open;
    if (xhr.send === watchedSend) xhr.send = send;
  };
}

/** What goes wrong in a browser. Returns the function that puts the page back. */
export function watchSignals(
  emit: Emit,
  maskUrl: (url: URL) => string,
  ownEndpoint: string,
): () => void {
  const reporter = createReporter({
    emit,
    resolve: (address) => new URL(address, location.href).href,
    mask: (address) => maskAddress(address, maskUrl),
    framesOf: stackFrames,
    ownEndpoint,
  });
  const onError = (event: ErrorEvent) =>
    // A picture that fails to load arrives here too, without either.
    (event.error || event.message) &&
    reporter.error("uncaught", event.error ?? event.message);
  const onRejection = (event: PromiseRejectionEvent) =>
    reporter.error("promise", event.reason);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  const cleanups = [watchConsole(reporter), watchRequests(reporter)];

  return () => {
    reporter.close();
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    for (const cleanup of cleanups) cleanup();
  };
}

/** Watching must never break what it watches. */
export function quietly(action: () => void): void {
  try {
    action();
  } catch {
    // An address that does not parse, for example.
  }
}
