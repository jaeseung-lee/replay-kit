import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

export interface StoredObject {
  key: string;
  size: number;
  updatedAt: number;
}

/** All a storage has to do, so a folder can give way to a cloud bucket. */
export interface ReplayStore {
  put(key: string, body: Buffer): Promise<void>;
  /** `null` when there is no such object. */
  get(key: string): Promise<Buffer | null>;
  /** Every object below the folder `prefix`, which ends with `/`. */
  list(prefix: string): Promise<StoredObject[]>;
  delete(key: string): Promise<void>;
}

const SAFE_KEY = /^(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*$/;

export function checkKey(key: string): void {
  if (!SAFE_KEY.test(key)) throw new Error("unsafe storage key");
}

/** Keeps every object as a file that only this user can read. */
export class FileStore implements ReplayStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  async put(key: string, body: Buffer): Promise<void> {
    const path = this.#path(key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // A crash leaves the old file or the new one, never half of one. The dot
    // keeps a leftover out of `list`.
    const temporary = join(dirname(path), `.${randomUUID()}`);
    await writeFile(temporary, body, { mode: 0o600 });
    await rename(temporary, path);
  }

  async get(key: string): Promise<Buffer | null> {
    return orNull(readFile(this.#path(key)));
  }

  async list(prefix: string): Promise<StoredObject[]> {
    const folder = prefix.replace(/\/$/, "");
    const entries = await orNull(
      readdir(this.#path(folder), { recursive: true, withFileTypes: true }),
    );
    const objects: StoredObject[] = [];
    for (const entry of entries ?? []) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      const path = join(entry.parentPath, entry.name);
      const info = await orNull(stat(path));
      if (info)
        objects.push({
          key: path.slice(this.#root.length + 1),
          size: info.size,
          updatedAt: info.mtimeMs,
        });
    }
    return objects;
  }

  async delete(key: string): Promise<void> {
    await rm(this.#path(key), { force: true });
  }

  #path(key: string): string {
    checkKey(key);
    return join(this.#root, key);
  }
}

async function orNull<T>(result: Promise<T>): Promise<T | null> {
  try {
    return await result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
