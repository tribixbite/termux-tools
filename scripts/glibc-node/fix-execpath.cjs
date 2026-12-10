// When glibc Node is started as `ld.so node ...`, /proc/self/exe (and so
// process.execPath) is the glibc loader. child_process.fork() would then run
// `ld.so worker.js` and fail with "invalid ELF header". Point execPath at the
// sibling userland-exec wrapper so forked children re-enter glibc Node.
"use strict";
const { join } = require("node:path");

const wrapperPath = join(__dirname, "glibc-node");
Object.defineProperty(process, "execPath", {
  value: wrapperPath,
  writable: false,
  configurable: true,
});

// The launcher must drop LD_PRELOAD (bionic libtermux-exec.so) before glibc's
// ld.so starts, and passes the original in TERMUX_EXEC_PRELOAD. glibc reads
// LD_PRELOAD only at startup, so restoring it here affects only children: bionic
// programs (shells, git, …) get termux-exec's /usr/bin/env and /bin/sh shebang
// rewriting back, and glibc-node strips it again for forked glibc workers.
if (process.env.TERMUX_EXEC_PRELOAD && !process.env.LD_PRELOAD) {
  process.env.LD_PRELOAD = process.env.TERMUX_EXEC_PRELOAD;
}
