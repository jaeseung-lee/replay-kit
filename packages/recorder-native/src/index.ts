import {
  AppState,
  Dimensions,
  Platform,
  StyleSheet,
  TurboModuleRegistry,
} from "react-native";
import { type Frame, maskPath, maskWebAddress, WordMask } from "../../recorder/src/masking.ts";
import { isOver, newSession, type Session } from "../../recorder/src/session.ts";
import {
  createReporter,
  quietly,
  watchConsole,
  watchRequests,
} from "../../recorder/src/signals.ts";
import { Transport } from "../../recorder/src/transport.ts";
import { Screen } from "./screen.ts";

export interface NativeReplayOptions {
  /** The replay-kit server, for example `https://replay.example.com`. */
  endpoint: string;
  /** The project's public key. It can only write. */
  projectKey: string;
  /** Names the app in every address: `my-app` gives `app://my-app/orders/:id`. */
  app: string;
  /** Which screens may be recorded. There is no default on purpose. */
  shouldRecord: (path: string) => boolean;
  /** The app's version. */
  release?: string;
  /** Short facts about the visit, such as a role. Never anything personal. */
  tags?: Record<string, string>;
  /**
   * What people entered and the app may show again, such as names and messages.
   * The app's text is recorded as it is, but these words become stars. The app
   * may add to the set at any time.
   */
  privateWords?: ReadonlySet<string>;
  /** The share of sessions to record, from 0 to 1. Default 1. */
  sampleRate?: number;
  /**
   * For an app nobody touches, such as a sign in a shop. It has no picture of
   * the screen, only what goes wrong, and never waits for a person.
   */
  unattended?: boolean;
}

interface TouchEvent {
  nativeEvent: { pageX: number; pageY: number };
  target: unknown;
}

export interface NativeReplay {
  /** Calling it again does nothing. */
  start(): void;
  /** Stops recording and forgets what has not been sent yet. */
  stop(): void;
  /** Says which screen is open. Call it before that screen is painted. */
  showScreen(path: string): void;
  /** For the view around the whole app. */
  rootProps: {
    ref: (element: unknown) => void;
    collapsable: false;
    onTouchStartCapture: (event: TouchEvent) => void;
    onTouchMoveCapture: (event: TouchEvent) => void;
    onTouchEndCapture: (event: TouchEvent) => void;
    onTouchCancelCapture: (event: TouchEvent) => void;
  };
}

// rrweb's numbers.
const META = 4;
const FULL_SNAPSHOT = 2;
const INCREMENTAL = 3;
const CUSTOM = 5;
const CLICK = 2;
const TOUCH_START = 7;
const TOUCH_END = 9;
const TOUCH_CANCEL = 10;

const LOOK_EVERY_MS = 500;
// Nobody has touched it for a while, so little changes.
const LOOK_SELDOM_MS = 2_000;
const QUIET_AFTER_MS = 10_000;
// Looking may take this share of the app's time, whatever the screen holds.
const LOOK_SHARE = 0.04;
const AFTER_TOUCH_MS = 150;
const AFTER_PRIVATE_SCREEN_MS = 1_000;
const MOVE_EVERY_MS = 100;
const TAP_PX = 10;
// The app closes after an error like this one. What led to it goes out first.
const BEFORE_CRASH_MS = 1_500;

interface Touch {
  id: number;
  x: number;
  y: number;
}

interface Current {
  root: unknown;
  path: string | undefined;
}

interface Recording {
  end(): void;
  shown(): void;
  touch(type: number, event: TouchEvent): void;
  move(event: TouchEvent): void;
}

export function createNativeReplay(options: NativeReplayOptions): NativeReplay {
  const current: Current = { root: null, path: undefined };
  let recording: Recording | undefined;
  const touch = (type: number) => (event: TouchEvent) =>
    quietly(() => recording?.touch(type, event));
  return {
    start() {
      // An app that cannot be recorded still has to open.
      quietly(() => {
        recording ??= record(options, current);
      });
    },
    stop() {
      recording?.end();
      recording = undefined;
    },
    showScreen(path) {
      if (path === current.path) return;
      current.path = path;
      recording?.shown();
    },
    rootProps: {
      ref: (element) => {
        current.root = element;
      },
      collapsable: false,
      onTouchStartCapture: touch(TOUCH_START),
      onTouchMoveCapture: (event) => quietly(() => recording?.move(event)),
      onTouchEndCapture: touch(TOUCH_END),
      onTouchCancelCapture: touch(TOUCH_CANCEL),
    },
  };
}

