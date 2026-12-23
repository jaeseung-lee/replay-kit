import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, suite, test } from "node:test";
import { gzipSync } from "node:zlib";
import { BucketStore, FileStore, type ReplayStore, Sessions } from "../src/index.ts";
import { startFakeBucket } from "./fake-bucket.ts";

const dir = await mkdtemp(join(tmpdir(), "replay-kit-test-"));
const fake = await startFakeBucket();
after(async () => {
  fake.close();
  await rm(dir, { recursive: true, force: true });
});

const stores: Record<string, ReplayStore> = {
  "a folder": new FileStore(dir),
  "a bucket": new BucketStore(fake.name, fake.options),
};
// Signs in with Application Default Credentials. See README.
const real = process.env.REPLAY_TEST_BUCKET;
if (real) stores["a real bucket"] = new BucketStore(real);

for (const [name, store] of Object.entries(stores))
  suite(name, () => {
    const root = `test-${randomUUID()}`;
    after(async () => {
      for (const folder of [root, `inbox/${root}`, `sessions/${root}`])
        for (const { key } of await store.list(`${folder}/`)) await store.delete(key);
    });

    test("gives back what was put, byte for byte", async () => {
      const key = `${root}/bytes/a.json.gz`;
      // Bytes that are not text, and a gzip file that must stay packed.
      for (const body of [Buffer.from([0, 13, 10, 45, 45, 255]), gzipSync("花子")]) {
        await store.put(key, body);
        assert.deepEqual(await store.get(key), body);
      }
    });

    test("lists one folder, whatever its depth and size", async () => {
      const before = Date.now() - 60_000;
      const keys = ["1", "2", "3", "4", "deep/er/5"].map((end) => `${root}/list/${end}`);
      for (const key of [...keys, `${root}/list-2/1`]) await store.put(key, Buffer.from("abc"));
      const listed = await store.list(`${root}/list/`);
      assert.deepEqual(listed.map(({ key }) => key).sort(), keys);
      for (const { size, updatedAt } of listed) {
        assert.equal(size, 3);
        assert.ok(updatedAt > before && updatedAt < Date.now() + 60_000);
      }
      assert.deepEqual(await store.list(`${root}/none/`), []);
    });

    test("forgets what was deleted, and does not mind when nothing is there", async () => {
      const key = `${root}/gone/a`;
      await store.put(key, Buffer.from("x"));
      await store.delete(key);
      await store.delete(key);
      assert.equal(await store.get(key), null);
      assert.deepEqual(await store.list(`${root}/gone/`), []);
    });

    test("refuses a key that could lead outside", async () => {
      for (const key of ["../x", "a/../../x", "/etc/x", "a//b", ".hidden", "a/.b", ""])
        for (const use of [
          () => store.put(key, Buffer.from("x")),
          () => store.get(key),
          () => store.list(key),
          () => store.delete(key),
        ])
          await assert.rejects(use, /unsafe/, key);
    });

    test("files a long session in order and leaves nothing waiting", async () => {
      const sessions = new Sessions(store);
      const page = "a".repeat(24);
      const session = `20261223-${"b".repeat(24)}`;
      const numbers = Array.from({ length: 70 }, (_, seq) => seq);
      const chunk = { release: "", tags: {}, page, userAgent: "" };
      await Promise.all(
        numbers.map((seq) =>
          sessions.addChunk(root, session, {
            ...chunk,
            seq,
            events: [{ type: 4, timestamp: 1000 + seq, data: {} }],
          }),
        ),
      );
      await sessions.complete(root, Date.now() + 60_000);
      const events = await sessions.events(root, session);
      assert.deepEqual(events?.map(({ timestamp }) => timestamp - 1000), numbers);
      assert.deepEqual(await store.list(`inbox/${root}/`), []);
      const [summary, ...others] = await sessions.list(root);
      assert.equal(others.length, 0);
      assert.equal(summary?.missingChunks, 0);
      await sessions.delete(root, session);
      assert.deepEqual(await store.list(`sessions/${root}/`), []);
    });
  });

suite("a bucket that has trouble", { concurrency: true }, () => {
  const uses: Record<string, (store: ReplayStore) => Promise<unknown>> = {
    put: (store) => store.put("trouble/a", Buffer.from("x")),
    get: (store) => store.get("trouble/a"),
    list: (store) => store.list("trouble/"),
    delete: (store) => store.delete("trouble/a"),
  };
  for (const [name, use] of Object.entries(uses))
    suite(name, { concurrency: true }, () => {
      const inTrouble = (title: string, failures: number[], check: Check) =>
        test(title, async () => {
          const bucket = await startFakeBucket();
          try {
            bucket.failures.push(...failures);
            await check(
              () => use(new BucketStore(bucket.name, { ...bucket.options, timeoutMs: 100 })),
              bucket.requests,
            );
          } finally {
            bucket.close();
          }
        });

      inTrouble("is tried again after a failure or a silence", [503, 0], async (run, requests) => {
        await run();
        assert.equal(requests.length, 3);
      });
      inTrouble("ends when the bucket stays silent", Array(9).fill(0), async (run, requests) => {
        await assert.rejects(run, /did not answer/);
        assert.equal(requests.length, 4);
      });
      inTrouble("says why the bucket refuses, at once", [403], async (run, requests) => {
        await assert.rejects(run, /403.*fake 403/);
        assert.equal(requests.length, 1);
      });
    });

  test("a bucket that does not exist is not an empty one", async () => {
    const store = new BucketStore("no-such-bucket", fake.options);
    await assert.rejects(store.put("a/b", Buffer.from("x")), /404/);
    await assert.rejects(store.list("a/"), /404/);
  });
});

type Check = (run: () => Promise<unknown>, requests: string[]) => Promise<void>;
