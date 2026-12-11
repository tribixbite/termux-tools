// Bundle each manager CLI to a single node-targeted dist/*.js with an executable
// shebang, and stage the self-contained Termux shell tools from ../scripts into
// bin/ so one npm package ("termux-tools") carries all of them.
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SHELL_TOOL_DATA, SHELL_TOOLS } from "./src/shell-tools";

const CLIS = ["dist/cli.js", "dist/codex-cli.js", "dist/antigravity-cli.js"] as const;

const out = await Bun.build({
  entrypoints: ["src/cli.ts", "src/codex-cli.ts", "src/antigravity-cli.ts"],
  outdir: "dist",
  target: "node",
  format: "cjs",
  minify: false,
});
if (!out.success) {
  for (const log of out.logs) console.error(log);
  process.exit(1);
}
for (const cliPath of CLIS) {
  const body = readFileSync(cliPath, "utf8");
  if (!body.startsWith("#!")) writeFileSync(cliPath, `#!/usr/bin/env node\n${body}`);
  chmodSync(cliPath, 0o755);
  console.log(`built ${cliPath}`);
}

copyFileSync(path.join("..", "LICENSE"), "LICENSE");
mkdirSync("bin", { recursive: true });
for (const [name, source] of Object.entries(SHELL_TOOLS)) {
  const dest = path.join("bin", name);
  copyFileSync(path.join("..", "scripts", source), dest);
  chmodSync(dest, 0o755);
  console.log(`staged bin/${name} <- scripts/${source}`);
}
for (const dir of SHELL_TOOL_DATA) {
  const dest = path.join("bin", dir);
  rmSync(dest, { recursive: true, force: true });
  cpSync(path.join("..", "scripts", dir), dest, { recursive: true });
  console.log(`staged bin/${dir}/ <- scripts/${dir}/`);
}
// `npx termux-tools <command>` dispatcher (.mjs: the package is not type=module).
copyFileSync(path.join("src", "termux-tools-dispatch.mjs"), path.join("bin", "termux-tools.mjs"));
chmodSync(path.join("bin", "termux-tools.mjs"), 0o755);
console.log("staged bin/termux-tools.mjs <- src/termux-tools-dispatch.mjs");
