/**
 * Installs, starts, stops and probes a local Kitesurf engine on Android/Termux.
 *
 * Why it is assembled this way (see README.md for the full story):
 * - Kitesurf is a Cloudflare Worker; locally it runs on `workerd`. The official linux-arm64 workerd
 *   links tcmalloc, which assumes a 48-bit virtual address space and aborts on Android's 39-bit VA
 *   kernels (`MmapAligned() failed`, cloudflare/workerd#5020). We therefore run an unmodified
 *   upstream workerd compiled with `use_tcmalloc=False` (pdragun/workerd-no-tcmalloc releases),
 *   launched through glibc-runner (`grun`) because it is a glibc binary.
 * - The engine bundle (wasm + JS + fonts + DevTools frontend) is platform independent. Building it
 *   needs Bazel and a Rust toolchain, so we take the prebuilt bundle from the official
 *   `ghcr.io/cloudflare/kitesurf` image: its layers are fetched from the registry API and
 *   extracted with tar, no Docker involved.
 * - The image's workerd config hard-codes `/opt/kitesurf/public`; we write a copy that points at
 *   the extracted directory.
 *
 * Everything lives under {@link kitesurfHome} (default `~/.local/share/kitesurf`), never under
 * `$TMPDIR`, which Termux sweeps.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Registry repository of the official Kitesurf image. */
const IMAGE_REPO = "cloudflare/kitesurf";
/** GitHub repository that publishes workerd builds without tcmalloc for linux-arm64. */
const WORKERD_REPO = "pdragun/workerd-no-tcmalloc";
/** Termux prefix; fixed on this platform but overridable for tests. */
const PREFIX = process.env.PREFIX ?? "/data/data/com.termux/files/usr";
/** The glibc-runner launcher that runs glibc ELF binaries on bionic Termux. */
const GRUN = join(PREFIX, "bin", "grun");
/** Default port, as in upstream `pnpm run dev` and the Docker image. */
export const DEFAULT_PORT = 8787;

/** Root directory for the runtime: downloads, extracted engine, workerd, pid and log files. */
export const kitesurfHome = (): string =>
  process.env.KITESURF_HOME ?? join(homedir(), ".local", "share", "kitesurf");

/** What {@link install} put on disk, persisted as `manifest.json`. */
export interface RuntimeManifest {
  /** Image tag that was resolved, e.g. `latest` or `2026.11.15`. */
  imageTag: string;
  /** Digest of the linux/arm64 image manifest. */
  imageDigest: string;
  /** `org.opencontainers.image.version` label, e.g. `2026.11.15`. */
  engineVersion: string;
  /** Kitesurf git revision the image was built from. */
  engineRevision: string;
  /** workerd version the engine's lockfile pins at that revision, if it could be read. */
  workerdWanted: string | null;
  /** workerd version that was installed (a no-tcmalloc build). */
  workerdVersion: string;
  /** SHA-256 of the installed workerd binary, verified against the release's checksum file. */
  workerdSha256: string;
  /** Absolute path of the engine directory (the image's `/opt/kitesurf`). */
  engineDir: string;
  /** Absolute path of the workerd binary. */
  workerdPath: string;
  /** Absolute path of the rewritten workerd config. */
  configPath: string;
  /** ISO time of installation. */
  installedAt: string;
}

/** Options for {@link start}. */
export interface StartOptions {
  /** TCP port on 127.0.0.1. Default {@link DEFAULT_PORT} or `KITESURF_PORT`. */
  port?: number;
  /**
   * Run CDP evaluation and page `eval` on V8 instead of boa (the Docker image's default). Faster
   * and more compatible; on Cloudflare this is always off.
   */
  nativeEval?: boolean;
  /** Let public pages reach loopback/private addresses. Off by default, as upstream. */
  allowPrivateNetwork?: boolean;
  /** How long to wait for `/health`, in ms. Default 60 000. */
  timeoutMs?: number;
}

