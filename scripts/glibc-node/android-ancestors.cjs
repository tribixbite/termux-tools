// OpenClaw skips its "group/other-writable ancestor without sticky bit" check when
// process.platform === "android", but glibc Node reports "linux", so the check
// rejects Android's app-sandbox dirs (/data, /data/data, /data/data/com.termux/files
// are 0771 by design and not owned by this uid). Symptom: "[openclaw] log directory
// unavailable; records dropped" and failing temp-dir resolution. This preload masks
// the group-write bit on exactly those dirs, reproducing upstream's Android
// exemption without touching any other path.
"use strict";
const fs = require("node:fs");
const workerThreads = require("node:worker_threads");

const SANDBOX_ANCESTORS = new Set(["/data", "/data/data", "/data/data/com.termux/files"]);
const GROUP_OTHER_WRITE = 0o022;

/** @param {unknown} p */
const isSandboxAncestor = (p) => typeof p === "string" && SANDBOX_ANCESTORS.has(p);

/** @template {{ mode: number | bigint }} T @param {T} st @returns {T} */
function maskMode(st) {
  if (typeof st.mode === "number") st.mode &= ~GROUP_OTHER_WRITE;
  else if (typeof st.mode === "bigint") st.mode &= ~BigInt(GROUP_OTHER_WRITE);
  return st;
}

const { lstatSync } = fs;
fs.lstatSync = function patchedLstatSync(p, opts) {
  const st = lstatSync.call(this, p, opts);
  return st && isSandboxAncestor(p) ? maskMode(st) : st;
};

const { lstat } = fs.promises;
fs.promises.lstat = async function patchedLstat(p, opts) {
  const st = await lstat.call(this, p, opts);
  return isSandboxAncestor(p) ? maskMode(st) : st;
};

// Worker threads inherit --require preloads only when they inherit execArgv.
// OpenClaw's logger worker passes its own execArgv, so re-add this preload there.
const BaseWorker = workerThreads.Worker;
workerThreads.Worker = class Worker extends BaseWorker {
  constructor(filename, options) {
    const execArgv = options?.execArgv;
    if (Array.isArray(execArgv) && !execArgv.includes(__filename)) {
      options = { ...options, execArgv: ["--require", __filename, ...execArgv] };
    }
    super(filename, options);
  }
};

// ESM `import { lstatSync } from "node:fs"` style bindings only see the patches after this.
require("node:module").syncBuiltinESMExports();
