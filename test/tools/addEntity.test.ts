import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { registerAddEntity } from "../../src/tools/addEntity.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

describe("add_entity tool", () => {
  it("writes a JDL snippet and applies it", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerAddEntity);
    try {
      const res = await client.callTool({
        name: "add_entity",
        arguments: {
          workingDirectory: tmp.path,
          name: "Product",
          fields: [
            { name: "name", type: "String", validations: ["required"] },
            { name: "price", type: "BigDecimal", validations: ["min(0)"] },
          ],
          options: { paginate: "pagination" },
        },
      });
      const text = getText(res as never);
      assert.match(text, /entity Product \{/);
      assert.match(text, /name String required/);
      assert.match(text, /price BigDecimal min\(0\)/);
      assert.match(text, /paginate Product with pagination/);
      assert.match(text, /"args":\["jdl","\.jhipster-mcp-[0-9a-f]{8}\.jdl","--force","--skip-git"\]/);
      assert.deepEqual(await readdir(tmp.path), [], "the JDL file is removed after the run");
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("surfaces validation errors from the JDL builder", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerAddEntity);
    try {
      // calling with a lowercase entity name should surface a tool error,
      // not crash the server. The MCP server catches handler throws and
      // returns them as an isError result.
      const res = (await client.callTool({
        name: "add_entity",
        arguments: {
          workingDirectory: tmp.path,
          name: "product",
          fields: [],
        },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /Invalid entity name/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });
  it("removes its JDL file when the run fails", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXIT = "1";
    const { client, close } = await createMcpPair(registerAddEntity);
    try {
      const res = await client.callTool({
        name: "add_entity",
        arguments: { workingDirectory: tmp.path, name: "Product", fields: [{ name: "name", type: "String" }] },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      // The run was given a hidden JDL file, so one was written, and it's gone
      assert.match(getText(res as never), /"args":\["jdl","\.jhipster-mcp-\w+\.jdl"/);
      assert.deepEqual(await readdir(tmp.path), []);
    } finally {
      delete process.env.FAKE_JHIPSTER_EXIT;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("still returns the run's result when removing its JDL file fails", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_JDL_TO_DIR = "1";
    const { client, close } = await createMcpPair(registerAddEntity);
    try {
      const res = await client.callTool({
        name: "add_entity",
        arguments: { workingDirectory: tmp.path, name: "Product", fields: [{ name: "name", type: "String" }] },
      });
      assert.notEqual((res as { isError?: boolean }).isError, true, getText(res as never));
      assert.match(getText(res as never), /\(exit 0\)/);
    } finally {
      delete process.env.FAKE_JHIPSTER_JDL_TO_DIR;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });
});
