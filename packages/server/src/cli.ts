#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BucketStore, createReplayServer, FileStore, type ReplayConfig } from "./index.ts";

interface CliConfig extends ReplayConfig {
  /** Default 127.0.0.1: only this computer, or a proxy on it. */
  host?: string;
  port?: number;
  /** Where sessions are kept: a folder, or a Google Cloud Storage bucket. */
  dataDir?: string;
  bucket?: string;
  /**
   * How often to file and expire sessions. Default 5. With 0 only when something
   * sends `POST /v1/upkeep`, for a host that stops the process between requests.
   */
  upkeepEveryMinutes?: number;
}

const path = resolve(process.argv[2] ?? "replay.config.json");
try {
  const config: CliConfig = JSON.parse(readFileSync(path, "utf8"));
  const { host = "127.0.0.1", port = 4180, dataDir, bucket } = config;
  const { upkeepEveryMinutes = 5 } = config;
  if (dataDir !== undefined && bucket !== undefined)
    throw new Error("config: set dataDir or bucket, not both");
  if (typeof upkeepEveryMinutes !== "number" || !(upkeepEveryMinutes >= 0))
    throw new Error("config: upkeepEveryMinutes must be 0 or more");
  const server = createReplayServer({
    config,
    store:
      bucket === undefined
        ? new FileStore(resolve(path, "..", dataDir ?? "data"))
        : new BucketStore(bucket),
    adminToken: process.env.REPLAY_ADMIN_TOKEN ?? "",
    reportToken: process.env.REPLAY_REPORT_TOKEN,
  });
  const maintain = () =>
    server.maintain().catch((error) => console.error("replay-kit: upkeep failed", error));
  let timer: NodeJS.Timeout | undefined;
  if (upkeepEveryMinutes) {
    void maintain();
    timer = setInterval(maintain, upkeepEveryMinutes * 60_000);
  }
  server.http.listen(port, host, () => console.log(`replay-kit: http://${host}:${port}`));
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      clearInterval(timer);
      server.http.close();
      server.http.closeIdleConnections();
    });
} catch (error) {
  console.error(`replay-kit: ${(error as Error).message}`);
  console.error("usage: REPLAY_ADMIN_TOKEN=… replay-server [replay.config.json]");
  process.exitCode = 1;
}
