#!/usr/bin/env node
/**
 * bench-js-runtimes.mts — compare the JS runtimes available on Termux on the same
 * workloads:
 *
 *   node-bionic   Termux's Node (`node` on PATH)
 *   node-glibc    official glibc Node via `ld.so` (as ~/.local/bin/openclaw runs it;
 *                 see scripts/install-glibc-node-termux.sh)
 *   bun-termux    Bun via bun-termux userland exec + bun-shim.so
 *                 (see scripts/install-bun-termux.sh)
 *
 * Usage:  node scripts/bench-js-runtimes.mts [--rounds N]
 *
 * The driver runs this same file under each runtime with `--worker <test>`; each
 * worker prints one JSON line of timings. Rounds are interleaved across runtimes
 * so background load drifts hit every runtime alike; the table reports medians.
 * Startup is measured from the driver (spawn to exit), everything else inside
 * the worker with performance.now().
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PREFIX = process.env.PREFIX ?? "/data/data/com.termux/files/usr";
const HOME = homedir();
const SELF = fileURLToPath(import.meta.url);

type Timings = Record<string, number>;

/** Run fn `reps` times and return total milliseconds. */
function time(reps: number, fn: () => void): number {
  const t0 = performance.now();
  for (let i = 0; i < reps; i++) fn();
  return performance.now() - t0;
}

// --- worker workloads -----------------------------------------------------------

function cpuTests(): Timings {
  const objs = Array.from({ length: 100_000 }, (_, i) => ({ id: i, name: `item-${i}`, tags: ["a", "b", i % 7], v: i * 1.5 }));
  const lines = objs.map((o) => `${o.name} id=${o.id} v=${o.v}`);
  const buf = Buffer.alloc(1024, 7);
  const fib = (n: number): number => (n < 2 ? n : fib(n - 1) + fib(n - 2));
  return {
    "json (100k objs x3)": time(3, () => JSON.parse(JSON.stringify(objs))),
    "regex (100k lines x5)": time(5, () => lines.filter((l) => /id=\d*7 v=\d+\.5$/.test(l))),
    "sort (1M floats)": time(1, () => Array.from({ length: 1_000_000 }, Math.random).sort((a, b) => a - b)),
    "sha256 (50k x 1 KB)": time(50_000, () => createHash("sha256").update(buf).digest()),
    "fib(32)": time(1, () => fib(32)),
  };
}

function fsTests(): Timings {
  const dir = join(PREFIX, "bin");
  const names = readdirSync(dir).slice(0, 500).map((n) => join(dir, n));
  const small = join(PREFIX, "etc", "bash.bashrc");
  return {
    "statSync (20k)": time(40, () => { for (const p of names) statSync(p, { throwIfNoEntry: false }); }),
    "readFileSync 1 file (10k)": time(10_000, () => readFileSync(small)),
    "readdirSync $PREFIX/bin (200)": time(200, () => readdirSync(dir)),
  };
}

function spawnTests(): Timings {
  const t = time(30, () => spawnSync(join(PREFIX, "bin", "true")));
  return { "spawnSync true (per call)": t / 30 };
}

function memTests(): Timings {
  return { "RSS idle (MB)": process.memoryUsage().rss / 2 ** 20 };
}

const TESTS: Record<string, () => Timings> = { cpu: cpuTests, fs: fsTests, spawn: spawnTests, mem: memTests };

// --- driver ---------------------------------------------------------------------

interface Runtime { name: string; argv: string[]; env: NodeJS.ProcessEnv; version: string }