/** Snapshot returned by {@link status}. */
export interface RuntimeStatus {
  /** Whether `/health` answered `kitesurf: OK`. */
  healthy: boolean;
  /** Port that was probed. */
  port: number;
  /** PID from the pid file, when that process is alive and is workerd. */
  pid: number | null;
  /** Parsed `/json/version`, when healthy. */
  version: Record<string, string> | null;
  /** Browser WebSocket endpoint for CDP clients. */
  browserWSEndpoint: string;
  /** Installed runtime, or null before {@link install}. */
  manifest: RuntimeManifest | null;
  /** Path of the engine log. */
  logPath: string;
}

const manifestPath = (): string => join(kitesurfHome(), "manifest.json");
/** Pid file of the engine on a port (one engine per port). */
const pidPath = (port: number): string => join(kitesurfHome(), "run", `kitesurf-${port}.pid`);
/** Path of the combined stdout/stderr log of the engine on a port. */
export const logPath = (port?: number): string =>
  join(kitesurfHome(), "run", `kitesurf-${resolvePort(port)}.log`);

/** Resolves the port from an explicit value, `KITESURF_PORT`, or the default. */
export const resolvePort = (port?: number): number =>
  port ?? (process.env.KITESURF_PORT ? Number(process.env.KITESURF_PORT) : DEFAULT_PORT);

/** Reads the install manifest, or null when the runtime is not installed. */
export const readManifest = (): RuntimeManifest | null => {
  if (!existsSync(manifestPath())) return null;
  return JSON.parse(readFileSync(manifestPath(), "utf8")) as RuntimeManifest;
};

// ---------------------------------------------------------------------------------------------
// Download helpers
// ---------------------------------------------------------------------------------------------

/** Logger used for progress lines; the MCP server passes one that writes to stderr. */
export type Log = (line: string) => void;

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** GETs a URL and fails with the status and a body excerpt on a non-2xx answer. */
const fetchOk = async (url: string, init?: RequestInit): Promise<Response> => {
  const response = await fetch(url, { ...init, redirect: "follow" });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 300);
    throw new Error(`GET ${url} -> ${response.status}: ${body}`);
  }
  return response;
};

/** Writes a file atomically (temp + rename), so a running process never sees a partial file. */
const writeAtomic = (path: string, data: string | Uint8Array, mode?: number): void => {
  const temp = `${path}.partial-${process.pid}`;
  writeFileSync(temp, data, mode === undefined ? undefined : { mode });
  renameSync(temp, path);
};

/** Minimal shape of an OCI image index / manifest / config, as far as we read them. */
interface OciDescriptor {
  digest: string;
  size: number;
  mediaType: string;
  platform?: { architecture: string; os: string };
}
interface OciIndex {
  manifests: OciDescriptor[];
}
interface OciManifest {
  config: OciDescriptor;
  layers: OciDescriptor[];
}
interface OciConfig {
  config: { Labels?: Record<string, string> };
  history: { created_by?: string; empty_layer?: boolean }[];
}

/** Anonymous pull client for ghcr.io. */
class GhcrClient {
  private constructor(
    private readonly repo: string,
    private readonly token: string,
  ) {}

  /** Obtains an anonymous pull token for a public repository. */
  static async create(repo: string): Promise<GhcrClient> {
    const response = await fetchOk(`https://ghcr.io/token?scope=repository:${repo}:pull`);
    const { token } = (await response.json()) as { token: string };
    return new GhcrClient(repo, token);
  }

  private headers(accept: string): HeadersInit {
    return { Authorization: `Bearer ${this.token}`, Accept: accept };
  }

  /** Fetches a manifest or index by tag or digest. */
  async manifest<T>(reference: string): Promise<T> {
    const accept = [
      "application/vnd.oci.image.index.v1+json",
      "application/vnd.docker.distribution.manifest.list.v2+json",
      "application/vnd.oci.image.manifest.v1+json",
      "application/vnd.docker.distribution.manifest.v2+json",
    ].join(",");
    const url = `https://ghcr.io/v2/${this.repo}/manifests/${reference}`;
    return (await (await fetchOk(url, { headers: this.headers(accept) })).json()) as T;
  }

