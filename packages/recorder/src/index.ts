import {
  EventType,
  IncrementalSource,
  type eventWithTime,
} from "@rrweb/types";
import { maskAddress, maskUrl, maskValue, WordMask } from "./masking.ts";
import { createSanitizer, createTextMask, isWrittenIn } from "./privacy.ts";
import { isOver, newSession, type Session, SessionStore } from "./session.ts";
import { watchSignals } from "./signals.ts";
import { Transport } from "./transport.ts";

export { maskUrl } from "./masking.ts";

export interface ReplayOptions {
  /** The replay-kit server, for example `https://replay.example.com`. */
  endpoint: string;
  /** The project's public key. It can only write. */
  projectKey: string;
  /** Which screens may be recorded. There is no default on purpose. */
  shouldRecord: (url: URL) => boolean;
  /** The deployed version, so an error's line can be traced to its source. */
  release?: string;
  /** Short facts about the visit, such as a role. Never anything personal. */
  tags?: Record<string, string>;
  /** The share of sessions to record, from 0 to 1. Default 1. */
  sampleRate?: number;
  /**
   * What people entered and the page may show again, such as names and messages.
   * The page's text is recorded as it is, but these words become stars. The app
   * may add to the set at any time.
   */
  privateWords?: ReadonlySet<string>;
  /** Attributes to keep besides the ones that shape the layout. */
  keepAttributes?: string[];
  /** Replaces the default, which keeps plain words of the path only. */
  maskUrl?: (url: URL) => string;
}

export interface Replay {
  /** Call it once the visitor has agreed. Calling it again does nothing. */
  start(): void;
  /** Stops recording and forgets what has not been sent yet. */
  stop(): void;
}

// Not `picture`: it has no size of its own, only the `img` in it has.
const BLOCKED =
  "img, video, audio, canvas, iframe, object, embed, input[type=file], [data-replay-block]";

// Nothing tells when the screen that follows a private one has been drawn.
const AFTER_PRIVATE_SCREEN_MS = 1_000;

// A picture that grows smoothly changes its size with every frame.
const SIZES_TOGETHER_MS = 100;

const BY_A_PERSON = new Set<IncrementalSource>([
  IncrementalSource.MouseMove,
  IncrementalSource.MouseInteraction,
  IncrementalSource.Scroll,
  IncrementalSource.Input,
  IncrementalSource.TouchMove,
  IncrementalSource.Drag,
]);

export function createReplay(options: ReplayOptions): Replay {
  let stopAll: (() => void) | undefined;
  return {
    start() {
      // Also called while a page is rendered on a server.
      if (typeof window === "undefined" || stopAll) return;
      stopAll = record(options);
    },
    stop() {
      stopAll?.();
      stopAll = undefined;
    },
  };
}

