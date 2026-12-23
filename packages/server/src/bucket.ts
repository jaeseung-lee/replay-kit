import { setTimeout as wait } from "node:timers/promises";
import { GoogleAuth } from "google-auth-library";
import { checkKey, type ReplayStore, type StoredObject } from "./store.ts";

const MOST_TRIES = 4;
const FIRST_WAIT_MS = 500;
const TRY_AGAIN = new Set([408, 429, 500, 502, 503, 504]);

export interface BucketOptions {
  /**
   * An access token that can read and write the bucket. By default Google's own
   * sign-in: the account of the machine on Google Cloud, and Application Default
   * Credentials elsewhere.
   */
  getToken?: () => Promise<string>;
  /** Default `https://storage.googleapis.com`. */
  endpoint?: string;
  /** How long one try may take. Default 60 seconds. */
  timeoutMs?: number;
}

/** Keeps every object in a Google Cloud Storage bucket. */
export class BucketStore implements ReplayStore {
  readonly #objects: string;
  readonly #getToken: () => Promise<string>;
  readonly #endpoint: string;
  readonly #timeoutMs: number;

  constructor(bucket: string, options: BucketOptions = {}) {
    this.#objects = `/storage/v1/b/${encodeURIComponent(bucket)}/o`;
    this.#getToken = options.getToken ?? googleSignIn();
    this.#endpoint = options.endpoint ?? "https://storage.googleapis.com";
    this.#timeoutMs = options.timeoutMs ?? 60_000;
  }

  async put(key: string, body: Buffer): Promise<void> {
    checkKey(key);
    const query = new URLSearchParams({ uploadType: "media", name: key });
    const type = key.endsWith(".gz") ? "application/gzip" : "application/json";
    await this.#send("POST", `/upload${this.#objects}?${query}`, { body, type });
  }

  async get(key: string): Promise<Buffer | null> {
    return this.#send("GET", `${this.#object(key)}?alt=media`, { mayBeMissing: true });
  }

  async list(prefix: string): Promise<StoredObject[]> {
    checkKey(prefix.replace(/\/$/, ""));
    const objects: StoredObject[] = [];
    const query = new URLSearchParams({
      prefix,
      fields: "items(name,size,timeCreated),nextPageToken",
    });
    while (true) {
      const answer = await this.#send("GET", `${this.#objects}?${query}`);
      const { items = [], nextPageToken } = JSON.parse(answer!.toString("utf8"));
      for (const { name, size, timeCreated } of items)
        // Overwriting an object creates it anew. Its `updated` would also move
        // when only its storage class changes.
        objects.push({ key: name, size: Number(size), updatedAt: Date.parse(timeCreated) });
      if (!nextPageToken) return objects;
      query.set("pageToken", nextPageToken);
    }
  }

  async delete(key: string): Promise<void> {
    await this.#send("DELETE", this.#object(key), { mayBeMissing: true });
  }

  #object(key: string): string {
    checkKey(key);
    return `${this.#objects}/${encodeURIComponent(key)}`;
  }

  /**
   * Tries again when that can help: doing any of these requests twice ends the
   * same way as doing it once. `null` when the object is missing and may be.
   */
  async #send(
    method: string,
    path: string,
    options: { body?: Buffer; type?: string; mayBeMissing?: boolean } = {},
  ): Promise<Buffer | null> {
    const { body, type, mayBeMissing } = options;
    for (let tries = 1; ; tries += 1) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${await this.#getToken()}`,
        ...(type && { "content-type": type }),
      };
      const signal = AbortSignal.timeout(this.#timeoutMs);
      let problem: Error;
      try {
        const response = await fetch(this.#endpoint + path, { method, headers, body, signal });
        const answer = Buffer.from(await response.arrayBuffer());
        if (response.ok) return answer;
        if (response.status === 404 && mayBeMissing) return null;
        const text = answer.toString("utf8").slice(0, 1000);
        problem = new Error(`Cloud Storage answered ${response.status}: ${text}`);
        if (!TRY_AGAIN.has(response.status)) tries = MOST_TRIES;
      } catch (error) {
        problem = new Error("Cloud Storage did not answer", { cause: error });
      }
      if (tries >= MOST_TRIES) throw problem;
      await wait(FIRST_WAIT_MS * 2 ** (tries - 1) * (0.5 + Math.random()));
    }
  }
}

function googleSignIn(): () => Promise<string> {
  const auth = new GoogleAuth({
    scopes: "https://www.googleapis.com/auth/devstorage.read_write",
  });
  // It keeps the token and renews it before it ends.
  return async () => {
    const token = await auth.getAccessToken();
    if (!token) throw new Error("no Google Cloud credentials");
    return token;
  };
}
