import spawn from "cross-spawn";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { access, constants } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatStatus, stripAnsi } from "./result.js";
import { getConfig, jhipsterCommand, jhipsterCommandForVersion } from "./config.js";

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  command: string;
}

export interface RunOptions {
  cwd: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBufferBytes?: number;
  /**
   * Called for each chunk of output as it arrives, before buffering.
   * Use to stream progress while the generator runs.
   */
  onData?: (chunk: string, stream: "stdout" | "stderr") => void;
  /** Run a specific generator version via npx, overriding the global/pinned binary (used by the upgrade preview). */
  generatorVersion?: string;
  /** Allow --help, -h, --version and -V, which print text and generate nothing (only run_jhipster, where asking makes sense). */
  allowInfoFlags?: boolean;
  /**
   * The user's project, when `cwd` is a temp copy of it (previews, validation, upgrade preview). On Windows, PATH
   * entries inside it are as untrusted as ones inside `cwd`: npm puts the project's own node_modules\.bin on PATH.
   */
  projectDir?: string;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

/** What inquirer prints when a generator prompts and stdin is closed. */
const PROMPT_CLOSED = /force closed the prompt|ExitPromptError/;
const PROMPT_HINT =
  "[jhipster-mcp] jhipster asked an interactive question, and this server can't answer prompts. Pass the answer as an option (for example `--defaults` or `--<option>=<value>`), or use a dedicated tool.";

export async function assertDirectoryExists(dir: string): Promise<void> {
  if (!path.isAbsolute(dir)) {
    throw new Error(`workingDirectory must be an absolute path, got: ${dir}`);
  }
  try {
    await access(dir, constants.F_OK);
  } catch {
    throw new Error(`workingDirectory does not exist: ${dir}`);
  }
}

const INFO_FLAGS = new Set(["--help", "-h", "--version", "-V"]);

/**
 * Throw when the args ask JHipster for its usage or version. JHipster then prints it, generates nothing and exits 0,
 * so a generating tool would report success without writing anything.
 */
export function assertNoInfoFlags(args: readonly string[], source = "extraArgs"): void {
  const flag = args.find((a) => INFO_FLAGS.has(a));
  if (flag) {
    throw new Error(`Nothing was generated. ${flag} only prints JHipster's ${flag === "--help" || flag === "-h" ? "usage" : "version"}, so leave it out of ${source}.`);
  }
}

/** Windows executable types a PATH lookup may return; anything else in PATHEXT (.JS, .PS1, ...) is ignored. */
const WINDOWS_EXTS = [".com", ".exe", ".bat", ".cmd"];
/** A drive-rooted (`C:\`) or UNC (`\\server\share`) path. Rejects `C:foo` and `\foo`, which depend on the process's cwd or drive. */
const WINDOWS_FULL_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/** Look `name` up in env case-insensitively, like Windows (and cross-spawn's path-key) does. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).reverse().find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** Lower-cased, without trailing separators: the form two Windows paths are compared in. */
function pathKey(p: string): string {
  return path.win32.resolve(p).toLowerCase().replace(/[\\/]+$/, "");
}

/** `p` with every junction, symlink, subst drive and 8.3 short name resolved, or undefined when it can't be (missing, dangling). */
function realWindowsPath(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

/**
 * The forms of the working directory a containment check compares against: as given, and resolved. Comparing only the
 * given form would let an alias (a junction, a symlink, an 8.3 short name) reach the project from a path that looks
 * outside it. A working directory that can't be resolved is refused. `projectDir`, the project `cwd` is a copy of, may
 * not exist yet (a new-app preview); then only its written form is compared, and an alias into it can't resolve anyway.
 */
function projectRoots(cwd: string, projectDir?: string): string[] {
  const real = realWindowsPath(cwd);
  if (real === undefined) throw new Error(`Can't resolve the working directory ${cwd}.`);
  const roots = [pathKey(cwd), pathKey(real)];
  if (projectDir !== undefined) {
    const realProject = realWindowsPath(projectDir);
    roots.push(pathKey(projectDir), ...(realProject === undefined ? [] : [pathKey(realProject)]));
  }
  return roots;
}

/** Whether `p` is one of the roots or inside one. */
function underAny(p: string, roots: readonly string[]): boolean {
  const k = pathKey(p);
  return roots.some((root) => k === root || k.startsWith(`${root}\\`));
}

/**
 * The Windows PATH entries a lookup may trust, resolved: full paths (`C:\…`, `\\server\share`) outside the working
 * directory both as written and once resolved (see projectRoots). Empty, relative and drive-relative entries resolve
 * against the spawn's cwd (the project) or the process's drive, an entry inside the project is the project's to fill, an
 * alias into the project is the same folder by another name, and an entry that can't be resolved can't be checked, so
 * they're all dropped. The rest are trusted as configured, and returned resolved so the lookup and the child use the
 * folder that was checked.
 */
export function trustedWindowsPath(cwd: string, env: NodeJS.ProcessEnv, projectDir?: string): string[] {
  const roots = projectRoots(cwd, projectDir);
  const trusted: string[] = [];
  for (const entry of (envValue(env, "PATH") ?? "").split(";")) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!WINDOWS_FULL_PATH.test(dir) || underAny(dir, roots)) continue;
    const real = realWindowsPath(dir);
    if (real !== undefined && !underAny(real, roots)) trusted.push(real);
  }
  return trusted;
}