function record(options: NativeReplayOptions, current: Current): Recording {
  const endpoint = options.endpoint.replace(/\/$/, "");
  const sampleRate = options.sampleRate ?? 1;
  const cleanups: (() => void)[] = [];
  const screen = new Screen(StyleSheet.flatten, new WordMask(options.privateWords));

  let session: Session = newSession(Date.now(), sampleRate);
  let ended = false;
  let recording = false;
  let lookTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let lookMs = 0;
  let touchedAt = Date.now();
  let movedAt = 0;
  let down: Touch | undefined;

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
    tags: { platform: `${Platform.OS} ${Platform.Version}`, ...options.tags },
    // Taken before anything wraps it.
    fetch: globalThis.fetch.bind(globalThis),
    // React Native cannot compress, nor send bytes it has made itself.
    pack: async (body) => body,
    onGiveUp: end,
  });

  const push = (type: number, data: object): void =>
    transport.push({ type, data, timestamp: Date.now() });
  const address = (): string => `app://${options.app}${maskPath(current.path ?? "/")}`;
  const isRecorded = (): boolean => {
    try {
      return current.path !== undefined && options.shouldRecord(current.path) === true;
    } catch {
      return false;
    }
  };

  /** Starts a run of events that can be played without the ones before. */
  const begin = (): void => {
    transport.begin(session.id);
    push(CUSTOM, { tag: "page", payload: { url: address() } });
    const { width, height } = Dimensions.get("window");
    push(META, { href: address(), width: Math.round(width), height: Math.round(height) });
    push(FULL_SNAPSHOT, screen.snapshot(options.unattended ? null : current.root, height));
    lookAgainIn(LOOK_EVERY_MS);
  };

  const beginNewSession = (): void => {
    session = newSession(Date.now(), sampleRate);
    if (session.id) begin();
  };

  const custom = (tag: string, payload: object): void => {
    if (!recording || !session.id) return;
    if (options.unattended) {
      if (isOver(session, Date.now())) beginNewSession();
      session.lastActiveAt = Date.now();
    }
    if (session.id && !isOver(session, Date.now())) push(CUSTOM, { tag, payload });
  };

  const lookAgainIn = (ms: number): void => {
    clearTimeout(lookTimer);
    lookTimer = undefined;
    if (recording && !options.unattended) lookTimer = setTimeout(look, ms);
  };

  const look = (): void => {
    // Whoever comes back to it starts a new session by touching it.
    if (!recording || !session.id || isOver(session, Date.now())) return;
    if (AppState.currentState !== "active") return;
    const startedAt = performance.now();
    try {
      const { height } = Dimensions.get("window");
      for (const data of screen.changes(current.root, height)) push(INCREMENTAL, data);
    } catch {
      // A version of React Native that keeps its screen another way. Errors and
      // requests are still worth having.
      return;
    }
    lookMs = performance.now() - startedAt;
    const isQuiet = Date.now() - touchedAt > QUIET_AFTER_MS;
    lookAgainIn(Math.max(isQuiet ? LOOK_SELDOM_MS : LOOK_EVERY_MS, lookMs / LOOK_SHARE));
  };

  const pause = (): void => {
    clearTimeout(lookTimer);
    clearTimeout(resumeTimer);
    recording = false;
    down = undefined;
  };

  const resume = (): void => {
    if (ended || recording || !isRecorded()) return;
    recording = true;
    if (isOver(session, Date.now())) beginNewSession();
    else if (session.id) begin();
  };

  const shown = (): void => {
    if (ended) return;
    if (!isRecorded()) pause();
    else if (recording) {
      custom("page", { url: address() });
      lookAgainIn(AFTER_TOUCH_MS);
    } else {
      clearTimeout(resumeTimer);
      resumeTimer = setTimeout(resume, AFTER_PRIVATE_SCREEN_MS);
    }
  };

  const person = (): boolean => {
    if (!recording) return false;
    const now = Date.now();
    touchedAt = now;
    if (isOver(session, now)) beginNewSession();
    session.lastActiveAt = now;
    return Boolean(session.id);
  };

  const interact = (type: number, { id, x, y }: Touch): void =>
    push(INCREMENTAL, { source: 2, type, id, x, y, pointerType: 2 });

  const touchOf = (event: TouchEvent): Touch => ({
    id: screen.idOf(event.target),
    x: Math.round(event.nativeEvent.pageX),
    y: Math.round(event.nativeEvent.pageY),
  });

  const reporter = createReporter({
    emit: custom,
    resolve: (address) => address,
    mask: maskWebAddress,
    framesOf: appFrames,
    ownEndpoint: endpoint,
  });
  if (session.id) {
    cleanups.push(
      () => reporter.close(),
      watchConsole({
        ...reporter,
        // React Native says a fatal error here first. A moment later it is known
        // to be one, and `close` has made this silent.
        error: (from, value) => void Promise.resolve().then(() => reporter.error(from, value)),
      }),
      watchRequests(reporter),
      watchErrors(reporter.error, async () => {
        reporter.close();
        if (!recording || !session.id) return;
        transport.flush();
        const until = Date.now() + BEFORE_CRASH_MS;
        while (transport.isWaiting && Date.now() < until)
          await new Promise((done) => setTimeout(done, 50));
      }),
    );
    const state = AppState.addEventListener("change", (now) => {
      if (now === "active") lookAgainIn(AFTER_TOUCH_MS);
      else transport.flush();
    });
    const size = Dimensions.addEventListener("change", () => {
      if (!recording || isOver(session, Date.now())) return;
      const { width, height } = Dimensions.get("window");
      push(INCREMENTAL, { source: 4, width: Math.round(width), height: Math.round(height) });
      lookAgainIn(AFTER_TOUCH_MS);
    });
    cleanups.push(() => state.remove(), () => size.remove());
    // The first screen is drawn a moment after the app says which one it is.
    resumeTimer = setTimeout(resume, AFTER_TOUCH_MS);
  }

  return {
    end,
    shown,
    touch(type, event) {
      if (!person()) return;
      const touch = touchOf(event);
      if (type !== TOUCH_START && down) touch.id = down.id;
      interact(type, touch);
      if (type === TOUCH_START) down = touch;
      else {
        const isTap =
          type === TOUCH_END && down && Math.hypot(touch.x - down.x, touch.y - down.y) <= TAP_PX;
        if (isTap) interact(CLICK, touch);
        down = undefined;
        lookAgainIn(AFTER_TOUCH_MS);
      }
    },
    move(event) {
      const now = Date.now();
      if (now - movedAt < MOVE_EVERY_MS || !person()) return;
      movedAt = now;
      const { x, y } = touchOf(event);
      const id = down?.id ?? screen.idOf(null);
      push(INCREMENTAL, { source: 6, positions: [{ x, y, id, timeOffset: 0 }] });
    },
  };
}

