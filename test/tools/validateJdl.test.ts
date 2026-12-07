import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerValidateJdl } from "../../src/tools/validateJdl.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

describe("validate_jdl tool", () => {
  it("fails fast on structurally invalid JDL without spawning jhipster", async () => {
    // No fake jhipster installed on PATH — if the tool tried to spawn it would
    // error differently. The local lint must catch this first.
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      const res = (await client.callTool({
        name: "validate_jdl",
        arguments: { jdl: "entity Broken {" },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /Invalid JDL/);
      assert.match(getText(res), /unclosed/);
    } finally {
      await close();
    }
  });

  it("validates in an isolated temp dir and reports success", async () => {
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      const res = await client.callTool({
        name: "validate_jdl",
        arguments: { jdl: "application { config { baseName demo } }" },
      });
      const text = getText(res as never);
      assert.equal((res as { isError?: boolean }).isError ?? false, false);
      assert.match(text, /JDL is valid/);
      assert.match(text, /--skip-install/);
      assert.match(text, /jhipster-mcp-preview-/, "should run in an isolated preview temp dir");
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
    }
  });

  it("reports failure and surfaces output when jhipster exits non-zero", async () => {
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXIT = "1";
    process.env.FAKE_JHIPSTER_STDERR = "JDL parse error near 'foo'\n";
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      const res = (await client.callTool({
        name: "validate_jdl",
        arguments: { jdl: "application { config { baseName demo } }" },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /validation failed/);
      assert.match(getText(res), /JDL parse error/);
    } finally {
      delete process.env.FAKE_JHIPSTER_EXIT;
      delete process.env.FAKE_JHIPSTER_STDERR;
      await close();
      fake.restorePath();
      await fake.cleanup();
    }
  });

  it("validates against a provided workingDirectory and leaves no JDL file behind", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      await writeFile(path.join(tmp.path, ".yo-rc.json"), "{}");
      const res = await client.callTool({
        name: "validate_jdl",
        arguments: {
          jdl: "entity Product { name String }",
          workingDirectory: tmp.path,
        },
      });
      assert.equal((res as { isError?: boolean }).isError ?? false, false);
      // the throwaway __validate__.jdl must be cleaned up
      const remaining = await readdir(tmp.path);
      assert.ok(
        !remaining.includes("__validate__.jdl"),
        `expected no leftover JDL, found: ${remaining.join(", ")}`,
      );
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("errors when the provided workingDirectory does not exist", async () => {
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      const res = (await client.callTool({
        name: "validate_jdl",
        arguments: {
          jdl: "entity Product { name String }",
          workingDirectory: "/no/such/dir/xyz123",
        },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError, true);
      assert.match(getText(res), /does not exist/);
    } finally {
      await close();
    }
  });
  it("explains an invalid token that's a key in the JDL's config", async () => {
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXIT = "1";
    process.env.FAKE_JHIPSTER_STDERR = "ERROR! Found an invalid token 'packageFolder', at line: 1 and column: 40.\n";
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      const res = await client.callTool({
        name: "validate_jdl",
        arguments: { jdl: "application { config { baseName demo packageFolder org/x } }" },
      });
      assert.match(getText(res as never), /"packageFolder" isn't a JDL application config option\. JHipster derives it from packageName/);
    } finally {
      delete process.env.FAKE_JHIPSTER_EXIT;
      delete process.env.FAKE_JHIPSTER_STDERR;
      await close();
      fake.restorePath();
      await fake.cleanup();
    }
  });

  it("warns about a config value instead of refusing it when the JDL declares a blueprint", async () => {
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      const res = (await client.callTool({
        name: "validate_jdl",
        arguments: { jdl: "application { config { baseName a blueprints [generator-jhipster-svelte] clientFramework svelte } }" },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      assert.equal(res.isError ?? false, false);
      assert.match(getText(res), /^Warning: clientFramework svelte isn't a value JHipster accepts\..*A declared blueprint may accept it\.\n\nJDL is valid/s);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
    }
  });
});

describe("validate_jdl with entity-only JDL", () => {
  const ENTITY = "entity Points {\n  date LocalDate required\n}";

  async function validate(args: Record<string, unknown>): Promise<string> {
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_ECHO_JDL = "1";
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      const res = await client.callTool({ name: "validate_jdl", arguments: args });
      const line = /\[fake-jhipster\] jdl=(".*")/.exec(getText(res as never))?.[1];
      assert.ok(line, getText(res as never));
      return JSON.parse(line!) as string;
    } finally {
      delete process.env.FAKE_JHIPSTER_ECHO_JDL;
      await close();
      fake.restorePath();
      await fake.cleanup();
    }
  }

  it("checks it inside a throwaway application when there's no project", async () => {
    const jdl = await validate({ jdl: ENTITY });
    assert.match(jdl, /^application \{\n  config \{\n    baseName preview\n  \}\n  entities \*\n\}/);
    assert.match(jdl, /entity Points \{/);
  });

  it("checks it against the project's entities when given a project", async () => {
    const tmp = await makeTempDir();
    try {
      await writeFile(path.join(tmp.path, ".yo-rc.json"), JSON.stringify({ "generator-jhipster": { baseName: "health" } }));
      await mkdir(path.join(tmp.path, ".jhipster"));
      await writeFile(path.join(tmp.path, ".jhipster", "Weight.json"), "{}");
      process.env.FAKE_JHIPSTER_EXPORT_JDL = "application {\n  config {\n    baseName health\n  }\n}\n\nentity Weight {\n  weight Double\n}\n";
      const jdl = await validate({
        jdl: "relationship ManyToOne {\n  Weight{user(login)} to User with builtInEntity\n}",
        workingDirectory: tmp.path,
      });
      assert.doesNotMatch(jdl, /application \{/);
      assert.match(jdl, /entity Weight \{/);
      assert.match(jdl, /Weight\{user\(login\)\} to User/);
    } finally {
      delete process.env.FAKE_JHIPSTER_EXPORT_JDL;
      await tmp.cleanup();
    }
  });

  it("refuses entity-only JDL with a folder that isn't a JHipster project", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      const res = await client.callTool({
        name: "validate_jdl",
        arguments: { jdl: "entity Invoice { total BigDecimal }", workingDirectory: tmp.path },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(getText(res as never), /No \.yo-rc\.json in .*, so it isn't a JHipster project/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("names the project entities it merged in", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = "entity Points {\n  date LocalDate\n}\n";
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      await writeFile(path.join(tmp.path, ".yo-rc.json"), "{}");
      await mkdir(path.join(tmp.path, ".jhipster"));
      await writeFile(path.join(tmp.path, ".jhipster", "Points.json"), "{}");
      const res = await client.callTool({
        name: "validate_jdl",
        arguments: { jdl: "relationship ManyToOne {\n  Points{user(login)} to User with builtInEntity\n}", workingDirectory: tmp.path },
      });
      assert.match(getText(res as never), /Included the project's existing entities \(Points\)/);
    } finally {
      delete process.env.FAKE_JHIPSTER_EXPORT_JDL;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("validates without the project's entities, and says so, when they can't be exported", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_FAIL_ON = "export-jdl";
    const { client, close } = await createMcpPair(registerValidateJdl);
    try {
      await writeFile(path.join(tmp.path, ".yo-rc.json"), "{}");
      await mkdir(path.join(tmp.path, ".jhipster"));
      await writeFile(path.join(tmp.path, ".jhipster", "Points.json"), "{}");
      const res = await client.callTool({
        name: "validate_jdl",
        arguments: { jdl: "entity Tag { name String }", workingDirectory: tmp.path },
      });
      assert.notEqual((res as { isError?: boolean }).isError, true, getText(res as never));
      assert.match(getText(res as never), /Validated without the project's existing entities/);
    } finally {
      delete process.env.FAKE_JHIPSTER_FAIL_ON;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });
});