/**
 * Find a Windows command (`jhipster`, `npx`) in trusted PATH entries only (see trustedWindowsPath), and return its full
 * path. A bare name would let cross-spawn (via `which`) and cmd.exe search the spawn's cwd first, so a `jhipster.cmd`
 * placed in the project could run instead of the real one. Only .com/.exe/.bat/.cmd files listed in PATHEXT count, and
 * not one that is a link into the project or can't be resolved.
 */
export function resolveWindowsCommand(
  name: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  projectDir?: string,
): string | undefined {
  const roots = projectRoots(cwd, projectDir);
  const exts = (envValue(env, "PATHEXT") || WINDOWS_EXTS.join(";"))
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => WINDOWS_EXTS.includes(e));
  for (const dir of trustedWindowsPath(cwd, env, projectDir)) {
    for (const ext of exts) {
      const file = path.win32.join(dir, name + ext);
      try {
        if (statSync(file).isFile() && !underAny(realpathSync.native(file), roots)) return file;
      } catch {
        // Missing, unreadable, malformed or dangling: skip it, as a shell's PATH search does
      }
    }
  }
  return undefined;
}

/**
 * Throw on an argument cmd.exe can't carry safely. CR and LF end a cmd.exe command line and can't be escaped (cross-spawn
 * refuses them too, with a less helpful message), and NUL ends a Windows command line early. Windows only: POSIX
 * passes arguments to the program as they are.
 */
export function assertWindowsSafeArgs(args: readonly string[]): void {
  const bad = args.find((a) => /[\0\r\n]/.test(a));
  if (bad !== undefined) {
    throw new Error(`Argument ${JSON.stringify(bad)} contains a line break or NUL character, which can't be passed on Windows.`);
  }
}

