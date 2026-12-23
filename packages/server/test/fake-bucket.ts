import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

interface FakeObject {
  body: Buffer;
  type: string;
  timeCreated: string;
}

const BUCKET = "test-bucket";
const TOKEN = "test-token";
const PAGE_SIZE = 2;

/** The four Cloud Storage requests that `BucketStore` makes, answered from memory. */
export async function startFakeBucket() {
  const objects = new Map<string, FakeObject>();
  const requests: string[] = [];
  /** Statuses to answer with before anything works again. 0 never answers. */
  const failures: number[] = [];

  const http = createServer(async (request, response) => {
    const { pathname, searchParams: query } = new URL(request.url!, "http://fake.invalid");
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part);
    const json = (status: number, value: object) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(value));
    const fail = (code: number) => json(code, { error: { code, message: `fake ${code}` } });

    requests.push(`${request.method} ${pathname}`);
    const failure = failures.shift();
    if (failure === 0) return;
    if (failure) return fail(failure);
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return fail(401);

    const path = `/storage/v1/b/${BUCKET}/o`;
    if (request.method === "POST" && pathname === `/upload${path}`) {
      if (query.get("uploadType") !== "media") return fail(400);
      objects.set(query.get("name")!, {
        body: Buffer.concat(parts),
        type: request.headers["content-type"]!,
        timeCreated: new Date().toISOString(),
      });
      return json(200, { name: query.get("name") });
    }
    if (request.method === "GET" && pathname === path) {
      const names = [...objects.keys()]
        .filter((name) => name.startsWith(query.get("prefix")!))
        .sort();
      const from = Number(query.get("pageToken") ?? 0);
      const next = from + PAGE_SIZE;
      return json(200, {
        // Cloud Storage leaves `items` out when there are none, and writes
        // sizes as text.
        ...(names.length && {
          items: names.slice(from, next).map((name) => {
            const { body, timeCreated } = objects.get(name)!;
            return { name, size: String(body.length), timeCreated };
          }),
        }),
        ...(next < names.length && { nextPageToken: String(next) }),
      });
    }
    if (!pathname.startsWith(`${path}/`)) return fail(404);
    const name = decodeURIComponent(pathname.slice(path.length + 1));
    const object = objects.get(name);
    if (!object) return fail(404);
    if (request.method === "DELETE") {
      objects.delete(name);
      return response.writeHead(204).end();
    }
    if (query.get("alt") !== "media") return fail(400);
    response.writeHead(200, { "content-type": object.type }).end(object.body);
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));

  return {
    name: BUCKET,
    objects,
    requests,
    failures,
    options: {
      endpoint: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      getToken: async () => TOKEN,
    },
    close() {
      http.close();
      http.closeAllConnections();
    },
  };
}
