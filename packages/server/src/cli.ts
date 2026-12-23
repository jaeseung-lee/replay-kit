#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BucketStore, createReplayServer, FileStore, type ReplayConfig } from "./index.ts";

const MAINTAIN_EVERY_MS = 5 * 60_000;

interface CliConfig extends ReplayConfig {
  /** Default 127.0.0.1: only this computer, or a proxy on it. */
  host?: string;
  port?: number;
  /** Where sessions are kept: a folder, or a Google Cloud Storage bucket. */
  dataDir?: string;
  bucket?: string;
}

const path = resolve(process.argv[2] ?? "replay.config.json");
try {
  const config: CliConfig = JSON.parse(readFileSync(path, "utf8"));
  const { host = "127.0.0.1", port = 4180, dataDir, bucket } = config;
  if (dataDir !== undefined && bucket !== undefined)
    throw new Error("config: set dataDir or bucket, not both");
  const server = createReplayServer({
    config,
    store:
      bucket === undefined
        ? new FileStore(resolve(path, "..", dataDir ?? "data"))
        : new BucketStore(bucket),
    adminToken: process.env.REPLAY_ADMIN_TOKEN ?? "",
  });
  const maintain = () =>
    server.maintain().catch((error) => console.error("replay-kit: upkeep failed", error));
  void maintain();
  const timer = setInterval(maintain, MAINTAIN_EVERY_MS);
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
