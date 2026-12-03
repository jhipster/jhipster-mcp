import { describe, it } from "node:test";
import assert from "node:assert/strict";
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
});