function runtimes(): Runtime[] {
  const base = { ...process.env };
  delete base.BUN_BINARY_PATH; // a parent Bun process (Claude Code) exports its own binary
  const noPreload = { ...base };
  delete noPreload.LD_PRELOAD; // bionic libtermux-exec.so must not reach glibc ld.so
  const out: Runtime[] = [];
  const add = (name: string, argv: string[], env: NodeJS.ProcessEnv) => {
    const r = spawnSync(argv[0], [...argv.slice(1), "--version"], { env, encoding: "utf8" });
    if (r.status === 0) out.push({ name, argv, env, version: r.stdout.trim() });
    else console.error(`skipping ${name}: ${(r.stderr || String(r.error)).trim().split("\n")[0]}`);
  };
  add("node-bionic", [join(PREFIX, "bin", "node")], base);
  const gnDir = join(HOME, ".local", "lib", "glibc-node");
  if (existsSync(join(gnDir, "node-current"))) {
    add("node-glibc", [join(PREFIX, "glibc", "lib", "ld-linux-aarch64.so.1"), join(gnDir, "node-current"),
      "--require", join(gnDir, "fix-execpath.cjs")], noPreload);
  }
  const buno = join(HOME, ".bun", "bin", "buno");
  if (existsSync(buno)) add("bun-termux", [join(HOME, ".bun", "bin", "bun-termux")], { ...base, BUN_BINARY_PATH: buno });
  return out;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function loadAvg(): string {
  // /proc/loadavg is SELinux-denied to apps; toybox uptime reads sysinfo().
  return spawnSync("uptime", { encoding: "utf8" }).stdout.replace(/.*load average:\s*/s, "").trim();
}

function drive(rounds: number): void {
  const rts = runtimes();
  const results = new Map<string, Map<string, number[]>>(); // test -> runtime -> samples
  const push = (test: string, rt: string, v: number) => {
    if (!results.has(test)) results.set(test, new Map());
    const m = results.get(test)!;
    if (!m.has(rt)) m.set(rt, []);
    m.get(rt)!.push(v);
  };
  const loadBefore = loadAvg();
  for (let round = 0; round < rounds; round++) {
    for (const rt of rts) {
      const t0 = performance.now();
      const r = spawnSync(rt.argv[0], [...rt.argv.slice(1), "-e", "0"], { env: rt.env });
      if (r.status !== 0) throw new Error(`${rt.name} startup failed: ${r.stderr}`);
      push("startup `-e 0` (spawn to exit)", rt.name, performance.now() - t0);
      for (const test of Object.keys(TESTS)) {
        const w = spawnSync(rt.argv[0], [...rt.argv.slice(1), SELF, "--worker", test], { env: rt.env, encoding: "utf8" });
        if (w.status !== 0) throw new Error(`${rt.name} ${test} failed: ${w.stderr}`);
        for (const [k, v] of Object.entries(JSON.parse(w.stdout) as Timings)) push(k, rt.name, v);
      }
    }
    process.stderr.write(`round ${round + 1}/${rounds} done\n`);
  }
  const names = rts.map((r) => r.name);
  console.log(`\n${availableParallelism()} CPUs; load average before: ${loadBefore}; after: ${loadAvg()}; ${rounds} rounds, medians\n`);
  console.log(`| Test | ${rts.map((r) => `${r.name} (${r.version})`).join(" | ")} |`);
  console.log(`|---|${names.map(() => "---:").join("|")}|`);
  for (const [test, byRt] of results) {
    const unit = test.includes("(MB)") ? "" : " ms";
    const cells = names.map((n) => (byRt.has(n) ? `${median(byRt.get(n)!).toFixed(1)}${unit}` : "-"));
    console.log(`| ${test} | ${cells.join(" | ")} |`);
  }
}

const args = process.argv.slice(2);
const wi = args.indexOf("--worker");
if (wi >= 0) {
  const fn = TESTS[args[wi + 1]];
  if (!fn) throw new Error(`unknown worker test: ${args[wi + 1]}`);
  console.log(JSON.stringify(fn()));
} else {
  const ri = args.indexOf("--rounds");
  const rounds = ri >= 0 ? Number(args[ri + 1]) : 5;
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds must be a positive integer");
  drive(rounds);
}
