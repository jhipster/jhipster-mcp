import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { access, constants } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripAnsi } from "./result.js";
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
  /** Allow --help and -h, which print usage and generate nothing (only run_jhipster, where asking for help makes sense). */
  allowHelp?: boolean;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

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

export async function runJhipster(opts: RunOptions): Promise<RunResult> {
  if (!opts.allowHelp && opts.args.some((a) => a === "--help" || a === "-h")) {
    throw new Error("Nothing was generated. --help only prints JHipster's usage, so leave it out of extraArgs.");
  }
  await assertDirectoryExists(opts.cwd);

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER;

  const cfg = getConfig();
  const { command, prefixArgs } = opts.generatorVersion
    ? jhipsterCommandForVersion(opts.generatorVersion)
    : jhipsterCommand(cfg);
  // prefix (npx wrapper when pinned) + caller args + configured default flags
  const allArgs = [...prefixArgs, ...opts.args, ...cfg.defaultArgs];

  return new Promise<RunResult>((resolve, reject) => {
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

    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      opts.onData?.(text, "stdout");
      bufferedBytes += chunk.length;
      if (bufferedBytes > maxBuffer) {
        if (!killed) {
          killed = true;
          child.kill("SIGTERM");
        }
        return;
      }
      stdout += text;
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      opts.onData?.(text, "stderr");
      bufferedBytes += chunk.length;
      if (bufferedBytes > maxBuffer) return;
      stderr += text;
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
        resolve({
          exitCode: code ?? -1,
          stdout,
          stderr:
            stderr +
            `\n[jhipster-mcp] process terminated (timeout=${timeoutMs}ms or buffer=${maxBuffer}B exceeded)`,
          command: commandLine,
        });
        return;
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

/** Generator output without the noise, and at most HEAD_LINES + TAIL_LINES lines. */
export function condenseOutput(text: string): { text: string; condensed: boolean } {
  const all = stripAnsi(text).split("\n");
  const kept = all
    .filter((l) => !BANNER.test(l) && !FILE_ACTION.test(l) && !STACK_FRAME.test(l))
    .filter((l, i, lines) => l.trim() !== "" || (i > 0 && lines[i - 1]!.trim() !== ""));
  let condensed = kept.length < all.length - 1;
  let lines = kept;
  if (lines.length > HEAD_LINES + TAIL_LINES) {
    const omitted = lines.length - HEAD_LINES - TAIL_LINES;
    lines = [...lines.slice(0, HEAD_LINES), `… ${omitted} lines omitted …`, ...lines.slice(-TAIL_LINES)];
    condensed = true;
  }
  return { text: lines.join("\n").trim(), condensed };
}

/**
 * The run's command, exit code and condensed output. A full app generation prints thousands of lines, so when
 * anything is left out, the full output goes to a log file and the text says where.
 */
export function formatRunResult(r: RunResult): string {
  const head = `$ ${r.command}\n(exit ${r.exitCode})`;
  const sections: string[] = [head];
  const stdout = condenseOutput(r.stdout);
  const stderr = condenseOutput(r.stderr);
  if (stdout.text) sections.push(`--- stdout ---\n${stdout.text}`);
  if (stderr.text) sections.push(`--- stderr ---\n${stderr.text}`);
  if (stdout.condensed || stderr.condensed) {
    const log = path.join(tmpdir(), `jhipster-mcp-${Date.now()}-${process.pid}.log`);
    writeFileSync(log, `$ ${r.command}\n(exit ${r.exitCode})\n\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);
    sections.push(`Full output: ${log}`);
  }
  return sections.join("\n\n");
}