export async function runJhipster(opts: RunOptions): Promise<RunResult> {
  const cfg = getConfig();
  if (!opts.allowInfoFlags) {
    assertNoInfoFlags(opts.args);
    assertNoInfoFlags(cfg.defaultArgs, "JHIPSTER_MCP_DEFAULT_ARGS");
  }
  await assertDirectoryExists(opts.cwd);

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER;

  const { command, prefixArgs } = opts.generatorVersion
    ? jhipsterCommandForVersion(opts.generatorVersion)
    : jhipsterCommand(cfg);
  // prefix (npx wrapper when pinned) + caller args + configured default flags
  const allArgs = [...prefixArgs, ...opts.args, ...cfg.defaultArgs];
  const notFound =
    command === "npx"
      ? "`npx` not found on PATH (needed for a pinned JHIPSTER_MCP_GENERATOR_VERSION)."
      : "`jhipster` CLI not found on PATH. Install generator-jhipster globally: npm install -g generator-jhipster";
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env, CI: "true" };

  // On Windows, spawn the full path found in trusted PATH entries, never a bare name (see resolveWindowsCommand)
  let executable = command;
  if (process.platform === "win32") {
    assertWindowsSafeArgs(allArgs);
    const found = resolveWindowsCommand(command, opts.cwd, env, opts.projectDir);
    if (!found) throw new Error(notFound);
    // cross-spawn runs a .cmd/.bat through process.env.ComSpec, or a bare `cmd.exe`, which Windows would look for in cwd
    // first. Hold ComSpec to the PATH entries' rule: a full path that resolves, outside the project as written and resolved.
    if (/\.(?:bat|cmd)$/i.test(found)) {
      const comSpec = process.env.ComSpec ?? "";
      const roots = projectRoots(opts.cwd, opts.projectDir);
      const real = WINDOWS_FULL_PATH.test(comSpec) && !underAny(comSpec, roots) ? realWindowsPath(comSpec) : undefined;
      if (real === undefined || underAny(real, roots)) {
        throw new Error(
          `Can't run ${found}: the ComSpec environment variable must be the full path of cmd.exe, outside the working directory.`,
        );
      }
    }
    executable = found;
    // npm's global .cmd shims run a bare `node` when there's no node.exe beside them. Give the child only the trusted
    // PATH entries (one key, so the env block can't hold both Path and PATH), and stop cmd.exe searching cwd first.
    const trusted = trustedWindowsPath(opts.cwd, env, opts.projectDir).join(";");
    for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
    env.Path = trusted;
    env.NoDefaultCurrentDirectoryInExePath = "1";
  }

  return new Promise<RunResult>((resolve, reject) => {
    // cross-spawn keeps shell:false semantics for programs and runs .cmd/.bat shims (npm installs `jhipster` as
    // jhipster.cmd on Windows, which plain spawn can't run) through cmd.exe with every argument quoted and escaped.
    const child = spawn(executable, allArgs, {
      cwd: opts.cwd,
      env,
      shell: false,
      // A prompt with nothing to answer it fails at once instead of waiting for the timeout
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let bufferedBytes = 0;
    let killed = false;
    let treeKillStarted = false;

    /**
     * Stop the generator. On Windows, cross-spawn runs a .cmd shim through cmd.exe, and killing cmd.exe alone leaves
     * jhipster running with the output pipes open (so `close` never fires). End the whole tree with taskkill first,
     * while cmd.exe is still alive for /T to walk, then kill the wrapper whatever taskkill's outcome.
     */
    const stop = (): void => {
      const pid = child.pid;
      const running = child.exitCode === null && child.signalCode === null;
      if (process.platform !== "win32" || treeKillStarted || !running || !Number.isInteger(pid) || pid! <= 0) {
        child.kill("SIGTERM");
        return;
      }
      treeKillStarted = true;
      // Full path, no shell: PATH can't substitute another taskkill
      const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      try {
        execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => child.kill("SIGTERM"));
      } catch {
        child.kill("SIGTERM");
      }
    };

    const timer = setTimeout(() => {
      killed = true;
      stop();
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    }, timeoutMs);

    // Decode as UTF-8 on the stream so a character split across chunks stays intact
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    /** Count the chunk against the buffer limit; on overflow, stop the child and drop the chunk. */
    const withinBuffer = (text: string): boolean => {
      bufferedBytes += Buffer.byteLength(text, "utf8");
      if (bufferedBytes <= maxBuffer) return true;
      if (!killed) {
        killed = true;
        stop();
      }
      return false;
    };

    child.stdout?.on("data", (text: string) => {
      opts.onData?.(text, "stdout");
      if (withinBuffer(text)) stdout += text;
    });

    child.stderr?.on("data", (text: string) => {
      opts.onData?.(text, "stderr");
      if (withinBuffer(text)) stderr += text;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        reject(new Error(notFound));
        return;
      }
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const commandLine = `${command} ${allArgs.join(" ")}`.trimEnd();
      if (killed) {
        stderr += `\n[jhipster-mcp] process terminated (timeout=${timeoutMs}ms or buffer=${maxBuffer}B exceeded)`;
      } else if (PROMPT_CLOSED.test(stdout) || PROMPT_CLOSED.test(stderr)) {
        stderr += `\n${PROMPT_HINT}`;
      }
      resolve({ exitCode: code ?? -1, stdout, stderr, command: commandLine });
    });
  });
}

