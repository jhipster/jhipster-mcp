import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export interface FakeJhipster {
  binDir: string;
  cleanup: () => Promise<void>;
  restorePath: () => void;
}

/**
 * Drops a fake `jhipster` script onto a fresh temp dir and prepends it to PATH.
 * The fake script is a Node program that:
 *   - prints `[fake-jhipster] cwd=<cwd> args=<json>` to stdout
 *   - exits with code from FAKE_JHIPSTER_EXIT (default 0)
 *   - optionally writes FAKE_JHIPSTER_STDERR to stderr
 *   - rejects options JHipster 9.4 rejects (`--ci-cd=<x>`, `--skip-git` on ci-cd, export-jdl and entities)
 *   - with FAKE_JHIPSTER_PROMPT, asks that question and, when stdin closes, fails like inquirer does
 *   - with FAKE_JHIPSTER_SPLIT_UTF8, writes "█" to stdout and stderr split across two writes
 *   - with FAKE_JHIPSTER_STDERR_FLOOD, writes to stderr until it's killed
 *   - with FAKE_JHIPSTER_LIST_CWD, prints every file under cwd as `[fake-jhipster] files=[...]`
 *   - with FAKE_JHIPSTER_JDL_TO_DIR, replaces the JDL file `jhipster jdl` was given with a folder
 *   - with FAKE_JHIPSTER_FAIL_ON=<subcommand>, exits 1 for that subcommand only
 *   - with FAKE_JHIPSTER_JSON_ONLY_WRITE, writes files as FAKE_JHIPSTER_WRITE does, but only on a --json-only run
 *   - with FAKE_JHIPSTER_EXPORT_FROM, export-jdl writes that file (relative to cwd) as the JDL
 *   - exits with FAKE_JHIPSTER_JDL_EXIT instead for the jdl command, when it's set
 *   - exits with FAKE_JHIPSTER_EXPORT_EXIT instead for export-jdl (after writing the file), when it's set
 */
export async function installFakeJhipster(): Promise<FakeJhipster> {
  const binDir = await mkdtemp(path.join(tmpdir(), "fake-jhipster-"));
  const binPath = path.join(binDir, "jhipster");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);

// Reject options JHipster 9.4 rejects, with its error message
const unknown = args.find(
  a => a.startsWith("--ci-cd=") || (a === "--skip-git" && ["ci-cd", "export-jdl", "entities"].includes(args[0])),
);
if (unknown) {
  process.stderr.write("error: unknown option '" + unknown + "'\\n");
  process.exit(1);
}
// FAKE_JHIPSTER_PROMPT: ask a question and wait for an answer on stdin, as a generator prompt does
if (process.env.FAKE_JHIPSTER_PROMPT) {
  process.stdout.write("? " + process.env.FAKE_JHIPSTER_PROMPT + "\\n");
  process.stdin.on("data", () => process.exit(0));
  process.stdin.on("end", () => {
    process.stderr.write("ExitPromptError: User force closed the prompt with 0 null\\n");
    process.exit(1);
  });
  process.stdin.on("error", () => process.exit(1));
  return;
}
// FAKE_JHIPSTER_SPLIT_UTF8: "█" is E2 96 88; send the first two bytes, then the rest a moment later
if (process.env.FAKE_JHIPSTER_SPLIT_UTF8) {
  process.stdout.write(Buffer.from([0xe2, 0x96]));
  process.stderr.write(Buffer.from([0xe2, 0x96]));
  setTimeout(() => {
    process.stdout.write(Buffer.from([0x88, 0x0a]));
    process.stderr.write(Buffer.from([0x88, 0x0a]), () => process.exit(0));
  }, 100);
  return;
}
// FAKE_JHIPSTER_STDERR_FLOOD: keep writing to stderr until killed
if (process.env.FAKE_JHIPSTER_STDERR_FLOOD) {
  setInterval(() => process.stderr.write("x".repeat(1024)), 1);
  return;
}