  /** Fetches a blob and verifies its digest. */
  async blob(digest: string): Promise<Uint8Array> {
    const url = `https://ghcr.io/v2/${this.repo}/blobs/${digest}`;
    const data = new Uint8Array(
      await (await fetchOk(url, { headers: this.headers("*/*") })).arrayBuffer(),
    );
    const actual = `sha256:${sha256(data)}`;
    if (actual !== digest) throw new Error(`blob ${digest} failed verification (got ${actual})`);
    return data;
  }
}

/** Runs a command to completion and rejects with its stderr on a non-zero exit. */
const run = (command: string, args: string[], cwd?: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${command} ${args.join(" ")}: ${err.trim()}`)),
    );
  });

/** Deletes a directory tree, first restoring owner write permission (image dirs are 0555). */
const removeTree = async (dir: string): Promise<void> => {
  if (!existsSync(dir)) return;
  await run("chmod", ["-R", "u+w", dir]);
  rmSync(dir, { recursive: true, force: true });
};

/** Compares workerd versions like `1.20261116.1` numerically. */
const compareVersions = (a: string, b: string): number => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

/**
 * Reads the workerd version that Kitesurf's lockfile pins at a revision, so the matching
 * no-tcmalloc build can be chosen. Returns null when the lockfile cannot be read.
 */
const pinnedWorkerdVersion = async (revision: string): Promise<string | null> => {
  try {
    const url = `https://raw.githubusercontent.com/${IMAGE_REPO}/${revision}/pnpm-lock.yaml`;
    const text = await (await fetchOk(url)).text();
    return /^\s{2}workerd@(\d+\.\d+\.\d+):/m.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
};

/** A GitHub release as far as we read it. */
interface GithubRelease {
  tag_name: string;
  draft: boolean;
  assets: { name: string; browser_download_url: string }[];
}

/**
 * Picks a no-tcmalloc workerd release: the one matching `wanted` exactly, otherwise the oldest
 * release newer than `wanted` (a newer workerd still honours an older compatibility date),
 * otherwise the newest release overall.
 */
const chooseWorkerdRelease = (releases: GithubRelease[], wanted: string | null): GithubRelease => {
  const usable = releases
    .filter((r) => !r.draft && r.assets.some((a) => a.name === "workerd"))
    .sort((a, b) => compareVersions(a.tag_name.slice(1), b.tag_name.slice(1)));
  if (usable.length === 0) throw new Error(`${WORKERD_REPO} has no release with a workerd asset`);
  if (wanted) {
    const exact = usable.find((r) => r.tag_name === `v${wanted}`);
    if (exact) return exact;
    const newer = usable.find((r) => compareVersions(r.tag_name.slice(1), wanted) > 0);
    if (newer) return newer;
  }
  return usable[usable.length - 1]!;
};

/** Downloads, verifies and installs a no-tcmalloc workerd; returns its path, version and hash. */
const installWorkerd = async (
  wanted: string | null,
  log: Log,
): Promise<{ path: string; version: string; sha256: string }> => {
  const releases = (await (
    await fetchOk(`https://api.github.com/repos/${WORKERD_REPO}/releases?per_page=50`, {
      headers: { Accept: "application/vnd.github+json" },
    })
  ).json()) as GithubRelease[];
  const release = chooseWorkerdRelease(releases, wanted);
  const version = release.tag_name.replace(/^v/, "");
  const dir = join(kitesurfHome(), "workerd", version);
  const path = join(dir, "workerd");
  const asset = (name: string): string => {
    const found = release.assets.find((a) => a.name === name);
    if (!found) throw new Error(`${release.tag_name} lacks asset ${name}`);
    return found.browser_download_url;
  };
  const expected = (await (await fetchOk(asset("workerd.sha256"))).text()).trim().split(/\s+/)[0]!;
  if (existsSync(path) && sha256(readFileSync(path)) === expected) {
    log(`workerd ${version} already installed`);
    return { path, version, sha256: expected };
  }
  log(`downloading workerd ${version} (no tcmalloc) from ${WORKERD_REPO}`);
  const binary = new Uint8Array(await (await fetchOk(asset("workerd"))).arrayBuffer());
  const actual = sha256(binary);
  if (actual !== expected) throw new Error(`workerd checksum mismatch: ${actual} != ${expected}`);
  mkdirSync(dir, { recursive: true });
  // Atomic rename: a workerd that is running keeps its old inode mapped.
  writeAtomic(path, binary, 0o755);
  return { path, version, sha256: actual };
};

