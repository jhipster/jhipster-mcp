import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import path from "node:path";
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

export function formatRunResult(r: RunResult): string {
  const head = `$ ${r.command}\n(exit ${r.exitCode})`;
  const sections: string[] = [head];
  if (r.stdout.trim()) sections.push(`--- stdout ---\n${r.stdout.trimEnd()}`);
  if (r.stderr.trim()) sections.push(`--- stderr ---\n${r.stderr.trimEnd()}`);
  return sections.join("\n\n");
}
