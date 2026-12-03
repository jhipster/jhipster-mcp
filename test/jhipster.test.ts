import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import { readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { assertDirectoryExists, condenseOutput, formatRunResult, runJhipster } from "../src/jhipster.js";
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
    assert.match(out, /^\$ jhipster info/);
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
      assert.ok(
        result.stdout.includes(`"cwd":"${canonicalCwd}"`),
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
      assert.match(result.stderr, /prompt closed/);
      assert.ok(Date.now() - started < 5_000, "runJhipster waited for an answer to the prompt");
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
});

describe("runJhipster", () => {
  it("refuses --help unless asked to allow it, since it generates nothing", async () => {
    await assert.rejects(runJhipster({ cwd: tmpdir(), args: ["ci-cd", "--help"] }), /--help only prints JHipster's usage/);
    await assert.rejects(runJhipster({ cwd: tmpdir(), args: ["jdl", "app.jdl", "-h"] }), /leave it out of extraArgs/);
  });
});