/**
 * Downloads the engine bundle from the linux/arm64 image and installs a matching workerd.
 * Only the layers that write `/opt/kitesurf` are fetched (about 50 MB).
 *
 * @param imageTag image tag to install, default `latest`
 * @param log progress logger
 */
export const install = async (
  imageTag = "latest",
  log: Log = () => {},
): Promise<RuntimeManifest> => {
  const home = kitesurfHome();
  const registry = await GhcrClient.create(IMAGE_REPO);
  const index = await registry.manifest<OciIndex>(imageTag);
  const arm = index.manifests.find(
    (m) => m.platform?.architecture === "arm64" && m.platform.os === "linux",
  );
  if (!arm) throw new Error(`${IMAGE_REPO}:${imageTag} has no linux/arm64 image`);
  const manifest = await registry.manifest<OciManifest>(arm.digest);
  const configBytes = await registry.blob(manifest.config.digest);
  const config = JSON.parse(new TextDecoder().decode(configBytes)) as OciConfig;
  const labels = config.config.Labels ?? {};
  const engineVersion = labels["org.opencontainers.image.version"] ?? imageTag;
  const engineRevision = labels["org.opencontainers.image.revision"] ?? "unknown";

  // Non-empty history entries map one-to-one, in order, onto layers. Select the COPY steps that
  // populate /opt/kitesurf (the engine bundle, then front.js and entrypoint.sh).
  const layerSteps = config.history.filter((h) => !h.empty_layer);
  if (layerSteps.length !== manifest.layers.length) {
    throw new Error(`image history (${layerSteps.length}) and layers (${manifest.layers.length}) disagree`);
  }
  const engineLayers = manifest.layers.filter((_, i) =>
    / \/opt\/kitesurf\/? /.test(`${layerSteps[i]!.created_by ?? ""} `),
  );
  if (engineLayers.length === 0) throw new Error("no /opt/kitesurf layer found in the image");

  const imageDir = join(home, "image", engineVersion);
  const staging = `${imageDir}.staging-${process.pid}`;
  await removeTree(staging);
  mkdirSync(staging, { recursive: true });
  for (const layer of engineLayers) {
    const mib = (layer.size / 1048576).toFixed(1);
    log(`downloading layer ${layer.digest.slice(7, 19)} (${mib} MiB)`);
    const tarball = join(staging, "layer.tgz");
    writeFileSync(tarball, await registry.blob(layer.digest));
    await run("tar", ["-xzf", tarball, "-C", staging]);
    rmSync(tarball);
  }
  // The image's directories are mode 0555; make the tree owner-writable so a later install can
  // replace it and so it can be deleted.
  await run("chmod", ["-R", "u+w", staging]);
  const stagedEngine = join(staging, "opt", "kitesurf");
  if (!existsSync(join(stagedEngine, "config.capnp"))) {
    throw new Error("extracted image has no opt/kitesurf/config.capnp");
  }
  await removeTree(imageDir);
  mkdirSync(join(home, "image"), { recursive: true });
  renameSync(staging, imageDir);
  const engineDir = join(imageDir, "opt", "kitesurf");

  // The image config names the public/ directory by its absolute in-image path.
  const original = readFileSync(join(engineDir, "config.capnp"), "utf8");
  if (!original.includes('"/opt/kitesurf/public"')) {
    throw new Error("config.capnp no longer names /opt/kitesurf/public; update runtime.ts");
  }
  const configPath = join(engineDir, "config.termux.capnp");
  writeAtomic(configPath, original.replaceAll('"/opt/kitesurf/public"', JSON.stringify(join(engineDir, "public"))));

  const workerdWanted = await pinnedWorkerdVersion(engineRevision);
  log(`engine ${engineVersion} (${engineRevision.slice(0, 12)}) pins workerd ${workerdWanted ?? "?"}`);
  const workerd = await installWorkerd(workerdWanted, log);

  const result: RuntimeManifest = {
    imageTag,
    imageDigest: arm.digest,
    engineVersion,
    engineRevision,
    workerdWanted,
    workerdVersion: workerd.version,
    workerdSha256: workerd.sha256,
    engineDir,
    workerdPath: workerd.path,
    configPath,
    installedAt: new Date().toISOString(),
  };
  writeAtomic(manifestPath(), `${JSON.stringify(result, null, 2)}\n`);
  log(`installed engine ${engineVersion} with workerd ${workerd.version}`);
  return result;
};

