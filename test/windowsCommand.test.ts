import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { exportJdlIsolated, regenerateProjectIsolated, runJdlIsolated } from "../src/apply.js";
import { resolveWindowsCommand, runJhipster } from "../src/jhipster.js";
import { resetConfigForTest } from "../src/config.js";
import { installFakeJhipster, type FakeJhipster } from "./helpers/fakeJhipster.js";
import { makeTempDir, type TempDir } from "./helpers/tmpdir.js";

// Command lookup and cmd.exe argument passing only happen on Windows; POSIX spawns the bare name as before.
const skip = process.platform !== "win32" && "Windows-only";
const nodeDir = path.dirname(process.execPath);

/** A harmless stand-in for a file someone put in the project: it only records that it ran, in a marker file. */
async function plant(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const marker = path.join(dir, `${name}-ran.txt`);
  await writeFile(path.join(dir, `${name}.cmd`), `@echo ran> "${marker}"\r\n`, "utf8");
  return marker;
}

/** The 8.3 short form of an existing path, as cmd.exe reports it (the same path when the volume has short names off). */
function shortName(p: string): string {
  return spawnSync(process.env.ComSpec!, [`/d /s /c "for %I in ("${p}") do @echo %~sI"`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  }).stdout.trim();
}

/**
 * Make a file or folder symlink, which needs Developer Mode or an elevated shell on Windows. Without them the test is
 * skipped locally; on CI (GitHub's Windows runners are elevated) a missing privilege fails it, so the coverage can't
 * quietly vanish there.
 */
async function symlinkOrSkip(t: TestContext, target: string, link: string, type: "file" | "dir"): Promise<boolean> {
  try {
    await symlink(target, link, type);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM" || process.env.CI) throw err;
    t.skip("creating a symlink needs Developer Mode or an elevated shell");
    return false;
  }
}

/** Parse the `[fake-jhipster] {...}` line the fake prints. */
function fakePayload(stdout: string): { cwd: string; args: string[] } {
  const line = stdout.split("\n").find((l) => l.startsWith("[fake-jhipster] {"));
  assert.ok(line, `the fake jhipster didn't run, stdout: ${stdout}`);
  return JSON.parse(line.slice("[fake-jhipster] ".length));
}

