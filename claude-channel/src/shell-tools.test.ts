import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { SHELL_TOOL_DATA, SHELL_TOOLS } from "./shell-tools";

const pkgDir = path.resolve(import.meta.dir, "..");
const scriptsDir = path.resolve(pkgDir, "..", "scripts");
const pkg = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
  bin: Record<string, string>;
};

describe("shell tools packaging", () => {
  test("every shell tool has a source script in scripts/ and is executable", () => {
    for (const source of Object.values(SHELL_TOOLS)) {
      const p = path.join(scriptsDir, source);
      expect(existsSync(p)).toBe(true);
      expect(statSync(p).mode & 0o111).not.toBe(0);
    }
  });

  test("every shell tool is declared as bin/<name> in package.json", () => {
    for (const name of Object.keys(SHELL_TOOLS)) expect(pkg.bin[name]).toBe(`bin/${name}`);
  });

  test("every bin/ entry in package.json is staged by build.ts", () => {
    const staged = new Set([...Object.keys(SHELL_TOOLS), "termux-tools"]);
    for (const [name, target] of Object.entries(pkg.bin)) {
      if (target.startsWith("bin/")) expect(staged.has(name)).toBe(true);
    }
  });

  test("data directories exist and hold what install-glibc-node-termux checks for", () => {
    for (const dir of SHELL_TOOL_DATA) expect(existsSync(path.join(scriptsDir, dir))).toBe(true);
    // The installer refuses to run unless these sit in glibc-node/ beside it.
    for (const f of ["glibc-node-wrapper.c", "fix-execpath.cjs", "android-ancestors.cjs", "openclaw"]) {
      expect(existsSync(path.join(scriptsDir, "glibc-node", f))).toBe(true);
    }
  });

  test("every shell tool has a shebang (npm runs bin/ files directly)", () => {
    for (const source of Object.values(SHELL_TOOLS)) {
      expect(readFileSync(path.join(scriptsDir, source), "utf8").startsWith("#!")).toBe(true);
    }
  });
});