interface NativeGlobals {
  __DEV__?: boolean;
  HermesInternal?: {
    enablePromiseRejectionTracker?(options: {
      allRejections: boolean;
      onUnhandled: (id: number, error: unknown) => void;
    }): void;
  };
}

/** What React Native tells the native side about an error. */
interface Exception {
  isFatal: boolean;
  message: string;
  /** Without the name and the component stack, when `message` has them. */
  originalMessage: string | null;
  name: string | null;
  extraData?: { rawStack?: string };
}

/** Not while developing: React Native then shows errors its own way. */
function watchErrors(
  report: (from: "uncaught" | "promise", error: unknown) => void,
  beforeCrash: () => Promise<void>,
): () => void {
  const globals = globalThis as unknown as NativeGlobals;
  if (globals.__DEV__) return () => {};
  let isWatching = true;
  // Every way to crash ends here, also an error while drawing, which the global
  // handler never hears of.
  const native = TurboModuleRegistry.get<{
    reportException?: (exception: Exception) => void;
  }>("ExceptionsManager");
  const own = native?.reportException;
  if (native && own)
    native.reportException = (exception) => {
      const crash = () => own.call(native, exception);
      if (!isWatching || !exception.isFatal) return crash();
      isWatching = false;
      quietly(() => {
        const error = new Error(exception.originalMessage ?? exception.message);
        error.name = exception.name ?? "Error";
        error.stack = exception.extraData?.rawStack ?? "";
        report("uncaught", error);
      });
      void beforeCrash().then(crash, crash);
    };
  // There can be only one, and outside development nobody has set it.
  globals.HermesInternal?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, error) => {
      if (isWatching) quietly(() => report("promise", error));
    },
  });
  return () => {
    isWatching = false;
  };
}

/** Hermes says `at press (address at /…/main.jsbundle:1:2345)`. */
export function appFrames(stack: unknown): Frame[] {
  if (typeof stack !== "string") return [];
  const frames: Frame[] = [];
  for (const line of stack.split("\n")) {
    const place = /([\w.-]+):(\d+):(\d+)\)?$/.exec(line.trim());
    if (!place || !/^\s*at |@/.test(line)) continue;
    const fn = /^\s*(?:at (?:async )?([\w$.<>]+) \(|([\w$.<>]*)@)/.exec(line);
    frames.push({
      fn: fn?.[1] ?? fn?.[2] ?? "",
      file: place[1]!,
      line: Number(place[2]),
      column: Number(place[3]),
    });
    if (frames.length === 20) break;
  }
  return frames;
}
