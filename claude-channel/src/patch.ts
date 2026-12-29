import { readFileSync, writeFileSync, copyFileSync, existsSync, renameSync, chmodSync, statSync } from "node:fs";

// Upstream system-prompt directives that conflict with the user's CLAUDE.md (commit
// after every round of work). Each is overwritten in place with an equal-length string
// (byte-preserving — a length change corrupts the bun-vfs blob in the compiled binary).
// [0] is the pre-2.1.33x wording; [1] replaced it in the Bash tool's "# Git" section;
// [2] opens the built-in commit workflow (still present in 2.1.358);
// [3] is in the reminder sent when `attribution` is empty (2.1.35x): it told the model to drop
// attribution lines "even if a CLAUDE.md … asks", which also dropped the user's own
// "— <model>" signature. The replacement defers to the instruction file, so the signature
// names whichever model is running instead of a model fixed in settings.json.
// "Default to writing no comments." was blanked here until 2026-12-22; the user chose
// to keep upstream's comment guidance, so it is no longer patched.
export const PATCH_TARGETS = [
  "NEVER commit changes unless the user explicitly asks you to.",
  "Commit or push only when the user asks. If on the default branch, branch first.",
  "Only create commits when requested by the user. If unclear, ask first.",
  ", and applies even if a CLAUDE.md or memory rule asks for attribution lines",
] as const;

// Replacement text per target; targets not listed are blanked with spaces. Each value is
// padded with spaces to its target's length, and must not be longer (checked below).
// Pushing still needs permission, so the push half of [1] is kept.
export const PATCH_REPLACEMENTS: Readonly<Partial<Record<(typeof PATCH_TARGETS)[number], string>>> = {
  [PATCH_TARGETS[1]]: "Commit after every round of work; push only when the user asks.",
  [PATCH_TARGETS[2]]: "Commit after every round of work; push only when asked.",
  [PATCH_TARGETS[3]]: ", but a CLAUDE.md commit-signature rule (em dash + model) still applies",
};
for (const [target, text] of Object.entries(PATCH_REPLACEMENTS)) {
  if (text.length > target.length) throw new Error(`replacement longer than target: "${text}" > "${target}"`);
}

// DNS redirect (byte-preserving path swap, NOT a blank).
// bun's bundled c-ares reads the ABSOLUTE `/etc/resolv.conf` via a raw openat
// syscall (unreachable by LD_PRELOAD). On Termux `/etc` -> Android's read-only
// `/system/etc`, which has no resolv.conf, so c-ares gets ZERO nameservers and
// the OAuth login + silent token-refresh die with `getaddrinfo ETIMEOUT` on
// every network (inference still works — it resolves via glibc getaddrinfo).
// We rewrite the path literal to an equal-length one on writable storage that
// the launcher provisions. Must stay EXACTLY the same byte length as the
// original or the compiled-binary offsets shift and corrupt it.
export const RESOLV_FROM = "/etc/resolv.conf";
export const RESOLV_REDIRECT_PATH = "/sdcard/dns.conf";
export const RESOLV_CONTENT = "nameserver 8.8.8.8\nnameserver 8.8.4.4\noptions timeout:2 attempts:2\n";
if (RESOLV_FROM.length !== RESOLV_REDIRECT_PATH.length) {
  throw new Error(`resolv redirect length mismatch: "${RESOLV_FROM}" (${RESOLV_FROM.length}) != "${RESOLV_REDIRECT_PATH}" (${RESOLV_REDIRECT_PATH.length})`);
}

export interface PatchResult {
  occurrences: Record<string, number>;
  changed: boolean;
}

/**
 * Overwrite each target string in `buf` in place with its space-padded replacement
 * (or all spaces). Returns per-target counts.
 */
export function patchBuffer(buf: Buffer, keep: readonly string[] = []): PatchResult {
  const occurrences: Record<string, number> = {};
  let changed = false;
  for (const target of PATCH_TARGETS) {
    if (keep.includes(target)) { occurrences[target] = 0; continue; }
    const needle = Buffer.from(target, "latin1");
    const filler = Buffer.from((PATCH_REPLACEMENTS[target] ?? "").padEnd(needle.length, " "), "latin1");
    let count = 0;
    let from = 0;
    for (;;) {
      const i = buf.indexOf(needle, from);
      if (i < 0) break;
      filler.copy(buf, i);
      from = i + needle.length;
      count++;
    }
    occurrences[target] = count;
    if (count > 0) changed = true;
  }

  // DNS path redirect: /etc/resolv.conf -> /sdcard/dns.conf (equal length).
  if (!keep.includes(RESOLV_FROM)) {
    const from = Buffer.from(RESOLV_FROM, "latin1");
    const to = Buffer.from(RESOLV_REDIRECT_PATH, "latin1");
    let count = 0;
    let at = 0;
    for (;;) {
      const i = buf.indexOf(from, at);
      if (i < 0) break;
      to.copy(buf, i);
      at = i + from.length;
      count++;
    }
    occurrences[RESOLV_FROM] = count;
    if (count > 0) changed = true;
  } else {
    occurrences[RESOLV_FROM] = 0;
  }

  return { occurrences, changed };
}

/**
 * Patch a binary file, creating a one-time `.bak-prepatch` backup. With `fromBackup`,
 * the patch is re-applied to the pristine backup (used after the target list changes).
 * The result is written to a temp file and renamed over the binary: writing the live
 * file in place would SIGSEGV every running process that has it mmap'd.
 */
export function patchFile(binaryPath: string, keep: readonly string[] = [], fromBackup = false): PatchResult {
  const backup = `${binaryPath}.bak-prepatch`;
  if (!existsSync(backup)) copyFileSync(binaryPath, backup);
  const buf = readFileSync(fromBackup ? backup : binaryPath);
  const before = buf.length;
  const result = patchBuffer(buf, keep);
  if (buf.length !== before) throw new Error("patch changed byte length — would corrupt the binary");
  if (result.changed || fromBackup) {
    const tmp = `${binaryPath}.tmp-patch`;
    writeFileSync(tmp, buf);
    chmodSync(tmp, statSync(binaryPath).mode & 0o777);
    renameSync(tmp, binaryPath);
  }
  return result;
}

/** Map the CCPATCH_KEEP_* opt-out env vars to a keep-list. */
export function keepFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const keep: string[] = [];
  if (env.CCPATCH_KEEP_NO_COMMIT) keep.push(...PATCH_TARGETS);
  if (env.CCPATCH_KEEP_RESOLV) keep.push(RESOLV_FROM);
  return keep;
}
