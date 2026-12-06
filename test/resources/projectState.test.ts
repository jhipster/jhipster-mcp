import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile, symlink, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerProjectState } from "../../src/resources/projectState.js";
import { createMcpPair } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";

function firstText(result: { contents: Array<Record<string, unknown>> }): string {
  const c = result.contents[0]!;
  assert.ok("text" in c && typeof c.text === "string", "expected text content");
  return c.text as string;
}

async function makeProject(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "jhipster-mcp-resource-"));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function uri(name: "yo-rc" | "entities" | "jdl", dir: string): string {
  return `jhipster://project/${name}?dir=${encodeURIComponent(dir)}`;
}

describe("project-state resources", () => {
  it("lists the three resource templates", async () => {
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      const list = await client.listResourceTemplates();
      const templates = list.resourceTemplates.map((r) => r.uriTemplate);
      assert.ok(templates.includes("jhipster://project/yo-rc{?dir}"));
      assert.ok(templates.includes("jhipster://project/entities{?dir}"));
      assert.ok(templates.includes("jhipster://project/jdl{?dir}"));
    } finally {
      await close();
    }
  });

  it("returns .yo-rc.json content for a project", async () => {
    const { dir, cleanup } = await makeProject();
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      const config = { "generator-jhipster": { baseName: "myApp", applicationType: "monolith" } };
      await writeFile(path.join(dir, ".yo-rc.json"), JSON.stringify(config), "utf8");
      const result = await client.readResource({ uri: uri("yo-rc", dir) });
      const c = result.contents[0]!;
      assert.equal(c.mimeType, "application/json");
      assert.deepEqual(JSON.parse(firstText(result)), config);
    } finally {
      await close();
      await cleanup();
    }
  });

  it("fails with an error when .yo-rc.json is missing", async () => {
    const { dir, cleanup } = await makeProject();
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      await assert.rejects(client.readResource({ uri: uri("yo-rc", dir) }), /not a JHipster project/i);
    } finally {
      await close();
      await cleanup();
    }
  });

  it("aggregates .jhipster entity configs keyed by name", async () => {
    const { dir, cleanup } = await makeProject();
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      await writeFile(path.join(dir, ".yo-rc.json"), "{}", "utf8");
      await mkdir(path.join(dir, ".jhipster"));
      await writeFile(
        path.join(dir, ".jhipster", "Customer.json"),
        JSON.stringify({ name: "Customer", fields: [{ fieldName: "email" }] }),
        "utf8",
      );
      await writeFile(
        path.join(dir, ".jhipster", "Order.json"),
        JSON.stringify({ name: "Order", fields: [] }),
        "utf8",
      );
      const result = await client.readResource({ uri: uri("entities", dir) });
      const parsed = JSON.parse(firstText(result)) as { entities: Record<string, unknown> };
      assert.deepEqual(Object.keys(parsed.entities).sort(), ["Customer", "Order"]);
      assert.deepEqual((parsed.entities.Customer as { fields: unknown[] }).fields, [
        { fieldName: "email" },
      ]);
    } finally {
      await close();
      await cleanup();
    }
  });

  it("returns an empty entity map for a project with no entities", async () => {
    const { dir, cleanup } = await makeProject();
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      await writeFile(path.join(dir, ".yo-rc.json"), "{}", "utf8");
      const result = await client.readResource({ uri: uri("entities", dir) });
      const parsed = JSON.parse(firstText(result)) as { entities: Record<string, unknown> };
      assert.deepEqual(parsed.entities, {});
    } finally {
      await close();
      await cleanup();
    }
  });

  it("fails with an error for entities when .yo-rc.json is missing", async () => {
    const { dir, cleanup } = await makeProject();
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      await mkdir(path.join(dir, ".jhipster"));
      await assert.rejects(client.readResource({ uri: uri("entities", dir) }), /not a JHipster project/i);
    } finally {
      await close();
      await cleanup();
    }
  });

  it("fails with the export-jdl output when export-jdl produces no JDL", async () => {
    const { dir, cleanup } = await makeProject();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = "  \n";
    process.env.FAKE_JHIPSTER_EXIT = "1";
    process.env.FAKE_JHIPSTER_STDERR = "boom: bad entity config";
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      await writeFile(path.join(dir, ".yo-rc.json"), "{}", "utf8");
      await assert.rejects(
        client.readResource({ uri: uri("jdl", dir) }),
        (err: Error) => {
          assert.match(err.message, /export-jdl produced no JDL \(exit 1\)/);
          assert.match(err.message, /boom: bad entity config/);
          return true;
        },
      );
    } finally {
      delete process.env.FAKE_JHIPSTER_EXPORT_JDL;
      delete process.env.FAKE_JHIPSTER_EXIT;
      delete process.env.FAKE_JHIPSTER_STDERR;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await cleanup();
    }
  });

  it("fails with an error when there is nothing to export (no spawn)", async () => {
    const { dir, cleanup } = await makeProject();
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      await assert.rejects(client.readResource({ uri: uri("jdl", dir) }), /nothing to export/i);
    } finally {
      await close();
      await cleanup();
    }
  });

  it("exports the JDL of a JHipster project", async () => {
    const { dir, cleanup } = await makeProject();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerProjectState);
    const previous = process.env.FAKE_JHIPSTER_EXPORT_JDL;
    process.env.FAKE_JHIPSTER_EXPORT_JDL = "entity Weight {\n  weight Float\n}\n";
    try {
      await writeFile(path.join(dir, ".yo-rc.json"), JSON.stringify({ "generator-jhipster": {} }), "utf8");
      const result = await client.readResource({ uri: uri("jdl", dir) });
      assert.match(firstText(result), /entity Weight \{/);
    } finally {
      if (previous === undefined) delete process.env.FAKE_JHIPSTER_EXPORT_JDL;
      else process.env.FAKE_JHIPSTER_EXPORT_JDL = previous;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await cleanup();
    }
  });

  describe("on a project whose relationships to User predate relationshipWithBuiltInEntity", () => {
    // What JHipster 7 wrote for 21-Points
    const points = JSON.stringify({
      name: "Points",
      relationships: [{ relationshipName: "user", otherEntityName: "user", relationshipType: "many-to-one" }],
    });

    async function readJdl(dir: string): Promise<string> {
      const fake = await installFakeJhipster();
      const { client, close } = await createMcpPair(registerProjectState);
      // The fake exports the entity file it was given, so the test sees what export-jdl read
      process.env.FAKE_JHIPSTER_EXPORT_FROM = ".jhipster/Points.json";
      try {
        return firstText(await client.readResource({ uri: uri("jdl", dir) }));
      } finally {
        delete process.env.FAKE_JHIPSTER_EXPORT_FROM;
        await close();
        fake.restorePath();
        await fake.cleanup();
      }
    }

    it("marks them as built in for export-jdl without changing the project", async () => {
      const { dir, cleanup } = await makeProject();
      try {
        await writeFile(path.join(dir, ".yo-rc.json"), "{}", "utf8");
        await mkdir(path.join(dir, ".jhipster"));
        await writeFile(path.join(dir, ".jhipster", "Points.json"), points, "utf8");
        assert.match(await readJdl(dir), /"relationshipWithBuiltInEntity": true/);
        assert.equal(await readFile(path.join(dir, ".jhipster", "Points.json"), "utf8"), points);
      } finally {
        await cleanup();
      }
    });

    it("doesn't write through a symlinked .jhipster folder", async () => {
      const { dir, cleanup } = await makeProject();
      try {
        const shared = path.join(dir, "shared-entities");
        const app = path.join(dir, "app");
        await mkdir(shared);
        await mkdir(app);
        await writeFile(path.join(shared, "Points.json"), points, "utf8");
        await symlink(shared, path.join(app, ".jhipster"));
        await writeFile(path.join(app, ".yo-rc.json"), "{}", "utf8");
        assert.match(await readJdl(app), /"relationshipWithBuiltInEntity": true/);
        assert.equal(await readFile(path.join(shared, "Points.json"), "utf8"), points);
      } finally {
        await cleanup();
      }
    });

    it("still exports when the entity files are read-only", async () => {
      const { dir, cleanup } = await makeProject();
      const file = path.join(dir, ".jhipster", "Points.json");
      try {
        await writeFile(path.join(dir, ".yo-rc.json"), "{}", "utf8");
        await mkdir(path.join(dir, ".jhipster"));
        await writeFile(file, points, "utf8");
        await chmod(file, 0o444);
        assert.match(await readJdl(dir), /"relationshipWithBuiltInEntity": true/);
      } finally {
        await chmod(file, 0o644).catch(() => {});
        await cleanup();
      }
    });
  });

  it("rejects a relative dir parameter", async () => {
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      await assert.rejects(
        client.readResource({ uri: uri("yo-rc", "relative/path") }),
        /must be an absolute path/i,
      );
    } finally {
      await close();
    }
  });

  it("rejects a read with no dir parameter (no template match)", async () => {
    const { client, close } = await createMcpPair(registerProjectState);
    try {
      await assert.rejects(
        client.readResource({ uri: "jhipster://project/yo-rc" }),
        /not found/i,
      );
    } finally {
      await close();
    }
  });
});