// ---------------------------------------------------------------------------------------------
// Process control
// ---------------------------------------------------------------------------------------------

/** Parses the image's env.sh (`[ "${X+set}" = set ] || X='v'; export X`) into defaults. */
const readEnvDefaults = (engineDir: string): Record<string, string> => {
  const defaults: Record<string, string> = {};
  const pattern = /\|\|\s*([A-Z0-9_]+)='((?:[^']|'\\'')*)'/g;
  for (const match of readFileSync(join(engineDir, "env.sh"), "utf8").matchAll(pattern)) {
    defaults[match[1]!] = match[2]!.replaceAll("'\\''", "'");
  }
  return defaults;
};

/** The argument workerd is started with for a port; identifies the engine in /proc. */
const socketArg = (port: number): string => `http=127.0.0.1:${port}`;

/** Whether a pid is a workerd serving `port`, judged by its command line. */
const isEngine = (pid: number, port: number): boolean => {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return argv.some((arg) => arg.includes("workerd")) && argv.includes(socketArg(port));
  } catch {
    return false;
  }
};

/**
 * Pid of the engine serving `port`: the pid file's process when it is that engine, otherwise a
 * scan of /proc. The scan finds engines whose pid file is stale or missing, e.g. one started by a
 * second `start` that lost a race, or by hand; without it they could never be stopped.
 */
export const livePid = (port: number): number | null => {
  if (existsSync(pidPath(port))) {
    const pid = Number(readFileSync(pidPath(port), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && isEngine(pid, port)) return pid;
  }
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (Number.isInteger(pid) && pid > 0 && isEngine(pid, port)) return pid;
  }
  return null;
};

/** A log larger than this is moved to `<log>.1` (replacing it) when the engine starts. */
const MAX_LOG_BYTES = 4 * 1024 * 1024;

/**
 * Keeps the engine log bounded across restarts. The engine logs every failed page script, so a
 * long-running one wrote 18 MB in a few days. Rotation happens at start only: workerd holds the
 * file open while it runs.
 */
const rotateLog = (port: number): void => {
  const path = logPath(port);
  try {
    if (statSync(path).size > MAX_LOG_BYTES) renameSync(path, `${path}.1`);
  } catch {
    // No log yet.
  }
};

/** Fetches with a deadline; resolves null on any network failure. */
const probe = async (url: string, timeoutMs = 3000): Promise<Response | null> => {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return null;
  }
};

/** Probes the engine and reports pid, version and install state. */
export const status = async (port?: number): Promise<RuntimeStatus> => {
  const resolved = resolvePort(port);
  const base = `http://127.0.0.1:${resolved}`;
  const health = await probe(`${base}/health`);
  const healthy = health !== null && health.ok && (await health.text()).includes("kitesurf: OK");
  let version: Record<string, string> | null = null;
  if (healthy) {
    const response = await probe(`${base}/json/version`);
    if (response?.ok) version = (await response.json()) as Record<string, string>;
  }
  return {
    healthy,
    port: resolved,
    pid: livePid(resolved),
    version,
    browserWSEndpoint: version?.webSocketDebuggerUrl ?? `ws://127.0.0.1:${resolved}/devtools/browser`,
    manifest: readManifest(),
    logPath: logPath(resolved),
  };
};

