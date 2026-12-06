import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { access, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerCreateAppFromJdl } from "../../src/tools/createAppFromJdl.js";
import { fullOutputLogDir } from "../../src/jhipster.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

describe("create_app_from_jdl tool", () => {
  after(async () => {
    const dir = fullOutputLogDir();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("writes the JDL into an empty dir and invokes jhipster jdl", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: {
          workingDirectory: tmp.path,
          jdl: "application { config { baseName demo } }",
          jdlFilename: "app.jdl",
        },
      });
      const text = getText(res as never);
      assert.equal((res as { isError?: boolean }).isError ?? false, false);
      assert.match(text, /\[fake-jhipster\]/);
      assert.match(text, /"args":\["jdl","app\.jdl","--force","--skip-git"\]/);

      const written = await readFile(path.join(tmp.path, "app.jdl"), "utf8");
      assert.equal(written, "application { config { baseName demo } }");
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("refuses a folder that holds the user's own JDL file and leaves it alone", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const mine = "application { config { baseName mine } }";
      await writeFile(path.join(tmp.path, "app.jdl"), mine);
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "application { config { baseName demo } }" },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(getText(res as never), /directory not empty \(app\.jdl\)/);
      assert.equal(await readFile(path.join(tmp.path, "app.jdl"), "utf8"), mine);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("previews with dryRun without creating the directory", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const target = path.join(tmp.path, "not-yet");
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: target, jdl: "application { config { baseName demo } }", dryRun: true },
      });
      assert.equal((res as { isError?: boolean }).isError ?? false, false);
      await assert.rejects(access(target), /ENOENT/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("fails when workingDirectory is a file, even on a dry run", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const file = path.join(tmp.path, "not-a-dir");
      await writeFile(file, "x");
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: file, jdl: "application { config { baseName demo } }", dryRun: true },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(getText(res as never), /ENOTDIR/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("removes its JDL file when a create fails, so a retry in the same folder works", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      process.env.FAKE_JHIPSTER_EXIT = "1";
      const failed = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "application { config { packageFolder org/x } }" },
      });
      assert.equal((failed as { isError?: boolean }).isError, true);
      assert.match(getText(failed as never), /Removed app\.jdl, the only file this run left, so you can retry in the same folder\./);
      assert.deepEqual(await readdir(tmp.path), []);

      delete process.env.FAKE_JHIPSTER_EXIT;
      const retry = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "application { config { baseName demo } }" },
      });
      assert.equal((retry as { isError?: boolean }).isError ?? false, false, getText(retry as never));
      assert.equal(await readFile(path.join(tmp.path, "app.jdl"), "utf8"), "application { config { baseName demo } }");
    } finally {
      delete process.env.FAKE_JHIPSTER_EXIT;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("keeps its JDL file when a failed create left other files", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXIT = "1";
    process.env.FAKE_JHIPSTER_WRITE = JSON.stringify([[".yo-rc.json", "{}"]]);
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "application { config { baseName demo } }" },
      });
      assert.doesNotMatch(getText(res as never), /Removed app\.jdl/);
      assert.deepEqual((await readdir(tmp.path)).sort(), [".yo-rc.json", "app.jdl"]);
    } finally {
      delete process.env.FAKE_JHIPSTER_EXIT;
      delete process.env.FAKE_JHIPSTER_WRITE;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("starts a dry run's result with the dry-run note", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_FILELINES = "   create src/A.java";
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "application { config { baseName demo } }", dryRun: true },
      });
      assert.match(getText(res as never), /^Dry run — generated in an isolated copy and discarded; your project was not modified\..*\n\nSucceeded \(exit 0\)\. 1 file change: 1 create\./);
    } finally {
      delete process.env.FAKE_JHIPSTER_FILELINES;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("explains a config key JDL doesn't have", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXIT = "1";
    process.env.FAKE_JHIPSTER_STDERR = "ERROR! MismatchedTokenException: Found an invalid token 'packageFolder', at line: 4 and column: 5.";
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: {
          workingDirectory: tmp.path,
          jdl: "application {\n  config {\n    baseName blog\n    packageFolder org/jhipster/blog\n  }\n}",
        },
      });
      assert.match(getText(res as never), /"packageFolder" isn't a JDL application config option\. JHipster derives it from packageName/);
    } finally {
      delete process.env.FAKE_JHIPSTER_EXIT;
      delete process.env.FAKE_JHIPSTER_STDERR;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("starts with the outcome and warnings, and notes when a warning's advice doesn't work", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_FILELINES = "   create src/A.java|   create src/B.java";
    process.env.FAKE_JHIPSTER_STDERR =
      "WARNING! The paginate option is deprecated, please use pagination instead.\n" +
      "WARNING! Ignoring 'Preferences' definitions as it is using a built-in Entity 'user': 'otherEntityRelationshipName' is set with value 'undefined' at relationship 'user' but no back-reference was found\n";
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "application { config { baseName demo } }" },
      });
      const text = getText(res as never);
      assert.match(text, /^Succeeded \(exit 0\)\. 2 file changes: 2 create\. 2 warnings:\n- WARNING! The paginate option is deprecated, please use pagination instead\. \(Try pagination\. If the JDL parser rejects it/);
      assert.match(text, /no back-reference was found \(Nothing to fix: JHipster only skips adding a back-reference/);
    } finally {
      delete process.env.FAKE_JHIPSTER_FILELINES;
      delete process.env.FAKE_JHIPSTER_STDERR;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("refuses a relative workingDirectory", async () => {
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: "relative-app", jdl: "application { config { baseName demo } }" },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(getText(res as never), /must be an absolute path/);
      await assert.rejects(access(path.resolve("relative-app")), /ENOENT/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
    }
  });

  it("refuses to scaffold into a non-empty directory", async () => {
    const tmp = await makeTempDir();
    await writeFile(path.join(tmp.path, "existing.txt"), "hi");
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = (await client.callTool({
        name: "create_app_from_jdl",
        arguments: {
          workingDirectory: tmp.path,
          jdl: "application { config { baseName demo } }",
        },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /not empty/i);
      assert.match(getText(res), /existing\.txt/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("forwards extra args after the standard flags", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: {
          workingDirectory: tmp.path,
          jdl: "application { config { baseName demo } }",
          extraArgs: ["--skip-install"],
        },
      });
      const text = getText(res as never);
      assert.match(
        text,
        /"args":\["jdl","app\.jdl","--force","--skip-git","--skip-install"\]/,
      );
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("refuses --help in extraArgs before writing the JDL", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = (await client.callTool({
        name: "create_app_from_jdl",
        arguments: {
          workingDirectory: tmp.path,
          jdl: "application { config { baseName demo } }",
          extraArgs: ["--help"],
        },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /--help only prints JHipster's usage/);
      assert.deepEqual(await readdir(tmp.path), [], "nothing should be written, so a retry isn't refused as non-empty");
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("refuses a bad config value before creating the directory or asking for config", async () => {
    const tmp = await makeTempDir();
    const target = path.join(tmp.path, "app");
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      const res = (await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: target, jdl: "application { config { baseName demo clientFramework react18 } }" },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /clientFramework react18 isn't a value JHipster accepts/);
      await assert.rejects(access(target), /ENOENT/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("warns instead of refusing a config value when a blueprint is in use", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      for (const args of [
        { jdl: "application { config { baseName demo clientFramework svelte } }", blueprints: ["generator-jhipster-svelte"] },
        { jdl: "application { config { baseName demo blueprints [generator-jhipster-svelte] clientFramework svelte } }" },
      ]) {
        const dir = path.join(tmp.path, String(args.blueprints?.length ?? 0));
        const res = (await client.callTool({
          name: "create_app_from_jdl",
          arguments: { workingDirectory: dir, dryRun: true, ...args },
        })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
        assert.equal(res.isError ?? false, false);
        assert.match(getText(res), /^Warning: clientFramework svelte isn't a value JHipster accepts\..*blueprint is in use/);
      }
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });
});