// export-jdl <file>: write a JDL file so the upgrade preview can regenerate from it.
if (args[0] === "export-jdl" && args[1]) {
  const exported = process.env.FAKE_JHIPSTER_EXPORT_FROM
    ? fs.readFileSync(path.resolve(process.cwd(), process.env.FAKE_JHIPSTER_EXPORT_FROM), "utf8")
    : process.env.FAKE_JHIPSTER_EXPORT_JDL || "application {}\\n";
  fs.writeFileSync(path.resolve(process.cwd(), args[1]), exported);
}
// FAKE_JHIPSTER_JSON_ONLY_WRITE: like FAKE_JHIPSTER_WRITE, but only for a --json-only run
if (process.env.FAKE_JHIPSTER_JSON_ONLY_WRITE && args.includes("--json-only")) {
  for (const [rel, content] of JSON.parse(process.env.FAKE_JHIPSTER_JSON_ONLY_WRITE)) {
    fs.writeFileSync(path.resolve(process.cwd(), rel), content);
  }
}
// FAKE_JHIPSTER_JSON_ONLY_WRITE: like FAKE_JHIPSTER_WRITE, but only for a --json-only run
if (process.env.FAKE_JHIPSTER_JSON_ONLY_WRITE && args.includes("--json-only")) {
  for (const [rel, content] of JSON.parse(process.env.FAKE_JHIPSTER_JSON_ONLY_WRITE)) {
    fs.writeFileSync(path.resolve(process.cwd(), rel), content);
  }
}
// FAKE_JHIPSTER_JDL_TO_DIR: replace the JDL file with a folder, so removing it as a file fails
if (args[0] === "jdl" && process.env.FAKE_JHIPSTER_JDL_TO_DIR) {
  const jdlFile = path.resolve(process.cwd(), args[1]);
  fs.unlinkSync(jdlFile);
  fs.mkdirSync(jdlFile);
}
// FAKE_JHIPSTER_ECHO_JDL: print the JDL file "jhipster jdl <file>" was given.
if (args[0] === "jdl" && process.env.FAKE_JHIPSTER_ECHO_JDL) {
  process.stdout.write("[fake-jhipster] jdl=" + JSON.stringify(fs.readFileSync(path.resolve(process.cwd(), args[1]), "utf8")) + "\\n");
}
// FAKE_JHIPSTER_LIST_CWD: print every file under cwd, so a test can see what was copied there
if (process.env.FAKE_JHIPSTER_LIST_CWD) {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else files.push(path.relative(process.cwd(), full).split(path.sep).join("/"));
    }
  };
  walk(process.cwd());
  process.stdout.write("[fake-jhipster] files=" + JSON.stringify(files.sort()) + "\\n");
}
// FAKE_JHIPSTER_WRITE = JSON array of [relpath, content]; written into cwd (simulates generation).
if (process.env.FAKE_JHIPSTER_WRITE) {
  for (const [rel, content] of JSON.parse(process.env.FAKE_JHIPSTER_WRITE)) {
    const dest = path.resolve(process.cwd(), rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
}
const extraLines = parseInt(process.env.FAKE_JHIPSTER_LINES || "0", 10);
for (let i = 1; i <= extraLines; i++) {
  process.stdout.write("step " + i + "\\n");
}
// Optionally emit Yeoman-style file-action lines so structured-output parsing can be tested.
if (process.env.FAKE_JHIPSTER_FILELINES) {
  process.stdout.write(process.env.FAKE_JHIPSTER_FILELINES.split("|").join("\\n") + "\\n");
}
const payload = { cwd: process.cwd(), args };
process.stdout.write("[fake-jhipster] " + JSON.stringify(payload) + "\\n");
if (process.env.FAKE_JHIPSTER_STDERR) {
  process.stderr.write(process.env.FAKE_JHIPSTER_STDERR);
}
if (process.env.FAKE_JHIPSTER_FAIL_ON === args[0]) process.exit(1);
if (args[0] === "export-jdl" && process.env.FAKE_JHIPSTER_EXPORT_EXIT) {
  process.exit(parseInt(process.env.FAKE_JHIPSTER_EXPORT_EXIT, 10));
}
if (args[0] === "jdl" && process.env.FAKE_JHIPSTER_JDL_EXIT) {
  process.exit(parseInt(process.env.FAKE_JHIPSTER_JDL_EXIT, 10));
}
process.exit(parseInt(process.env.FAKE_JHIPSTER_EXIT || "0", 10));
`;
  await writeFile(binPath, script, "utf8");
  await chmod(binPath, 0o755);

  // On Windows the extensionless script is not executable; provide the .cmd
  // shim that npm would create, so spawn resolution finds it via PATHEXT.
  if (process.platform === "win32") {
    await writeFile(path.join(binDir, "jhipster.cmd"), `@node "%~dp0jhipster" %*\r\n`, "utf8");
  }

  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;

  return {
    binDir,
    cleanup: async () => {
      await rm(binDir, { recursive: true, force: true });
    },
    restorePath: () => {
      process.env.PATH = originalPath;
    },
  };
}

/**
 * Prepend an empty directory to PATH so that `jhipster` cannot be found.
 * Useful for testing the ENOENT branch.
 */
export async function withEmptyPath(): Promise<{ restore: () => void }> {
  const originalPath = process.env.PATH;
  process.env.PATH = "";
  return {
    restore: () => {
      process.env.PATH = originalPath;
    },
  };
}
