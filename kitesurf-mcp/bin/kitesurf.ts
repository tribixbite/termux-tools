#!/usr/bin/env -S env -u BUN_BINARY_PATH bun
/**
 * Command-line front end for the local Kitesurf runtime.
 *
 *   kitesurf install [tag]      fetch the engine bundle (image tag, default latest) and workerd
 *   kitesurf start [--port N] [--boa] [--allow-private-network]
 *   kitesurf stop [--port N]
 *   kitesurf status [--port N]  JSON status (exit 1 when not healthy)
 *   kitesurf logs [N] [--port N] last N log lines (default 40)
 *
 * The port defaults to KITESURF_PORT or 8787; each port has its own pid and log file.
 */

import { existsSync, readFileSync } from "node:fs";
import { install, listInstalled, logPath, start, status, stop } from "../src/runtime.ts";

const log = (line: string): void => console.error(`[kitesurf] ${line}`);

/** Reads `--name value` from argv. */
const flagValue = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const main = async (): Promise<number> => {
  const [command = "status", ...args] = process.argv.slice(2);
  switch (command) {
    case "install": {
      const manifest = await install(args[0] ?? "latest", log);
      console.log(JSON.stringify(manifest, null, 2));
      return 0;
    }
    case "start": {
      const port = flagValue(args, "--port");
      const result = await start(
        {
          port: port === undefined ? undefined : Number(port),
          nativeEval: !args.includes("--boa"),
          allowPrivateNetwork: args.includes("--allow-private-network"),
        },
        log,
      );
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    case "stop": {
      const port = flagValue(args, "--port");
      const result = await stop(port === undefined ? undefined : Number(port));
      console.log(JSON.stringify(result));
      return 0;
    }
    case "status": {
      const port = flagValue(args, "--port");
      const result = await status(port === undefined ? undefined : Number(port));
      console.log(JSON.stringify({ ...result, installed: listInstalled() }, null, 2));
      return result.healthy ? 0 : 1;
    }
    case "logs": {
      const port = flagValue(args, "--port");
      const path = logPath(port === undefined ? undefined : Number(port));
      const count = args[0] !== undefined && !args[0].startsWith("--") ? Number(args[0]) : 40;
      if (existsSync(path)) {
        console.log(readFileSync(path, "utf8").split("\n").slice(-count).join("\n"));
      }
      return 0;
    }
    default:
      console.error("usage: kitesurf install [tag] | start [--port N] [--boa] [--allow-private-network] | stop [--port N] | status [--port N] | logs [N] [--port N]");
      return 2;
  }
};

process.exit(await main());
