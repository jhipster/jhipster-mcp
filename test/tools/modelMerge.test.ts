import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerAddRelationship } from "../../src/tools/addRelationship.js";
import { registerSetOption } from "../../src/tools/setOption.js";
import { registerImportJdl } from "../../src/tools/importJdl.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

const EXPORTED = `application {
  config {
    baseName health
  }
  entities Points
}

@ChangelogDate("20261203062615")
entity Points {
  date LocalDate required
}

paginate Points with infinite-scroll
`;

async function project(dir: string): Promise<void> {
  await writeFile(path.join(dir, ".yo-rc.json"), JSON.stringify({ "generator-jhipster": { baseName: "health" } }));
  await mkdir(path.join(dir, ".jhipster"));
  await writeFile(path.join(dir, ".jhipster", "Points.json"), JSON.stringify({ name: "Points" }));
}

afterEach(() => {
  delete process.env.FAKE_JHIPSTER_EXPORT_JDL;
  delete process.env.FAKE_JHIPSTER_JSON_ONLY_WRITE;
  delete process.env.FAKE_JHIPSTER_FAIL_ON;
  delete process.env.FAKE_JHIPSTER_ECHO_JDL;
});

/** The args of each fake jhipster run, in order, with the hidden JDL file's name shown as <jdl>. */
function runs(text: string): string[][] {
  return [...text.matchAll(/\[fake-jhipster\] (\{.*\})/g)].map((m) =>
    (JSON.parse(m[1]!) as { args: string[] }).args.map((a) => (/^\.jhipster-mcp-\w+\.jdl$/.test(a) ? "<jdl>" : a)),
  );
}

/** The JDL the fake jhipster was given (FAKE_JHIPSTER_ECHO_JDL). */
function echoedJdl(text: string): string {
  const line = /\[fake-jhipster\] jdl=(".*")/.exec(text)?.[1];
  assert.ok(line, text);
  return JSON.parse(line!) as string;
}

