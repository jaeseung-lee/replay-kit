const CUT_AFTER_MS = 5_000;
// The most a page may still send while it closes, for all requests together.
const CUT_AT_CHARS = 60_000;
const GIVE_UP_AT_CHARS = 4_000_000;
const FIRST_RETRY_MS = 2_000;
const LAST_RETRY_MS = 60_000;

interface Chunk {
  url: string;
  body: string;
}

export interface TransportOptions {
  endpoint: string;
  projectKey: string;
  release?: string;
  tags?: Record<string, string>;
  /** The page's own `fetch`, taken before anything wraps it. */
  fetch: typeof fetch;
  /** Only a web page needs one, to send while it closes. */
  beacon?: (url: string, body: Blob) => boolean;
  /** Makes a chunk's text what is sent. The default is gzip, where there is one. */
  pack?: (body: string) => Promise<Blob | string>;
  /**
   * The server refused the data, or stayed away until too much had piled up.
   * The queue is gone, and what follows would not make sense without it.
   */
  onGiveUp: () => void;
}

/**
 * Sends events in numbered chunks, one request at a time. The server ignores a
 * chunk it already has, so sending one twice is harmless.
 */
export class Transport {
  readonly #options: TransportOptions;
  #stream = "";
  #seq = 0;
  #events: string[] = [];
  #eventChars = 0;
  #queue: Chunk[] = [];
  #queueChars = 0;
  #sending = false;
  #retryMs = FIRST_RETRY_MS;
  #cutTimer: ReturnType<typeof setTimeout> | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #generation = 0;

  constructor(options: TransportOptions) {
    this.#options = options;
  }

  /** Later events belong to this session and to a new, unbroken run of chunks. */
  begin(sessionId: string): void {
    this.#cut();
    this.#stream = `${sessionId}/${randomId()}`;
    this.#seq = 0;
  }

  push(event: unknown): void {
    const json = JSON.stringify(event);
    if (this.#eventChars + json.length > CUT_AT_CHARS) this.flush();
    this.#events.push(json);
    this.#eventChars += json.length;
    this.#cutTimer ??= setTimeout(() => this.flush(), CUT_AFTER_MS);
  }

  /** Whether something cut off waits to arrive. */
  get isWaiting(): boolean {
    return this.#queue.length > 0;
  }

  flush(): void {
    this.#cut();
    if (this.#retryTimer && this.#queueChars > GIVE_UP_AT_CHARS) this.#giveUp();
    else void this.#send();
  }

  /** The page is closing: hands over what is left, as far as the browser takes it. */
  unload(): void {
    this.#cut();
    for (const { url, body } of this.#queue)
      if (!this.#options.beacon?.(url, textBlob(body))) break;
    this.discard();
  }

  /** Forgets everything not yet sent. A request already on its way still arrives. */
  discard(): void {
    clearTimeout(this.#cutTimer);
    clearTimeout(this.#retryTimer);
    this.#cutTimer = this.#retryTimer = undefined;
    this.#events = [];
    this.#queue = [];
    this.#eventChars = this.#queueChars = 0;
    this.#sending = false;
    this.#retryMs = FIRST_RETRY_MS;
    this.#generation += 1;
  }

  #giveUp(): void {
    this.discard();
    this.#options.onGiveUp();
  }

  #cut(): void {
    clearTimeout(this.#cutTimer);
    this.#cutTimer = undefined;
    if (!this.#events.length) return;
    const { endpoint, projectKey, release, tags } = this.#options;
    const head = JSON.stringify({ v: 1, release, tags });
    const body = `${head.slice(0, -1)},"events":[${this.#events.join(",")}]}`;
    const url = `${endpoint}/v1/chunks/${this.#stream}/${this.#seq}?key=${encodeURIComponent(projectKey)}`;
    this.#queue.push({ url, body });
    this.#queueChars += body.length;
    this.#seq += 1;
    this.#events = [];
    this.#eventChars = 0;
  }

  async #send(): Promise<void> {
    if (this.#sending || this.#retryTimer) return;
    this.#sending = true;
    const generation = this.#generation;
    while (this.#queue[0]) {
      const chunk = this.#queue[0];
      const packed = await (this.#options.pack ?? compressed)(chunk.body);
      // Discarded meanwhile, so it must not go out any more.
      if (generation !== this.#generation) return;
      const status = await this.#post(chunk.url, packed);
      if (generation !== this.#generation) return;
      if (status >= 200 && status < 300) {
        this.#queue.shift();
        this.#queueChars -= chunk.body.length;
        this.#retryMs = FIRST_RETRY_MS;
      } else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        return this.#giveUp();
      } else {
        this.#retryTimer = setTimeout(() => {
          this.#retryTimer = undefined;
          void this.#send();
        }, this.#retryMs);
        this.#retryMs = Math.min(this.#retryMs * 2, LAST_RETRY_MS);
        break;
      }
    }
    this.#sending = false;
  }

  /** The response's status, or 0 when there was none. */
  async #post(url: string, body: Blob | string): Promise<number> {
    try {
      const response = await this.#options.fetch(url, {
        method: "POST",
        body,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      return response.status;
    } catch {
      return 0;
    }
  }
}

// `text/plain` spares every chunk a CORS preflight. The server tells gzip from
// JSON by the first bytes.
const textBlob = (part: BlobPart): Blob =>
  new Blob([part], { type: "text/plain" });

async function compressed(body: string): Promise<Blob> {
  if (typeof CompressionStream === "undefined") return textBlob(body);
  const stream = new Blob([body])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return textBlob(await new Response(stream).arrayBuffer());
}

/**
 * Works on http pages too, where `crypto.randomUUID` does not exist, and in
 * React Native, which has no `crypto`. It only has to be unlike the others.
 */
export function randomId(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto === "undefined")
    for (const index of bytes.keys()) bytes[index] = Math.random() * 256;
  else crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
