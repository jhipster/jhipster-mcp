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

export async function runJhipster(opts: RunOptions): Promise<RunResult> {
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

    // Decode as UTF-8 on the stream so a character split across chunks stays intact
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    /** Count the chunk against the buffer limit; on overflow, stop the child and drop the chunk. */
    const withinBuffer = (text: string): boolean => {
      bufferedBytes += Buffer.byteLength(text, "utf8");
      if (bufferedBytes <= maxBuffer) return true;
      if (!killed) {
        killed = true;
        child.kill("SIGTERM");
      }
      return false;
    };

    child.stdout.on("data", (text: string) => {
      opts.onData?.(text, "stdout");
      if (withinBuffer(text)) stdout += text;
    });

    child.stderr.on("data", (text: string) => {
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

export function formatRunResult(r: RunResult): string {
  const head = `$ ${r.command}\n(exit ${r.exitCode})`;
  const sections: string[] = [head];
  if (r.stdout.trim()) sections.push(`--- stdout ---\n${r.stdout.trimEnd()}`);
  if (r.stderr.trim()) sections.push(`--- stderr ---\n${r.stderr.trimEnd()}`);
  return sections.join("\n\n");
}