describe("JDL for existing entities", () => {
  it("add_relationship includes the project's entities and marks User as built in", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = EXPORTED;
    process.env.FAKE_JHIPSTER_ECHO_JDL = "1";
    const { client, close } = await createMcpPair(registerAddRelationship);
    try {
      await project(tmp.path);
      const res = await client.callTool({
        name: "add_relationship",
        arguments: {
          workingDirectory: tmp.path,
          kind: "ManyToOne",
          from: { entity: "Points", field: "user", displayField: "login" },
          to: { entity: "User" },
        },
      });
      assert.equal((res as { isError?: boolean }).isError ?? false, false);
      const jdl = echoedJdl(getText(res as never));
      assert.match(jdl, /@ChangelogDate\("20261203062615"\)\nentity Points \{/);
      assert.match(jdl, /paginate Points with infinite-scroll/);
      assert.match(jdl, /Points\{user\(login\)\} to User with builtInEntity/);
      assert.doesNotMatch(jdl, /application \{/);
      assert.match(getText(res as never), /Included the project's existing entities \(Points\)/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("set_option declares the entity it applies to, so JHipster doesn't drop the option", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = EXPORTED;
    process.env.FAKE_JHIPSTER_ECHO_JDL = "1";
    const { client, close } = await createMcpPair(registerSetOption);
    try {
      await project(tmp.path);
      const res = await client.callTool({
        name: "set_option",
        arguments: { workingDirectory: tmp.path, option: "service", value: "serviceClass", entities: ["Points"] },
      });
      const jdl = echoedJdl(getText(res as never));
      assert.match(jdl, /entity Points \{/);
      assert.match(jdl, /service Points with serviceClass/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("reports an error when the project's entities can't be exported", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXIT = "1";
    process.env.FAKE_JHIPSTER_STDERR = "export failed";
    const { client, close } = await createMcpPair(registerSetOption);
    try {
      await project(tmp.path);
      const res = await client.callTool({
        name: "set_option",
        arguments: { workingDirectory: tmp.path, option: "service", value: "serviceClass", entities: ["Points"] },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(getText(res as never), /Couldn't read the project's entities with jhipster export-jdl \(exit 1\)/);
    } finally {
      delete process.env.FAKE_JHIPSTER_EXIT;
      delete process.env.FAKE_JHIPSTER_STDERR;
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("regenerates only the entities the change touches, and puts back the others' .jhipster files", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = `${EXPORTED}\nentity Weight {\n  weight Double\n}\n`;
    // jhipster jdl --json-only rewrites every entity the file declares
    process.env.FAKE_JHIPSTER_JSON_ONLY_WRITE = JSON.stringify([[".jhipster/Points.json", '{"name":"Points","applications":["*"]}']]);
    const { client, close } = await createMcpPair(registerSetOption);
    try {
      await project(tmp.path);
      await writeFile(path.join(tmp.path, ".jhipster", "Weight.json"), JSON.stringify({ name: "Weight" }));
      const res = await client.callTool({
        name: "set_option",
        arguments: { workingDirectory: tmp.path, option: "service", value: "serviceClass", entities: ["Weight"] },
      });
      assert.notEqual((res as { isError?: boolean }).isError, true, getText(res as never));
      assert.deepEqual(runs(getText(res as never)), [
        ["jdl", "<jdl>", "--force", "--skip-git", "--json-only"],
        ["entities", "Weight", "--force"],
      ]);
      assert.equal(await readFile(path.join(tmp.path, ".jhipster", "Points.json"), "utf8"), JSON.stringify({ name: "Points" }));
      assert.match(getText(res as never), /Regenerated only Weight\./);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("regenerates the same entities on a dry run", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = EXPORTED;
    const { client, close } = await createMcpPair(registerImportJdl);
    try {
      await project(tmp.path);
      const res = await client.callTool({
        name: "import_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "entity BloodPressure {\n  systolic Integer\n}", dryRun: true },
      });
      const args = runs(getText(res as never));
      assert.deepEqual(args.at(-1), ["entities", "BloodPressure", "--force", "--skip-install"]);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("doesn't merge the project's model into deployment-only JDL", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = EXPORTED;
    process.env.FAKE_JHIPSTER_ECHO_JDL = "1";
    const { client, close } = await createMcpPair(registerImportJdl);
    try {
      await project(tmp.path);
      const res = await client.callTool({
        name: "import_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "deployment {\n  deploymentType docker-compose\n}" },
      });
      assert.deepEqual(runs(getText(res as never)), [["jdl", "<jdl>", "--force", "--skip-git"]]);
      assert.doesNotMatch(echoedJdl(getText(res as never)), /entity Points/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("passes JDL it can't split to JHipster unmerged, so JHipster reports the error", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = EXPORTED;
    const { client, close } = await createMcpPair(registerImportJdl);
    try {
      await project(tmp.path);
      const res = await client.callTool({
        name: "import_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "entity Broken {\n  name String\n" },
      });
      assert.doesNotMatch(getText(res as never), /Unbalanced braces/);
      assert.deepEqual(runs(getText(res as never)), [["jdl", "<jdl>", "--force", "--skip-git"]]);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("says so when export-jdl writes no JDL", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = " ";
    const { client, close } = await createMcpPair(registerSetOption);
    try {
      await project(tmp.path);
      const res = await client.callTool({
        name: "set_option",
        arguments: { workingDirectory: tmp.path, option: "service", value: "serviceClass", entities: ["Points"] },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(getText(res as never), /export-jdl produced no JDL for/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("also regenerates the entities a touched entity references, which JHipster needs", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = `${EXPORTED}\nentity Weight {\n  weight Double\n}\n`;
    const { client, close } = await createMcpPair(registerSetOption);
    try {
      await project(tmp.path);
      const weight = { name: "Weight", relationships: [{ relationshipName: "points", otherEntityName: "points" }, { otherEntityName: "user" }] };
      await writeFile(path.join(tmp.path, ".jhipster", "Weight.json"), JSON.stringify(weight));
      const res = await client.callTool({
        name: "set_option",
        arguments: { workingDirectory: tmp.path, option: "service", value: "serviceClass", entities: ["Weight"] },
      });
      assert.deepEqual(runs(getText(res as never)).at(-1), ["entities", "Weight", "Points", "--force"]);
      assert.match(getText(res as never), /Regenerated only Weight, Points\./);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("puts .jhipster back as it was when regenerating fails", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = EXPORTED;
    process.env.FAKE_JHIPSTER_JSON_ONLY_WRITE = JSON.stringify([
      [".jhipster/Points.json", '{"name":"Points","service":"serviceClass"}'],
      [".jhipster/Meal.json", '{"name":"Meal"}'],
    ]);
    process.env.FAKE_JHIPSTER_FAIL_ON = "entities";
    const { client, close } = await createMcpPair(registerSetOption);
    try {
      await project(tmp.path);
      const res = await client.callTool({
        name: "set_option",
        arguments: { workingDirectory: tmp.path, option: "service", value: "serviceClass", entities: ["Points"] },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(getText(res as never), /\.jhipster\/ was put back as it was/);
      assert.equal(await readFile(path.join(tmp.path, ".jhipster", "Points.json"), "utf8"), JSON.stringify({ name: "Points" }));
      await assert.rejects(readFile(path.join(tmp.path, ".jhipster", "Meal.json")));
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("applies the whole JDL in one run when the project uses incremental changelogs", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = EXPORTED;
    const { client, close } = await createMcpPair(registerSetOption);
    try {
      await project(tmp.path);
      await writeFile(
        path.join(tmp.path, ".yo-rc.json"),
        JSON.stringify({ "generator-jhipster": { baseName: "health", incrementalChangelog: true } }),
      );
      const res = await client.callTool({
        name: "set_option",
        arguments: { workingDirectory: tmp.path, option: "service", value: "serviceClass", entities: ["Points"] },
      });
      assert.deepEqual(runs(getText(res as never)).at(-1), ["jdl", "<jdl>", "--force", "--skip-git"]);
      assert.match(getText(res as never), /incremental Liquibase changelogs/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("shows the merged JDL when JHipster rejects it, since the file is gone", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    process.env.FAKE_JHIPSTER_EXPORT_JDL = EXPORTED;
    process.env.FAKE_JHIPSTER_FAIL_ON = "jdl";
    const { client, close } = await createMcpPair(registerSetOption);
    try {
      await project(tmp.path);
      const res = await client.callTool({
        name: "set_option",
        arguments: { workingDirectory: tmp.path, option: "service", value: "serviceClass", entities: ["Points"] },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(getText(res as never), /The JDL JHipster ran, with the project's model merged in:\n\/\/ The project's current model[\s\S]*entity Points \{/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });
});