// The banner, per-file lines (counted in the change summary) and stack traces are most of JHipster's output
const BANNER = /[█╗╔╚╝═║]/;
const FILE_ACTION = /^\s*(create|force|identical|skip|remove|delete|add|rename)\s+\S/;
const STACK_FRAME = /^\s+at\s/;
const HEAD_LINES = 10;
const TAIL_LINES = 40;

/**
 * Generator output without the noise, and at most HEAD_LINES + TAIL_LINES lines. Lines in `omit` (already shown
 * elsewhere in the result) are left out too. `condensed` is true when anything was dropped that the result doesn't
 * show elsewhere.
 */
export function condenseOutput(text: string, omit: ReadonlySet<string> = new Set()): { text: string; condensed: boolean } {
  let condensed = false;
  const kept = stripAnsi(text)
    .split("\n")
    .filter((l) => {
      if (l.trim() === "") return true;
      if (omit.has(l.trim())) return false;
      const noise = BANNER.test(l) || FILE_ACTION.test(l) || STACK_FRAME.test(l);
      if (noise) condensed = true;
      return !noise;
    })
    .filter((l, i, lines) => l.trim() !== "" || (i > 0 && lines[i - 1]!.trim() !== ""));
  let lines = kept;
  if (lines.length > HEAD_LINES + TAIL_LINES) {
    const omitted = lines.length - HEAD_LINES - TAIL_LINES;
    lines = [...lines.slice(0, HEAD_LINES), `… ${omitted} lines omitted …`, ...lines.slice(-TAIL_LINES)];
    condensed = true;
  }
  return { text: lines.join("\n").trim(), condensed };
}

// Full-output logs live in a private directory per server process, and only the newest MAX_LOGS are kept
const MAX_LOGS = 20;
let logDir: string | undefined;
const logs: string[] = [];

/** Write a run's full output to a log file only this user can read. Returns its path, or the reason it failed. */
function saveFullOutput(r: RunResult): { path: string } | { error: string } {
  try {
    if (!logDir || !existsSync(logDir)) logDir = mkdtempSync(path.join(tmpdir(), "jhipster-mcp-logs-"));
    const file = path.join(logDir, `${Date.now()}-${randomBytes(4).toString("hex")}.log`);
    writeFileSync(file, `$ ${r.command}\n(exit ${r.exitCode})\n\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`, {
      mode: 0o600,
      flag: "wx",
    });
    logs.push(file);
    while (logs.length > MAX_LOGS) rmSync(logs.shift()!, { force: true });
    return { path: file };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export interface FormatRunOptions {
  /** Leave out the banner, per-file lines and stack traces, and shorten long output (default true). */
  condense?: boolean;
  /** Text placed after the status line and before the command, such as the JDL that was applied. */
  intro?: string;
}

/**
 * The run's outcome, command and output. A full app generation prints thousands of lines, so the output is condensed
 * unless `condense` is false, and when anything is left out, the full output goes to a log file and the text says where.
 */
export function formatRunResult(r: RunResult, opts: FormatRunOptions = {}): string {
  const status = formatStatus(r);
  const sections: string[] = [status.text];
  if (opts.intro) sections.push(opts.intro);
  sections.push(`$ ${r.command}\n(exit ${r.exitCode})`);
  const omit = new Set(status.shownWarnings);
  const condense = (text: string) =>
    opts.condense === false ? { text: text.trimEnd(), condensed: false } : condenseOutput(text, omit);
  const stdout = condense(r.stdout);
  const stderr = condense(r.stderr);
  if (stdout.text.trim()) sections.push(`--- stdout ---\n${stdout.text}`);
  if (stderr.text.trim()) sections.push(`--- stderr ---\n${stderr.text}`);
  if (stdout.condensed || stderr.condensed) {
    const saved = saveFullOutput(r);
    sections.push("path" in saved ? `Full output: ${saved.path}` : `The full output couldn't be saved to a log file (${saved.error}).`);
  }
  return sections.join("\n\n");
}

/** The directory full-output logs are written to, once one has been written. */
export function fullOutputLogDir(): string | undefined {
  return logDir;
}