/**
 * Starts the engine detached (it outlives the caller) unless it already answers on the port.
 * Installs the runtime first when it is missing.
 */
export const start = async (options: StartOptions = {}, log: Log = () => {}): Promise<RuntimeStatus> => {
  const port = resolvePort(options.port);
  const current = await status(port);
  if (current.healthy) {
    log(`kitesurf already running on :${port}`);
    return current;
  }
  const manifest = readManifest() ?? (await install("latest", log));
  if (!existsSync(GRUN)) throw new Error(`${GRUN} not found: install glibc-runner (pkg install glibc-runner)`);

  const env: Record<string, string> = { ...readEnvDefaults(manifest.engineDir) };
  for (const [key, value] of Object.entries(process.env)) {
    // Termux's bionic LD_PRELOAD (libtermux-exec) breaks glibc processes before main.
    if (value !== undefined && key !== "LD_PRELOAD") env[key] = value;
  }
  env.KITESURF_PORT = String(port);
  env.KITESURF_VERSION = manifest.engineVersion;
  env.KITESURF_NATIVE_EVAL = options.nativeEval === false ? "" : "1";
  env.KITESURF_ALLOW_PRIVATE_NETWORK = options.allowPrivateNetwork ? "1" : "";
  env.SSL_CERT_FILE ??= join(PREFIX, "etc", "tls", "cert.pem");

  mkdirSync(join(kitesurfHome(), "run"), { recursive: true });
  rotateLog(port);
  const logFd = openSync(logPath(port), "a");
  const child = spawn(
    GRUN,
    [
      manifest.workerdPath,
      "serve",
      "--experimental",
      "--socket-addr",
      socketArg(port),
      manifest.configPath,
    ],
    { cwd: manifest.engineDir, env, detached: true, stdio: ["ignore", logFd, logFd] },
  );
  closeSync(logFd);
  if (child.pid === undefined) throw new Error("failed to spawn workerd");
  child.unref();
  writeAtomic(pidPath(port), `${child.pid}\n`);
  log(`started workerd pid ${child.pid} on :${port}; log ${logPath(port)}`);

  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  while (Date.now() < deadline) {
    const now = await status(port);
    if (now.healthy) return now;
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const tail = existsSync(logPath(port)) ? readFileSync(logPath(port), "utf8").split("\n").slice(-15).join("\n") : "";
  throw new Error(`kitesurf did not become healthy on :${port}. Log tail:\n${tail}`);
};

/**
 * Stops the engine started by {@link start}. Sends SIGKILL: processes launched from a Claude
 * Code Bash tool inherit a signal mask that blocks SIGTERM, and workerd holds no state that a
 * graceful shutdown would save.
 */
export const stop = async (port?: number): Promise<{ port: number; stopped: number | null }> => {
  const resolved = resolvePort(port);
  const pid = livePid(resolved);
  if (pid !== null) {
    // grun execs ld.so in place, so the pid is workerd itself; also kill its process group.
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // Already gone, or not a group leader.
      }
    }
    for (let i = 0; i < 20 && livePid(resolved) !== null; i++) await new Promise((r) => setTimeout(r, 100));
  }
  rmSync(pidPath(resolved), { force: true });
  return { port: resolved, stopped: pid };
};

/** Lists installed engine versions and workerd versions, for diagnostics. */
export const listInstalled = (): { engines: string[]; workerds: string[] } => {
  const list = (dir: string): string[] =>
    existsSync(dir) ? readdirSync(dir).filter((name) => !name.includes(".staging-")) : [];
  return {
    engines: list(join(kitesurfHome(), "image")),
    workerds: list(join(kitesurfHome(), "workerd")),
  };
};
