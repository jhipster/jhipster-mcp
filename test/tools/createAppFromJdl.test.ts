import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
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

  it("retries in a folder that only holds the JDL file a failed run left", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerCreateAppFromJdl);
    try {
      await writeFile(path.join(tmp.path, "app.jdl"), "application { config { packageFolder org/x } }");
      const res = await client.callTool({
        name: "create_app_from_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "application { config { baseName demo } }" },
      });
      assert.equal((res as { isError?: boolean }).isError ?? false, false, getText(res as never));
      assert.equal(await readFile(path.join(tmp.path, "app.jdl"), "utf8"), "application { config { baseName demo } }");
    } finally {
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
      assert.match(text, /^Succeeded \(exit 0\)\. 2 file changes: 2 create\. 2 warnings:\n- WARNING! The paginate option is deprecated, please use pagination instead\. \(Keep paginate/);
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
});
