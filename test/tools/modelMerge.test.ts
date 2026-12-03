import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerAddRelationship } from "../../src/tools/addRelationship.js";
import { registerSetOption } from "../../src/tools/setOption.js";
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
  delete process.env.FAKE_JHIPSTER_ECHO_JDL;
});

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
});
