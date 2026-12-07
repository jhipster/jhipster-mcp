import spawn from "cross-spawn";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  return new Promise<RunResult>((resolve, reject) => {
    // cross-spawn keeps shell:false semantics but resolves .cmd/.bat shims on
    // Windows (npm installs `jhipster` as jhipster.cmd — plain spawn ENOENTs).
    const child = spawn(command, allArgs, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, CI: "true" },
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
        const hint =
          command === "npx"
            ? "`npx` not found on PATH (needed for a pinned JHIPSTER_MCP_GENERATOR_VERSION)."
            : "`jhipster` CLI not found on PATH. Install generator-jhipster globally: npm install -g generator-jhipster";
        reject(new Error(hint));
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