function record(options: ReplayOptions): () => void {
  const endpoint = new URL(options.endpoint, location.href).href.replace(/\/$/, "");
  const mask = options.maskUrl ?? maskUrl;
  const sampleRate = options.sampleRate ?? 1;
  const store = new SessionStore(options.projectKey);
  const cleanups: (() => void)[] = [];
  const words = new WordMask(options.privateWords);

  let session: Session =
    store.take(Date.now()) ?? newSession(Date.now(), sampleRate);
  let ended = false;
  let rrweb: typeof import("@rrweb/record").record | undefined;
  let recording = false;
  let stopRrweb: (() => void) | undefined;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;

  const end = (): void => {
    if (ended) return;
    ended = true;
    pause();
    transport.discard();
    for (const cleanup of cleanups) cleanup();
  };

  const transport = new Transport({
    endpoint,
    projectKey: options.projectKey,
    release: options.release,
    tags: options.tags,
    fetch: window.fetch.bind(window),
    beacon: navigator.sendBeacon.bind(navigator),
    onGiveUp: end,
  });

  /** Changes attributes in the replay that rrweb itself does not tell of. */
  const change = (elements: Iterable<Element>, attributes: (element: Element) => object): void => {
    if (!recording || !session.id || isOver(session, Date.now())) return;
    const changes = [...elements]
      .map((element) => ({ id: rrweb?.mirror.getId(element) ?? -1, attributes: attributes(element) }))
      .filter(({ id }) => id > 0);
    if (!changes.length) return;
    const event = sanitize({
      type: EventType.IncrementalSnapshot,
      data: {
        source: IncrementalSource.Mutation,
        adds: [],
        removes: [],
        texts: [],
        attributes: changes as never,
      },
      timestamp: Date.now(),
    });
    if (event) transport.push(event);
  };

  const boxes = watchBoxes((sizes) =>
    change(sizes.keys(), (element) => {
      const [width, height] = sizes.get(element)!;
      return { style: { width, height } };
    }),
  );

  const sanitize = createSanitizer({
    maskUrl: mask,
    words,
    keepAttributes: options.keepAttributes ?? [],
    isStyle: (id) => rrweb?.mirror.getNode(id)?.nodeName.toUpperCase() === "STYLE",
    boxStyle: (id) => {
      const element = rrweb?.mirror.getNode(id);
      return element instanceof HTMLElement ? boxes.watch(element) : null;
    },
    onStyled: (names) =>
      // After the event with the style itself.
      queueMicrotask(() => {
        for (const name of names)
          change(document.querySelectorAll(`[${name}]`), (element) => ({
            [name]: element.getAttribute(name),
          }));
      }),
  });

  const snapshotAgain = (): void => {
    if (!recording) return;
    transport.begin(session.id);
    rrweb?.takeFullSnapshot();
  };

  const onEvent = (raw: eventWithTime): void => {
    // Whatever moved the page, nothing is kept once the address is a private one.
    if (recording) afterMove();
    if (!recording || !session.id) return;
    const now = Date.now();
    const byPerson =
      raw.type === EventType.IncrementalSnapshot && BY_A_PERSON.has(raw.data.source);
    if (isOver(session, now)) {
      // Nobody is there, and the page keeps changing by itself.
      if (!byPerson) return;
      session = newSession(now, sampleRate);
      // It gives every node a new ID, so this event's own no longer fits.
      return snapshotAgain();
    }
    if (byPerson) session.lastActiveAt = now;
    const event = sanitize(raw);
    if (event) transport.push(event);
  };

  const custom = (tag: string, payload: object): void => {
    if (recording && session.id && !isOver(session, Date.now()))
      transport.push({
        type: EventType.Custom,
        data: { tag, payload },
        timestamp: Date.now(),
      });
  };

  const mayRecord = (to: string | URL): boolean => {
    try {
      return options.shouldRecord(new URL(to, location.href)) === true;
    } catch {
      return false;
    }
  };

  const resume = (): void => {
    if (!rrweb || recording || ended || !mayRecord(location.href)) return;
    recording = true;
    transport.begin(session.id);
    custom("page", { url: maskAddress(location.href, mask) });
    stopRrweb = rrweb({
      emit: onEvent,
      maskAllInputs: true,
      maskInputFn: (value, field) => {
        if (isWrittenIn(field)) words.type(field, value);
        return maskValue(value);
      },
      maskTextSelector: "*",
      maskTextFn: createTextMask(words),
      blockSelector: BLOCKED,
      slimDOMOptions: "all",
      sampling: { scroll: 150, input: "last" },
      // Recording must never break the page.
      errorHandler: () => true,
    });
    // Ended by one of the first events.
    if (!recording) pause();
  };

  const pause = (): void => {
    clearTimeout(resumeTimer);
    recording = false;
    boxes.forget();
    stopRrweb?.();
    stopRrweb = undefined;
  };

  // A single-page app changes the address before or as it draws the new screen.
  const beforeMove = (to: string | URL | null | undefined): void => {
    if (to != null && !mayRecord(to)) pause();
  };
  let address = location.href;
  const afterMove = (): void => {
    if (address === location.href) return;
    address = location.href;
    if (!mayRecord(address)) pause();
    else if (recording) custom("page", { url: maskAddress(address, mask) });
    else {
      clearTimeout(resumeTimer);
      resumeTimer = setTimeout(resume, AFTER_PRIVATE_SCREEN_MS);
    }
  };
  for (const name of ["pushState", "replaceState"] as const) {
    const original = history[name];
    const watched: typeof original = function (this: History, state, title, url) {
      if (!ended) beforeMove(url);
      original.call(this, state, title, url);
      if (!ended) afterMove();
    };
    history[name] = watched;
    cleanups.push(() => {
      if (history[name] === watched) history[name] = original;
    });
  }

  const listen = (
    target: EventTarget,
    type: string,
    listener: (event: Event) => void,
  ): void => {
    target.addEventListener(type, listener, true);
    cleanups.push(() => target.removeEventListener(type, listener, true));
  };
  listen(window, "popstate", afterMove);
  listen(window, "hashchange", afterMove);
  // rrweb tells of a change only once the field is left. The page may show it sooner.
  listen(document, "input", (event) => {
    const field = event.composedPath()[0];
    if (isWrittenIn(field)) words.type(field, field.value);
  });
  listen(document, "visibilitychange", () => {
    if (document.visibilityState === "hidden") transport.flush();
  });
  listen(window, "pagehide", () => {
    transport.unload();
    store.leave(session);
  });
  listen(window, "pageshow", (event) => {
    if (!(event as PageTransitionEvent).persisted) return;
    // Back from the browser's page cache, after `pagehide` let go of the session.
    session = store.take(Date.now()) ?? newSession(Date.now(), sampleRate);
    snapshotAgain();
  });

  if (session.id) {
    cleanups.push(watchSignals(custom, mask, endpoint));
    import("@rrweb/record")
      .then((module) => {
        rrweb = module.record;
        resume();
      })
      .catch(end);
  }
  return end;
}

