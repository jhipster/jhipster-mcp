import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { access, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerCreateAppFromJdl } from "../../src/tools/createAppFromJdl.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

describe("create_app_from_jdl tool", () => {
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
