import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerImportJdl } from "../../src/tools/importJdl.js";
import { registerCreateAppFromJdl } from "../../src/tools/createAppFromJdl.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir, type TempDir } from "../helpers/tmpdir.js";

type CallResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };

const JDL = "entity Foo { bar String }";

/** A temp dir holding `project/` (the workingDirectory) and nothing else. */
async function withProject(fn: (ctx: { tmp: TempDir; project: string; call: (args: Record<string, unknown>) => Promise<CallResult> }) => Promise<void>): Promise<void> {
  const tmp = await makeTempDir();
  const fake = await installFakeJhipster();
  const { client, close } = await createMcpPair(registerImportJdl);
  try {
    const project = path.join(tmp.path, "project");
    await mkdir(project);
    const call = async (args: Record<string, unknown>) =>
      (await client.callTool({
        name: "import_jdl",
        arguments: { workingDirectory: project, jdl: JDL, ...args },
      })) as CallResult;
    await fn({ tmp, project, call });
  } finally {
    await close();
    fake.restorePath();
    await fake.cleanup();
    await tmp.cleanup();
  }
}

/** The args the fake jhipster was called with, from its stdout line. */
function fakeArgs(text: string): string[] {
  const m = text.match(/\[fake-jhipster\] (\{.*\})/);
  assert.ok(m, `fake jhipster did not run:\n${text}`);
  return (JSON.parse(m[1]!) as { args: string[] }).args;
}

describe("jdlFilename", () => {
  for (const [filename, rel] of [
    ["model.jh", "model.jh"],
    ["App.JDL", "App.JDL"],
    ["./changes.jdl", "changes.jdl"],
    ["jdl/changes.jdl", path.join("jdl", "changes.jdl")],
    ["my model.jdl", "my model.jdl"],
  ] as const) {
    it(`accepts ${filename}`, async () => {
      await withProject(async ({ project, call }) => {
        await mkdir(path.join(project, "jdl"));
        const res = await call({ jdlFilename: filename });
        const text = getText(res);
        assert.equal(res.isError ?? false, false, text);
        assert.equal(await readFile(path.join(project, rel), "utf8"), JDL);
        assert.equal(fakeArgs(text)[1], rel);
      });
    });
  }

  for (const [filename, reason] of [
    ["../escaped.jdl", /inside/],
    ["jdl/../../escaped.jdl", /inside/],
    [".yo-rc.json", /\.jdl or \.jh/],
    ["model.txt", /\.jdl or \.jh/],
    ["--help.jdl", /can't start with "-"/],
  ] as const) {
    it(`refuses ${filename}`, async () => {
      await withProject(async ({ tmp, project, call }) => {
        await writeFile(path.join(project, ".yo-rc.json"), "{}");
        const res = await call({ jdlFilename: filename });
        assert.equal(res.isError, true);
        assert.match(getText(res), reason);
        assert.doesNotMatch(getText(res), /fake-jhipster/);
        assert.deepEqual(await readdir(tmp.path), ["project"]);
        assert.equal(await readFile(path.join(project, ".yo-rc.json"), "utf8"), "{}");
      });
    });
  }

  it("refuses an absolute path outside the project", async () => {
    await withProject(async ({ tmp, call }) => {
      const res = await call({ jdlFilename: path.join(tmp.path, "escaped.jdl") });
      assert.equal(res.isError, true);
      assert.match(getText(res), /inside/);
      assert.deepEqual(await readdir(tmp.path), ["project"]);
    });
  });

  it("refuses to write through a symlinked JDL file", async () => {
    await withProject(async ({ tmp, project, call }) => {
      const outside = path.join(tmp.path, "outside.jdl");
      await writeFile(outside, "original");
      await symlink(outside, path.join(project, "changes.jdl"));
      const res = await call({ jdlFilename: "changes.jdl" });
      assert.equal(res.isError, true);
      assert.match(getText(res), /isn't a regular file/);
      assert.equal(await readFile(outside, "utf8"), "original");
    });
  });

  it("refuses to write through a symlinked folder", async () => {
    await withProject(async ({ tmp, project, call }) => {
      const outside = path.join(tmp.path, "outside");
      await mkdir(outside);
      await symlink(outside, path.join(project, "jdl"));
      const res = await call({ jdlFilename: "jdl/changes.jdl" });
      assert.equal(res.isError, true);
      assert.match(getText(res), /resolves outside the project/);
      assert.deepEqual(await readdir(outside), []);
    });
  });

  it("reports a missing folder clearly", async () => {
    await withProject(async ({ call }) => {
      const res = await call({ jdlFilename: "missing/changes.jdl" });
      assert.equal(res.isError, true);
      assert.match(getText(res), /doesn't exist/);
    });
  });

  it("points the rollback command at the project, not the JDL's folder", async () => {
    await withProject(async ({ project, call }) => {
      await mkdir(path.join(project, "jdl"));
      const res = await call({ jdlFilename: "jdl/changes.jdl", backup: true });
      const text = getText(res);
      assert.equal(res.isError ?? false, false, text);
      const backup = text.match(/Backup taken before this run: (\S+)/)![1]!;
      try {
        assert.ok(text.includes(`find '${project}/.' ! -name . -prune`) && text.includes(`-exec cp -Rp {} '${project}'/`), text);
      } finally {
        await rm(backup, { recursive: true, force: true });
      }
    });
  });

  it("create_app_from_jdl writes a nested JDL filename into a new subfolder", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const target = path.join(await realpath(tmp.path), "new-app");
      const res = (await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: target, jdl: "application { config { baseName app } }", jdlFilename: "jdl/app.jdl" },
      })) as CallResult;
      assert.equal(res.isError, false, getText(res));
      assert.equal(await readFile(path.join(target, "jdl", "app.jdl"), "utf8"), "application { config { baseName app } }");
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("create_app_from_jdl rejects a bad name before creating the directory", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const target = path.join(await realpath(tmp.path), "new-app");
      const res = (await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: target, jdl: "application { config { baseName app } }", jdlFilename: "../app.jdl" },
      })) as CallResult;
      assert.equal(res.isError, true);
      assert.match(getText(res), /inside/);
      assert.deepEqual(await readdir(tmp.path), []);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });
});