type Size = [width: string, height: string];

/**
 * Pictures are recorded as empty boxes and what is written in a field as three
 * stars, so neither has the size its content gives it. rrweb measures a picture
 * once, when it first sees it: often before it has loaded. This tells every size.
 */
function watchBoxes(onSizes: (sizes: Map<Element, Size>) => void) {
  const known = new WeakMap<Element, string>();
  const changed = new Set<HTMLElement>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tell = (): void => {
    timer = undefined;
    const sizes = new Map<Element, Size>();
    for (const element of changed) {
      if (!element.isConnected) {
        observer?.unobserve(element);
        continue;
      }
      const size = sizeOf(element);
      if (known.get(element) === size.join()) continue;
      known.set(element, size.join());
      sizes.set(element, size);
    }
    changed.clear();
    if (sizes.size) onSizes(sizes);
  };
  const observer =
    typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver((entries) => {
          for (const { target } of entries) changed.add(target as HTMLElement);
          timer ??= setTimeout(tell, SIZES_TOGETHER_MS);
        });
  return {
    /** Gives the `style` that draws the box, or `null` when it needs none. */
    watch(element: HTMLElement): string | null {
      const isField = /^(?:INPUT|TEXTAREA)$/.test(element.tagName) && !element.matches(BLOCKED);
      if (isField && getComputedStyle(element).getPropertyValue("field-sizing") !== "content")
        return null;
      const size = sizeOf(element);
      known.set(element, size.join());
      observer?.observe(element);
      const own = element.getAttribute("style");
      return `${own ? `${own};` : ""}box-sizing:border-box;width:${size[0]};height:${size[1]}`;
    },
    forget(): void {
      clearTimeout(timer);
      timer = undefined;
      changed.clear();
      observer?.disconnect();
    },
  };
}

/** With its padding and border. The layout's size, not what an animation makes of it. */
function sizeOf(element: HTMLElement): Size {
  const { width, height } = element.getBoundingClientRect();
  const { offsetWidth, offsetHeight } = element;
  const isDrawnAsLaidOut =
    Math.abs(width - offsetWidth) < 1 && Math.abs(height - offsetHeight) < 1;
  return isDrawnAsLaidOut
    ? [`${width}px`, `${height}px`]
    : [`${offsetWidth}px`, `${offsetHeight}px`];
}
