// A small web app that records itself, and the server it records to.
import { build } from "esbuild";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReplayServer, FileStore } from "../../packages/server/src/index.ts";

const here = import.meta.dirname;

export async function startExample({ appPort = 0, replayPort = 0 } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "replay-kit-example-"));
  const adminToken = randomBytes(24).toString("base64url");
  const page = await readFile(join(here, "index.html"));
  let script: Uint8Array = new Uint8Array();

  const app = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://app.invalid").pathname;
    if (path === "/app.js")
      response.writeHead(200, { "content-type": "text/javascript" }).end(script);
    // Saving always fails: the example is here to show a problem.
    else if (path.startsWith("/api/")) response.writeHead(500).end("SECRET-response");
    else if (path === "/photo.svg")
      response
        .writeHead(200, { "content-type": "image/svg+xml" })
        .end('<svg xmlns="http://www.w3.org/2000/svg"><rect width="120" height="80"/></svg>');
    else response.writeHead(200, { "content-type": "text/html" }).end(page);
  });
  const appUrl = await listen(app, appPort);

  const replay = createReplayServer({
    config: {
      projects: [
        { id: "demo", key: "demo-public-key-0001", origins: [appUrl], retentionDays: 7 },
      ],
      completeAfterMinutes: 0.25,
    },
    store: new FileStore(dataDir),
    adminToken,
  });
  const replayUrl = await listen(replay.http, replayPort);

  const bundle = await build({
    entryPoints: [join(here, "app.js")],
    alias: { "@jaeseung-lee/replay-recorder": join(here, "../../packages/recorder/src/index.ts") },
    define: { REPLAY_ENDPOINT: JSON.stringify(replayUrl) },
    bundle: true,
    format: "esm",
    write: false,
  });
  script = bundle.outputFiles[0]!.contents;

  return {
    appUrl,
    replayUrl,
    replay,
    dataDir,
    adminToken,
    async close() {
      for (const server of [app, replay.http]) {
        server.close();
        server.closeAllConnections();
      }
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

async function listen(server: Server, port: number): Promise<string> {
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", done);
  });
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}

if (process.argv[1] === import.meta.filename) {
  const example = await startExample({ appPort: 4190, replayPort: 4180 });
  setInterval(() => void example.replay.maintain(), 5_000);
  console.log(`example app:  ${example.appUrl}`);
  console.log(`replays:      ${example.replayUrl}`);
  console.log(`admin token:  ${example.adminToken}`);
  console.log("A session appears about 15 seconds after its last activity.");
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => void example.close().then(() => process.exit()));
}
