import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { registerGenerateCiCd } from "../../src/tools/generateCiCd.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

describe("generate_ci_cd tool", () => {
  it("passes the pipeline as an argument, with --defaults to skip the integrations prompt", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerGenerateCiCd);
    try {
      await writeFile(path.join(tmp.path, ".yo-rc.json"), "{}", "utf8");
      const res = (await client.callTool({
        name: "generate_ci_cd",
        arguments: { workingDirectory: tmp.path, pipeline: "github" },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.notEqual(res.isError, true, getText(res));
      assert.match(getText(res), /"args":\["ci-cd","github","--force","--defaults"\]/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("refuses a directory that isn't a JHipster project, without running jhipster", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerGenerateCiCd);
    try {
      const res = (await client.callTool({
        name: "generate_ci_cd",
        arguments: { workingDirectory: tmp.path, pipeline: "github" },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /No \.yo-rc\.json/);
      assert.doesNotMatch(getText(res), /fake-jhipster/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("refuses an extraArgs entry that would add another pipeline", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerGenerateCiCd);
    try {
      await writeFile(path.join(tmp.path, ".yo-rc.json"), "{}", "utf8");
      const res = (await client.callTool({
        name: "generate_ci_cd",
        arguments: { workingDirectory: tmp.path, pipeline: "github", extraArgs: ["gitlab"] },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /"gitlab" isn't allowed/);
      assert.doesNotMatch(getText(res), /fake-jhipster/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });
});
