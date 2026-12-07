import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import { chmod, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { assertDirectoryExists, condenseOutput, formatRunResult, fullOutputLogDir, runJhipster } from "../src/jhipster.js";
import { resetConfigForTest } from "../src/config.js";
import { installFakeJhipster, withEmptyPath, type FakeJhipster } from "./helpers/fakeJhipster.js";
import { makeTempDir, type TempDir } from "./helpers/tmpdir.js";

describe("assertDirectoryExists", () => {
  let tmp: TempDir;
  before(async () => {
    tmp = await makeTempDir();
  });
  after(async () => {
    await tmp.cleanup();
  });

  it("accepts an existing absolute path", async () => {
    await assert.doesNotReject(() => assertDirectoryExists(tmp.path));
  });

  it("rejects a relative path", async () => {
    await assert.rejects(() => assertDirectoryExists("./relative"), /absolute path/);
  });

  it("rejects a non-existent path", async () => {
    await assert.rejects(
      () => assertDirectoryExists("/this/path/should/not/exist/xyz123"),
      /does not exist/,
    );
  });
});

describe("formatRunResult", () => {
  it("renders the command header and exit code", () => {
    const out = formatRunResult({
      command: "jhipster info",
      exitCode: 0,
      stdout: "hello",
      stderr: "",
    });
    assert.match(out, /^Succeeded \(exit 0\)\. No file changes reported\.\n\n\$ jhipster info/);
    assert.match(out, /\(exit 0\)/);
    assert.match(out, /--- stdout ---\nhello/);
    assert.doesNotMatch(out, /--- stderr ---/);
  });

  it("includes stderr section when present", () => {
    const out = formatRunResult({
      command: "jhipster jdl x",
      exitCode: 1,
      stdout: "",
      stderr: "boom",
    });
    assert.match(out, /\(exit 1\)/);
    assert.match(out, /--- stderr ---\nboom/);
  });
});

describe("runJhipster", () => {
  let tmp: TempDir;
  before(async () => {
    tmp = await makeTempDir();
  });
  after(async () => {
    await tmp.cleanup();
  });

  it("returns a friendly error when the jhipster binary is missing", async () => {
    const restore = await withEmptyPath();
    try {
      await assert.rejects(
        () => runJhipster({ cwd: tmp.path, args: ["info"] }),
        /jhipster.*CLI not found on PATH/i,
      );
    } finally {
      restore.restore();
    }
  });

  it("spawns the jhipster binary and captures stdout / exit code", async () => {
    const fake: FakeJhipster = await installFakeJhipster();
    try {
      const result = await runJhipster({ cwd: tmp.path, args: ["info", "--quiet"] });
      // macOS resolves /var/folders/... to /private/var/folders/... via realpath
      const canonicalCwd = await realpath(tmp.path);
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /\[fake-jhipster\]/);
      assert.match(result.stdout, /"args":\["info","--quiet"\]/);
      // JSON.stringify so Windows backslashes match their escaped form in the fake's JSON output
      assert.ok(
        result.stdout.includes(`"cwd":${JSON.stringify(canonicalCwd)}`),
        `expected stdout to include canonical cwd ${canonicalCwd}, got: ${result.stdout}`,
      );
      assert.equal(result.command, "jhipster info --quiet");
    } finally {
      fake.restorePath();
      await fake.cleanup();
    }
  });

  it("fails at once when the generator prompts, instead of waiting for an answer", async () => {
    const fake = await installFakeJhipster();
    try {
      const started = Date.now();
      const result = await runJhipster({
        cwd: tmp.path,
        args: ["languages"],
        env: { FAKE_JHIPSTER_PROMPT: "Would you like to enable internationalization support?" },
        timeoutMs: 10_000,
      });
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /force closed the prompt/);
      assert.match(result.stderr, /asked an interactive question/);
      assert.ok(Date.now() - started < 5_000, "runJhipster waited for an answer to the prompt");
    } finally {
      fake.restorePath();
      await fake.cleanup();
    }
  });

  it("keeps a multi-byte character that arrives split across chunks", async () => {
    const fake = await installFakeJhipster();
    try {
      const result = await runJhipster({
        cwd: tmp.path,
        args: ["info"],
        env: { FAKE_JHIPSTER_SPLIT_UTF8: "1" },
      });
      assert.equal(result.stdout, "█\n");
      assert.equal(result.stderr, "█\n");
    } finally {
      fake.restorePath();
      await fake.cleanup();
    }
  });

  it("stops the generator and says so when stderr overflows the buffer", async () => {
    const fake = await installFakeJhipster();
    try {
      const started = Date.now();
      const result = await runJhipster({
        cwd: tmp.path,
        args: ["info"],
        env: { FAKE_JHIPSTER_STDERR_FLOOD: "1" },
        maxBufferBytes: 16 * 1024,
        timeoutMs: 20_000,
      });
      assert.match(result.stderr, /process terminated/);
      assert.ok(Date.now() - started < 10_000, "the flooding generator was left running");
    } finally {
      fake.restorePath();
      await fake.cleanup();
    }
  });

  it("propagates a non-zero exit code and captures stderr", async () => {
    const fake = await installFakeJhipster();
    try {
      const result = await runJhipster({
        cwd: tmp.path,
        args: ["jdl", "bad.jdl"],
        env: { FAKE_JHIPSTER_EXIT: "2", FAKE_JHIPSTER_STDERR: "parse error\n" },
      });
      assert.equal(result.exitCode, 2);
      assert.match(result.stderr, /parse error/);
    } finally {
      fake.restorePath();
      await fake.cleanup();
    }
  });

  it("refuses --help and --version unless asked to allow them, since they generate nothing", async () => {
    await assert.rejects(runJhipster({ cwd: tmpdir(), args: ["ci-cd", "--help"] }), /--help only prints JHipster's usage/);
    await assert.rejects(runJhipster({ cwd: tmpdir(), args: ["jdl", "app.jdl", "-h"] }), /leave it out of extraArgs/);
    await assert.rejects(runJhipster({ cwd: tmpdir(), args: ["ci-cd", "--version"] }), /--version only prints JHipster's version/);
    await assert.rejects(runJhipster({ cwd: tmpdir(), args: ["jdl", "app.jdl", "-V"] }), /-V only prints/);
  });

  it("refuses --version in JHIPSTER_MCP_DEFAULT_ARGS", async () => {
    process.env.JHIPSTER_MCP_DEFAULT_ARGS = "--skip-install --version";
    resetConfigForTest();
    try {
      await assert.rejects(runJhipster({ cwd: tmpdir(), args: ["ci-cd"] }), /leave it out of JHIPSTER_MCP_DEFAULT_ARGS/);
    } finally {
      delete process.env.JHIPSTER_MCP_DEFAULT_ARGS;
      resetConfigForTest();
    }
  });
});

describe("formatRunResult", () => {
  const banner = "        ██╗ ██╗   ██╗ ████████╗\n   ╚═════╝  ╚═╝   ╚═╝\nWelcome to JHipster\n";
  const files = Array.from({ length: 300 }, (_, i) => `   create src/main/java/File${i}.java`).join("\n");

  it("leaves out the banner, per-file lines and stack frames, and saves the full output", async () => {
    const text = formatRunResult({
      command: "jhipster jdl app.jdl",
      exitCode: 1,
      stdout: `${banner}${files}\n   conflict src/main/webapp/app/app.ts\nCongratulations, JHipster execution is complete!\n`,
      stderr: "ERROR! Found an invalid token 'packageFolder'\nError: boom\n    at parse (file:///x.js:1:1)\n    at run (file:///y.js:2:2)\n",
    });
    assert.doesNotMatch(text, /██|create src\/main\/java\/File1\.java|at parse/);
    assert.match(text, /Welcome to JHipster/);
    assert.match(text, /conflict src\/main\/webapp\/app\/app\.ts/);
    assert.match(text, /ERROR! Found an invalid token 'packageFolder'/);
    assert.ok(text.length < 1000, `expected a short result, got ${text.length} chars`);
    const log = /Full output: (\S+)/.exec(text)?.[1];
    assert.ok(log, "expected the path of the full output");
    const full = await readFile(log!, "utf8");
    assert.match(full, /create src\/main\/java\/File299\.java/);
    assert.match(full, /at run \(file:\/\/\/y\.js:2:2\)/);
    await rm(log!);
  });

  it("keeps the first and last lines of long output", () => {
    const stdout = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const { text, condensed } = condenseOutput(stdout);
    assert.equal(condensed, true);
    assert.match(text, /^line 0\n/);
    assert.match(text, /… 150 lines omitted …/);
    assert.match(text, /line 199$/);
  });

  it("returns short output as is, without a log file", () => {
    const text = formatRunResult({ command: "jhipster info", exitCode: 0, stdout: "first line\nsecond line\n", stderr: "" });
    assert.match(text, /first line\nsecond line/);
    assert.doesNotMatch(text, /Full output/);
  });
  it("says the output was condensed when a single file or stack line is left out", () => {
    assert.deepEqual(condenseOutput("Error: boom\n    at foo (x.js:1:1)\n"), { text: "Error: boom", condensed: true });
    assert.equal(condenseOutput(" force .yo-rc.json\n").condensed, true);
  });

  it("doesn't call output condensed when only blank lines collapse", () => {
    assert.deepEqual(condenseOutput("first\n\n\n\nsecond\n"), { text: "first\n\nsecond", condensed: false });
  });

  it("keeps all of a report's output when condensing is off", () => {
    const stdout = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const text = formatRunResult({ command: "jhipster info", exitCode: 0, stdout, stderr: "" }, { condense: false });
    assert.match(text, /line 100\n/);
    assert.doesNotMatch(text, /omitted|Full output/);
  });

  it("lists warnings once, at most 10, and doesn't count file paths as warnings", () => {
    const warnings = Array.from({ length: 12 }, (_, i) => `WARNING! problem ${i}`).join("\n");
    const text = formatRunResult({
      command: "jhipster jdl app.jdl",
      exitCode: 0,
      stdout: "   create src/main/java/org/x/domain/Warning.java\n",
      stderr: `${warnings}\n`,
    });
    assert.match(text, /^Succeeded \(exit 0\)\. 1 file change: 1 create\. 12 warnings:\n- WARNING! problem 0\n/);
    assert.match(text, /- WARNING! problem 9\n- and 2 more\n/);
    assert.doesNotMatch(text, /- create/);
    assert.equal(text.match(/WARNING! problem 0/g)?.length, 1, "a warning in the header isn't repeated below");
    assert.match(text, /--- stderr ---\nWARNING! problem 10\nWARNING! problem 11/);
  });

  it("saves the full output where only this user can read it, and keeps the newest 20 logs", async () => {
    const run = { command: "jhipster jdl app.jdl", exitCode: 0, stdout: "   create a.txt\n", stderr: "" };
    const paths = Array.from({ length: 21 }, () => /Full output: (\S+)/.exec(formatRunResult(run))![1]!);
    assert.equal(new Set(paths).size, 21, "each run gets its own log");
    assert.equal((await stat(paths[20]!)).mode & 0o777, 0o600);
    assert.equal((await stat(fullOutputLogDir()!)).mode & 0o777, 0o700);
    await assert.rejects(stat(paths[0]!), { code: "ENOENT" });
    await stat(paths[1]!);
  });

  it("still returns the result when the full output can't be saved", async (t) => {
    if (process.getuid?.() === 0) return t.skip("root can write anywhere");
    const run = { command: "jhipster jdl app.jdl", exitCode: 0, stdout: "   create a.txt\n", stderr: "" };
    formatRunResult(run);
    const dir = fullOutputLogDir()!;
    await chmod(dir, 0o500);
    try {
      const text = formatRunResult(run);
      assert.match(text, /^Succeeded \(exit 0\)\. 1 file change: 1 create\./);
      assert.match(text, /The full output couldn't be saved to a log file \(EACCES/);
    } finally {
      await chmod(dir, 0o700);
    }
  });

  after(async () => {
    const dir = fullOutputLogDir();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
});
