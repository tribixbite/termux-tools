/**
 * Termux shell tools the `termux-tools` package ships as commands. build.ts copies
 * each source from the repo's scripts/ directory into bin/; the test in
 * shell-tools.test.ts keeps this table, package.json's "bin" and scripts/ in step.
 */

/** Published bin name -> source script in the repo's scripts/ directory. */
export const SHELL_TOOLS: Readonly<Record<string, string>> = {
  "pip-tool-install": "pip-tool-install.sh",
  "install-ghostty-termux": "install-ghostty-termux.sh",
  "install-antigravity-termux": "install-antigravity-termux.sh",
  "install-glibc-node-termux": "install-glibc-node-termux.sh",
  "install-bun-termux": "install-bun-termux.sh",
  "migrate-termux": "migrate-termux.sh",
  "threads-dl": "threads-dl.mjs",
  "phone-share": "phone-share.sh",
};

/**
 * Data directories under scripts/ that a shell tool reads from beside its own
 * resolved path (install-glibc-node-termux needs glibc-node/). Staged as bin/<dir>/.
 */
export const SHELL_TOOL_DATA: readonly string[] = ["glibc-node"];
