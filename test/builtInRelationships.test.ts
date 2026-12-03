import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { markBuiltInRelationships } from "../src/apply.js";
import { makeTempDir } from "./helpers/tmpdir.js";

async function entity(dir: string, name: string, relationships: object[]): Promise<void> {
  await writeFile(path.join(dir, ".jhipster", `${name}.json`), JSON.stringify({ name, relationships }));
}

async function relationships(dir: string, name: string): Promise<Array<Record<string, unknown>>> {
  return JSON.parse(await readFile(path.join(dir, ".jhipster", `${name}.json`), "utf8")).relationships;
}

describe("markBuiltInRelationships", () => {
  it("marks relationships to entities the project doesn't have as built in, and leaves the rest alone", async () => {
    const tmp = await makeTempDir();
    try {
      await mkdir(path.join(tmp.path, ".jhipster"));
      // What JHipster 7 wrote for 21-Points: a relationship to User without relationshipWithBuiltInEntity
      await entity(tmp.path, "Points", [
        { relationshipName: "user", otherEntityName: "user", otherEntityField: "login", relationshipType: "many-to-one" },
      ]);
      await entity(tmp.path, "Photo", [
        { relationshipName: "album", otherEntityName: "album", relationshipType: "many-to-one" },
        { relationshipName: "owner", otherEntityName: "user", relationshipType: "many-to-one", relationshipWithBuiltInEntity: true },
      ]);
      await entity(tmp.path, "Album", []);

      await markBuiltInRelationships(tmp.path);

      assert.equal((await relationships(tmp.path, "Points"))[0]!.relationshipWithBuiltInEntity, true);
      const photo = await relationships(tmp.path, "Photo");
      assert.equal(photo[0]!.relationshipWithBuiltInEntity, undefined);
      assert.equal(photo[1]!.relationshipWithBuiltInEntity, true);
    } finally {
      await tmp.cleanup();
    }
  });

  it("does nothing without a .jhipster folder", async () => {
    const tmp = await makeTempDir();
    try {
      await markBuiltInRelationships(tmp.path);
    } finally {
      await tmp.cleanup();
    }
  });
});