describe("Windows command lookup", { skip }, () => {
  let project: TempDir;
  let outside: TempDir;
  let fake: FakeJhipster;
  let savedPath: string | undefined;
  let savedNoCwd: string | undefined;
  beforeEach(async () => {
    project = await makeTempDir();
    outside = await makeTempDir();
    fake = await installFakeJhipster();
    savedPath = process.env.PATH;
    // Some hosts (agent shells, for one) already set this; clear it so cmd.exe searches cwd as it does by default
    savedNoCwd = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
  });
  afterEach(async () => {
    process.env.PATH = savedPath;
    if (savedNoCwd !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = savedNoCwd;
    fake.restorePath();
    await fake.cleanup();
    // Links go first, so removing a folder never reaches through one
    await outside.cleanup();
    await project.cleanup();
  });

  /** Plant a jhipster.cmd and a node.cmd in the project's bin folder; return their markers. */
  async function plantBin(): Promise<string[]> {
    const bin = path.join(project.path, "bin");
    return [await plant(bin, "jhipster"), await plant(bin, "node")];
  }

  /** Run `jhipster info` and check the fake on PATH ran and no planted file did. */
  async function assertFakeRuns(cwd: string, markers: string[], label: string): Promise<void> {
    const result = await runJhipster({ cwd, args: ["info"] });
    assert.deepEqual(fakePayload(result.stdout).args, ["info"], label);
    for (const m of markers) assert.equal(existsSync(m), false, `${m} was written (${label})`);
  }

  it("skips a PATH entry that reaches the working directory by its 8.3 short name, or the other way round", async (t) => {
    const long = realpathSync.native(project.path);
    const short = shortName(long);
    if (short.toLowerCase() === long.toLowerCase()) {
      // GitHub's Windows runners have short names on (TEMP is under RUNNER~1), so there this means the fixture broke
      assert.ok(!process.env.CI, `no 8.3 short name for ${long}`);
      return t.skip("8.3 short names are off on this volume");
    }
    const markers = await plantBin();
    for (const [cwd, entry] of <[string, string][]>[
      [long, path.join(short, "bin")],
      [short, path.join(long, "bin")],
    ]) {
      process.env.PATH = [entry, fake.binDir, nodeDir].join(";");
      await assertFakeRuns(cwd, markers, `cwd ${cwd}, PATH entry ${entry}`);
    }
  });

  it("skips PATH entries that name the working directory in a device-path or trailing-dot form", async () => {
    const long = realpathSync.native(project.path);
    const markers = await plantBin();
    for (const entry of [`\\\\?\\${long}\\bin`, `\\\\.\\${long}\\bin`, `${long}.\\bin`, `${long}\\bin.`, `${long} \\bin`]) {
      process.env.PATH = [entry, fake.binDir, nodeDir].join(";");
      await assertFakeRuns(project.path, markers, `PATH entry ${entry}`);
    }
  });

  it("skips a PATH entry outside the working directory that is a junction into it", async () => {
    const markers = await plantBin();
    const link = path.join(outside.path, "bin-link");
    await symlink(path.join(project.path, "bin"), link, "junction");
    process.env.PATH = [link, fake.binDir, nodeDir].join(";");
    await assertFakeRuns(project.path, markers, `PATH entry ${link}`);
  });

  it("checks PATH against the resolved working directory when it's given through a junction", async () => {
    const markers = await plantBin();
    const alias = path.join(outside.path, "alias");
    await symlink(project.path, alias, "junction");
    process.env.PATH = [path.join(project.path, "bin"), fake.binDir, nodeDir].join(";");
    await assertFakeRuns(alias, markers, `cwd ${alias}`);
  });

  it("skips a PATH entry inside the working directory that is a junction to a folder outside it", async () => {
    const elsewhere = path.join(outside.path, "elsewhere");
    const marker = await plant(elsewhere, "jhipster");
    const link = path.join(project.path, "tools");
    await symlink(elsewhere, link, "junction");
    process.env.PATH = [link, fake.binDir, nodeDir].join(";");
    await assertFakeRuns(project.path, [marker], `PATH entry ${link}`);
  });

  it("skips a PATH entry outside the working directory that is a folder symlink into it", async (t) => {
    const markers = await plantBin();
    const link = path.join(outside.path, "bin-symlink");
    if (!(await symlinkOrSkip(t, path.join(project.path, "bin"), link, "dir"))) return;
    process.env.PATH = [link, fake.binDir, nodeDir].join(";");
    await assertFakeRuns(project.path, markers, `PATH entry ${link}`);
  });

  it("skips a jhipster.cmd on PATH that is a symlink to a file in the working directory", async (t) => {
    const marker = await plant(project.path, "planted");
    const bin = path.join(outside.path, "bin");
    await mkdir(bin);
    if (!(await symlinkOrSkip(t, path.join(project.path, "planted.cmd"), path.join(bin, "jhipster.cmd"), "file"))) return;
    process.env.PATH = [bin, fake.binDir, nodeDir].join(";");
    await assertFakeRuns(project.path, [marker], `PATH entry ${bin}`);
  });

  it("skips PATH entries inside the project when running in a temp copy of it (previews, export, upgrade)", async () => {
    // npm puts the project's own node_modules\.bin on PATH when the host starts the server from inside the project
    const bin = path.join(project.path, "node_modules", ".bin");
    const markers = [await plant(bin, "jhipster"), await plant(bin, "node"), await plant(bin, "npx")];
    await writeFile(path.join(fake.binDir, "npx.cmd"), `@node "%~dp0jhipster" %*\r\n`, "utf8");
    process.env.PATH = [bin, fake.binDir, nodeDir].join(";");
    const preview = await runJdlIsolated({ jdl: "application {}\n", contextDir: project.path });
    assert.equal(fakePayload(preview.stdout).args[0], "jdl");
    const exported = await exportJdlIsolated(project.path);
    assert.equal(fakePayload(exported.result.stdout).args[0], "export-jdl");
    const regen = await regenerateProjectIsolated({ contextDir: project.path, generatorVersion: "9.4.0" });
    await rm(regen.dir, { recursive: true, force: true });
    assert.equal(fakePayload(regen.exportResult.stdout).args[0], "-y");
    for (const m of markers) assert.equal(existsSync(m), false, `${m} was written`);
  });

  it("drops PATH entries that don't resolve", async () => {
    const gone = path.join(outside.path, "gone");
    await mkdir(gone);
    await symlink(gone, path.join(outside.path, "dangling"), "junction");
    await rm(gone, { recursive: true });
    const unresolved = [path.join(outside.path, "missing"), path.join(outside.path, "dangling")];
    process.env.PATH = [...unresolved, fake.binDir, nodeDir].join(";");
    await assertFakeRuns(project.path, [], "unresolved entries first");
    process.env.PATH = unresolved.join(";");
    await assert.rejects(() => runJhipster({ cwd: project.path, args: ["info"] }), /jhipster.*CLI not found on PATH/);
  });

  it("runs the jhipster on PATH, not a jhipster.cmd in the working directory", async () => {
    const marker = await plant(project.path, "jhipster");
    const result = await runJhipster({ cwd: project.path, args: ["info"] });
    assert.deepEqual(fakePayload(result.stdout).args, ["info"]);
    assert.equal(existsSync(marker), false, "the jhipster.cmd in the working directory ran");
    assert.equal(result.command, "jhipster info");
  });

  it("reports jhipster as missing rather than running one found only in the working directory", async () => {
    const marker = await plant(project.path, "jhipster");
    process.env.PATH = nodeDir;
    await assert.rejects(() => runJhipster({ cwd: project.path, args: ["info"] }), /jhipster.*CLI not found on PATH/);
    assert.equal(existsSync(marker), false, "the jhipster.cmd in the working directory ran");
  });

  it("ignores empty, relative and drive-relative PATH entries, and accepts a quoted full path", async () => {
    const markers = [
      await plant(project.path, "jhipster"),
      await plant(path.join(project.path, "relbin"), "jhipster"),
    ];
    process.env.PATH = ["", ".", "relbin", ".\\relbin", "C:relbin", `"${fake.binDir}"`, nodeDir].join(";");
    const result = await runJhipster({ cwd: project.path, args: ["info"] });
    assert.deepEqual(fakePayload(result.stdout).args, ["info"]);
    for (const m of markers) assert.equal(existsSync(m), false, `${m} was written`);
  });

  it("skips PATH entries that are the working directory or inside it", async () => {
    const markers = [
      await plant(project.path, "jhipster"),
      await plant(path.join(project.path, "node_modules", ".bin"), "jhipster"),
    ];
    const inside = path.join(project.path, "node_modules", ".bin");
    process.env.PATH = [project.path, `${project.path}\\`, inside.toUpperCase(), fake.binDir, nodeDir].join(";");
    const result = await runJhipster({ cwd: project.path, args: ["info"] });
    assert.deepEqual(fakePayload(result.stdout).args, ["info"]);
    for (const m of markers) assert.equal(existsSync(m), false, `${m} was written`);
  });

  it("runs the npx on PATH for a pinned version, not an npx.cmd in the working directory", async () => {
    const marker = await plant(project.path, "npx");
    // A fake npx that prints the arguments it was given, the way the fake jhipster does
    await writeFile(path.join(fake.binDir, "npx.cmd"), `@node "%~dp0jhipster" %*\r\n`, "utf8");
    const result = await runJhipster({ cwd: project.path, args: ["info"], generatorVersion: "9.4.0" });
    assert.deepEqual(fakePayload(result.stdout).args, ["-y", "-p", "generator-jhipster@9.4.0", "jhipster", "info"]);
    assert.equal(existsSync(marker), false, "the npx.cmd in the working directory ran");
    assert.equal(result.command, "npx -y -p generator-jhipster@9.4.0 jhipster info");
  });

  it("stops a .cmd shim's bare `node` from running a node.cmd in the working directory", async () => {
    // The fake's jhipster.cmd runs `node` by name, like npm's global shim does when node.exe isn't beside it
    const marker = await plant(project.path, "node");
    const result = await runJhipster({ cwd: project.path, args: ["info"] });
    assert.deepEqual(fakePayload(result.stdout).args, ["info"]);
    assert.equal(existsSync(marker), false, "the node.cmd in the working directory ran");
  });

  it("doesn't hand the child PATH entries that point into the working directory", async () => {
    const markers = [await plant(project.path, "node"), await plant(path.join(project.path, "relbin"), "node")];
    for (const entry of [".", "relbin", path.join(project.path, "relbin")]) {
      process.env.PATH = [entry, fake.binDir, nodeDir].join(";");
      const result = await runJhipster({ cwd: project.path, args: ["info"] });
      assert.deepEqual(fakePayload(result.stdout).args, ["info"], `PATH entry ${entry}`);
      for (const m of markers) assert.equal(existsSync(m), false, `${m} was written with PATH entry ${entry}`);
    }
  });

  it("refuses to run a .cmd when ComSpec isn't the full path of a file outside the working directory", async () => {
    const saved = process.env.ComSpec;
    const marker = await plant(project.path, "cmd");
    await writeFile(path.join(project.path, "cmd.exe"), ""); // never run: an empty file isn't a program
    const alias = path.join(outside.path, "alias");
    await symlink(project.path, alias, "junction");
    const bad = [
      "cmd.exe",
      path.join(project.path, "cmd.exe"),
      path.join(alias, "cmd.exe"),
      path.join(outside.path, "missing", "cmd.exe"),
    ];
    try {
      for (const comSpec of bad) {
        process.env.ComSpec = comSpec;
        await assert.rejects(() => runJhipster({ cwd: project.path, args: ["info"] }), /ComSpec/, comSpec);
      }
    } finally {
      process.env.ComSpec = saved;
    }
    assert.equal(existsSync(marker), false);
  });

  it("passes arguments through the .cmd shim exactly as given", async () => {
    resetConfigForTest();
    const args = [
      "jdl",
      ".jhipster-mcp-0a1b2c3d.jdl",
      "--force",
      "--blueprints=vuejs,kotlin",
      "--base-name=my-app_1",
      "--jwt-secret-key=abc+/=",
      "generator-jhipster@9.4.0",
      "--server-port:8080",
      "C:\\Program Files (x86)\\Tom & Jerry\\app.jdl",
      "with space",
      "trailing\\",
      "100%",
      "%FAKE_JHIPSTER_VAR%",
      "!FAKE_JHIPSTER_VAR!",
      "caret^and;semi",
      "",
    ];
    const result = await runJhipster({ cwd: project.path, args, env: { FAKE_JHIPSTER_VAR: "expanded" } });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(fakePayload(result.stdout).args, args);
  });

  it("refuses an argument with a line break or NUL before running anything", async () => {
    for (const bad of ["two\nlines", "two\rlines", "nul\0char"]) {
      await assert.rejects(() => runJhipster({ cwd: project.path, args: ["info", bad] }), /line break or NUL/);
    }
  });
});

describe("resolveWindowsCommand", { skip }, () => {
  let dir: TempDir;
  // Built from the resolved temp folder: the lookup returns resolved paths, and CI's TEMP may be an 8.3 short name
  let base: string;
  let cwd: string;
  beforeEach(async () => {
    dir = await makeTempDir();
    base = realpathSync.native(dir.path);
    cwd = path.join(base, "project");
    await mkdir(cwd);
  });
  afterEach(async () => {
    await dir.cleanup();
  });

  it("only returns .com, .exe, .bat and .cmd files listed in PATHEXT", async () => {
    const bin = path.join(base, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "jhipster"), "");
    await writeFile(path.join(bin, "jhipster.js"), "");
    await mkdir(path.join(bin, "jhipster.exe")); // a folder, not a program
    assert.equal(resolveWindowsCommand("jhipster", cwd, { PATH: bin, PATHEXT: ".JS;.EXE;.CMD" }), undefined);
    await writeFile(path.join(bin, "jhipster.cmd"), "");
    assert.equal(resolveWindowsCommand("jhipster", cwd, { Path: bin, PATHEXT: ".JS;.EXE;.CMD" }), path.join(bin, "jhipster.cmd"));
    assert.equal(resolveWindowsCommand("jhipster", cwd, { PATH: bin, PATHEXT: ".JS;.EXE" }), undefined);
    // Without PATHEXT, the Windows default applies
    assert.equal(resolveWindowsCommand("jhipster", cwd, { PATH: bin }), path.join(bin, "jhipster.cmd"));
  });

  it("follows PATH order and PATHEXT order", async () => {
    const [a, b] = [path.join(base, "a"), path.join(base, "b")];
    await mkdir(a);
    await mkdir(b);
    await writeFile(path.join(a, "npx.cmd"), "");
    await writeFile(path.join(b, "npx.exe"), "");
    await writeFile(path.join(a, "npx.bat"), "");
    assert.equal(resolveWindowsCommand("npx", cwd, { PATH: `${a};${b}`, PATHEXT: ".EXE;.BAT;.CMD" }), path.join(a, "npx.bat"));
    assert.equal(resolveWindowsCommand("npx", cwd, { PATH: `${b};${a}`, PATHEXT: ".CMD;.EXE" }), path.join(b, "npx.exe"));
  });

  it("doesn't treat a sibling folder that shares the working directory's name prefix as inside it", async () => {
    const sibling = path.join(base, "project-tools");
    await mkdir(sibling);
    await writeFile(path.join(sibling, "jhipster.cmd"), "");
    assert.equal(resolveWindowsCommand("jhipster", cwd, { PATH: sibling }), path.join(sibling, "jhipster.cmd"));
    assert.equal(resolveWindowsCommand("jhipster", sibling, { PATH: sibling }), undefined);
  });

  it("returns the PATH entry resolved, when it's an alias of a folder outside the working directory", async () => {
    const bin = path.join(base, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "jhipster.cmd"), "");
    const link = path.join(base, "bin-link");
    await symlink(bin, link, "junction");
    // Like nvm-windows' C:\Program Files\nodejs: a legitimate alias still works, and the checked folder is the one used
    assert.equal(resolveWindowsCommand("jhipster", cwd, { PATH: link }), path.join(bin, "jhipster.cmd"));
  });

  it("refuses a working directory it can't resolve", () => {
    assert.throws(() => resolveWindowsCommand("jhipster", path.join(base, "missing"), { PATH: base }), /Can't resolve the working directory/);
  });
});
