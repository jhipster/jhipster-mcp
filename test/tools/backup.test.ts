import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, readdir, rm, access, constants, chmod, lstat, utimes } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import type { StructuredRunResult } from "../../src/result.js";
import { registerImportJdl } from "../../src/tools/importJdl.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster, withEmptyPath } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

/** Seed a fake JHipster project: a config file, a source file, and a heavy dir that must be excluded. */
async function seedProject(dir: string): Promise<void> {
  await writeFile(path.join(dir, ".yo-rc.json"), JSON.stringify({ "generator-jhipster": {} }), "utf8");
  await mkdir(path.join(dir, "src", "main"), { recursive: true });
  await writeFile(path.join(dir, "src", "main", "App.java"), "class App {}", "utf8");
  await mkdir(path.join(dir, "node_modules", "junk"), { recursive: true });
  await writeFile(path.join(dir, "node_modules", "junk", "index.js"), "// huge", "utf8");
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Every entry under `dir` (and `dir` itself as "."), with its mode, whole-second mtime and file content. */
async function snapshot(dir: string): Promise<Record<string, { mode: number; mtime: number; content?: string }>> {
  const out: Record<string, { mode: number; mtime: number; content?: string }> = {};
  const walk = async (rel: string): Promise<void> => {
    const abs = path.join(dir, rel);
    const st = await lstat(abs);
    const entry: { mode: number; mtime: number; content?: string } = { mode: st.mode, mtime: Math.floor(st.mtimeMs / 1000) };
    if (st.isFile()) entry.content = await readFile(abs, "utf8");
    out[rel || "."] = entry;
    if (st.isDirectory()) {
      for (const name of await readdir(abs)) await walk(rel ? path.join(rel, name) : name);
    }
  };
  await walk("");
  return out;
}

describe("safe-apply backup", () => {
  it("snapshots the project before a --force apply and surfaces the path + rollback note", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerImportJdl);
    let backupPath: string | undefined;
    try {
      await seedProject(tmp.path);
      const res = (await client.callTool({
        name: "import_jdl",
        arguments: {
          workingDirectory: tmp.path,
          jdl: "entity Foo { bar String }",
          backup: true,
        },
      })) as { isError?: boolean; structuredContent?: StructuredRunResult; content: unknown };

      const sc = res.structuredContent!;
      backupPath = sc.backupPath;
      assert.ok(backupPath, "expected a backupPath in structuredContent");
      assert.match(backupPath!, /jhipster-mcp-backup-/);

      // The backup is a faithful copy minus the excluded heavy dir.
      assert.ok(await exists(path.join(backupPath!, ".yo-rc.json")), "backup should contain .yo-rc.json");
      assert.equal(
        await readFile(path.join(backupPath!, "src", "main", "App.java"), "utf8"),
        "class App {}",
      );
      assert.equal(
        await exists(path.join(backupPath!, "node_modules")),
        false,
        "node_modules must be excluded from the backup",
      );

      // The JDL file written by this run is NOT in the (pristine) backup.
      assert.deepEqual((await readdir(backupPath!)).filter((f) => f.endsWith(".jdl")), []);

      const text = getText(res as never);
      assert.match(text, /Backup taken before this run/);
      assert.match(text, /To roll back/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
      if (backupPath) await rm(backupPath, { recursive: true, force: true });
    }
  });

  it("prints a rollback command that restores the project exactly and removes files the run added", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerImportJdl);
    // Shell metacharacters in the path must stay literal when the command is pasted.
    const project = path.join(tmp.path, "it's $HOME `id` shop");
    let backupPath: string | undefined;
    try {
      await mkdir(project);
      await seedProject(project);
      await chmod(project, 0o755);
      await writeFile(path.join(project, "mvnw"), "#!/bin/sh\n", { mode: 0o755 });
      await writeFile(path.join(project, ".env"), "SECRET=1", { mode: 0o600 });
      await writeFile(path.join(project, "shared.txt"), "shared", "utf8");
      await chmod(path.join(project, "shared.txt"), 0o664);
      await mkdir(path.join(project, "jdl"));
      await writeFile(path.join(project, "jdl", "old.jdl"), "entity Old", "utf8");
      await chmod(path.join(project, "jdl"), 0o750);
      const old = new Date("2020-01-01T00:00:00Z");
      await utimes(path.join(project, "src", "main", "App.java"), old, old);
      const before = await snapshot(project);

      process.env.FAKE_JHIPSTER_WRITE = JSON.stringify([
        // Same size as the original, so a size + mtime check would miss it.
        ["src/main/App.java", "class Abc {}"],
        ["src/main/Added.java", "class Added {}"],
        ["node_modules/junk/index.js", "// regenerated"],
      ]);
      const res = (await client.callTool({
        name: "import_jdl",
        // A nested jdlFilename must not change which folder the rollback targets.
        arguments: { workingDirectory: project, jdl: "entity Foo { bar String }", jdlFilename: "jdl/changes.jdl", backup: true },
      })) as { structuredContent?: StructuredRunResult; content: unknown };
      backupPath = res.structuredContent?.backupPath;
      await chmod(path.join(project, ".env"), 0o644);

      const text = getText(res as never);
      const command = text.split("\n").find((l) => l.trim().startsWith("find "))?.trim();
      assert.ok(command, `expected a find rollback command in:\n${text}`);
      assert.doesNotMatch(command!, /rsync/);
      execFileSync("/bin/sh", ["-c", command!]);

      const after = await snapshot(project);
      delete after["node_modules/junk/index.js"];
      delete before["node_modules/junk/index.js"];
      // Adding and removing entries touches the project folder's mtime; its mode must not change.
      after["."]!.mtime = before["."]!.mtime;
      assert.deepEqual(after, before);
      assert.equal(await readFile(path.join(project, "node_modules", "junk", "index.js"), "utf8"), "// regenerated", "node_modules isn't in the backup, so it's left alone");
      assert.equal(await exists(backupPath!), false, "the rollback removes the backup");
    } finally {
      delete process.env.FAKE_JHIPSTER_WRITE;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
      if (backupPath) await rm(backupPath, { recursive: true, force: true });
    }
  });

  it("names the backup in the error when the run fails to start", async () => {
    const tmp = await makeTempDir();
    const { client, close } = await createMcpPair(registerImportJdl);
    const empty = await withEmptyPath();
    let backupPath: string | undefined;
    try {
      await seedProject(tmp.path);
      const res = (await client.callTool({
        name: "import_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "entity Foo { bar String }", backup: true },
      })) as { isError?: boolean; content: unknown };
      const text = getText(res as never);
      assert.equal(res.isError, true);
      assert.match(text, /jhipster` CLI not found/);
      backupPath = text.match(/Backup taken before this run: (\S+)/)?.[1];
      assert.ok(backupPath, `expected the backup path in:\n${text}`);
      assert.ok(await exists(path.join(backupPath!, ".yo-rc.json")));
      assert.match(text, /To roll back/);
    } finally {
      empty.restore();
      await close();
      await tmp.cleanup();
      if (backupPath) await rm(backupPath, { recursive: true, force: true });
    }
  });

  it("does not back up on a dry run", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerImportJdl);
    try {
      await seedProject(tmp.path);
      const res = (await client.callTool({
        name: "import_jdl",
        arguments: {
          workingDirectory: tmp.path,
          jdl: "entity Foo {}",
          backup: true,
          dryRun: true,
        },
      })) as { structuredContent?: StructuredRunResult };
      assert.equal(res.structuredContent!.backupPath, undefined);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("does not back up when backup is not requested", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerImportJdl);
    try {
      await seedProject(tmp.path);
      const res = (await client.callTool({
        name: "import_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "entity Foo {}" },
      })) as { structuredContent?: StructuredRunResult };
      assert.equal(res.structuredContent!.backupPath, undefined);
      // The JDL ran from a hidden file that's gone afterwards
      const remaining = await readdir(tmp.path);
      assert.ok(!remaining.some((f) => f.endsWith(".jdl")), remaining.join(", "));
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("refuses --version in extraArgs before taking a backup or writing the JDL", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerImportJdl);
    const backups = async () => (await readdir(tmpdir())).filter((e) => e.startsWith("jhipster-mcp-backup-")).sort();
    try {
      await seedProject(tmp.path);
      const before = await backups();
      const res = (await client.callTool({
        name: "import_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "entity Foo { bar String }", backup: true, extraArgs: ["--version"] },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /--version only prints JHipster's version/);
      assert.deepEqual(await backups(), before, "no backup should be taken");
      assert.equal(await exists(path.join(tmp.path, "changes.jdl")), false, "the JDL must not be written");
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });
});
