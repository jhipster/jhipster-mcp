import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { registerImportJdl } from "../../src/tools/importJdl.js";
import { registerAddEntity } from "../../src/tools/addEntity.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

describe("dryRun flag", () => {
  it("import_jdl dryRun runs in an isolated dir and writes nothing into the project", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerImportJdl);
    try {
      const res = await client.callTool({
        name: "import_jdl",
        arguments: {
          workingDirectory: tmp.path,
          jdl: "entity Foo { bar String }",
          dryRun: true,
        },
      });
      const text = getText(res as never);
      assert.match(text, /Dry run/i);
      // generation runs in a throwaway preview dir, not the project; uses --skip-install
      assert.match(text, /"--skip-install"/);
      assert.match(text, /jhipster-mcp-preview-/, "should run in an isolated preview temp dir");
      assert.doesNotMatch(text, new RegExp(`"cwd":"[^"]*${tmp.path}"`));
      const remaining = await readdir(tmp.path);
      assert.equal(remaining.length, 0, `expected empty project dir, found: ${remaining.join(", ")}`);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("import_jdl without dryRun persists the JDL file into the project", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerImportJdl);
    try {
      await client.callTool({
        name: "import_jdl",
        arguments: {
          workingDirectory: tmp.path,
          jdl: "entity Foo { bar String }",
          jdlFilename: "changes.jdl",
        },
      });
      const remaining = await readdir(tmp.path);
      assert.ok(remaining.includes("changes.jdl"), `expected changes.jdl, found: ${remaining.join(", ")}`);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  it("add_entity dryRun previews without writing the entity JDL file", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerAddEntity);
    try {
      const res = await client.callTool({
        name: "add_entity",
        arguments: {
          workingDirectory: tmp.path,
          name: "Product",
          fields: [{ name: "name", type: "String" }],
          dryRun: true,
        },
      });
      const text = getText(res as never);
      assert.match(text, /Dry run/i);
      assert.match(text, /Validated JDL/);
      assert.match(text, /jhipster-mcp-preview-/, "should run in an isolated preview temp dir");
      const remaining = await readdir(tmp.path);
      assert.equal(remaining.length, 0, `expected empty dir, found: ${remaining.join(", ")}`);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });

  describe("copying the project", () => {
    async function seed(dir: string): Promise<void> {
      const files: Record<string, string> = {
        ".yo-rc.json": "{}",
        "pom.xml": "<project/>",
        "src/main/java/com/example/config/CacheConfiguration.java": "class CacheConfiguration {}",
        // A package that happens to be called build is source, not build output
        "src/main/java/com/example/build/Version.java": "class Version {}",
        "node_modules/a/index.js": "",
        "target/classes/App.class": "",
        ".angular/cache/x": "",
        "gateway/package.json": "{}",
        "gateway/node_modules/b/index.js": "",
        "gateway/dist/main.js": "",
        "gateway/src/app.ts": "",
      };
      for (const [rel, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        await writeFile(path.join(dir, rel), content);
      }
    }

    async function dryRun(dir: string, env: Record<string, string>): Promise<string> {
      const fake = await installFakeJhipster();
      Object.assign(process.env, env);
      const { client, close } = await createMcpPair(registerImportJdl);
      try {
        const res = await client.callTool({
          name: "import_jdl",
          arguments: { workingDirectory: dir, jdl: "entity Foo { bar String }", dryRun: true },
        });
        return getText(res as never);
      } finally {
        for (const key of Object.keys(env)) delete process.env[key];
        await close();
        fake.restorePath();
        await fake.cleanup();
      }
    }

    function copied(text: string): string[] {
      const m = /\[fake-jhipster\] files=(\[.*\])/.exec(text);
      assert.ok(m, text);
      return JSON.parse(m[1]!) as string[];
    }

    it("copies the app's files, without dependencies and build output at any depth", async () => {
      const tmp = await makeTempDir();
      try {
        await seed(tmp.path);
        const files = copied(await dryRun(tmp.path, { FAKE_JHIPSTER_LIST_CWD: "1" }));
        assert.ok(files.includes("src/main/java/com/example/config/CacheConfiguration.java"));
        assert.ok(files.includes("src/main/java/com/example/build/Version.java"));
        assert.ok(files.includes("gateway/src/app.ts"));
        for (const excluded of ["node_modules/", "target/", ".angular/", "gateway/node_modules/", "gateway/dist/"]) {
          assert.ok(!files.some((f) => f.startsWith(excluded)), `${excluded} was copied`);
        }
      } finally {
        await tmp.cleanup();
      }
    });

    it("doesn't write through a symlink into files outside the copy", async () => {
      const tmp = await makeTempDir();
      try {
        const project = path.join(tmp.path, "project");
        const shared = path.join(tmp.path, "shared", "i18n");
        await mkdir(shared, { recursive: true });
        await writeFile(path.join(shared, "global.json"), "{}");
        await seed(project);
        await mkdir(path.join(project, "src/main/webapp"), { recursive: true });
        await symlink("../../../../shared/i18n", path.join(project, "src/main/webapp/i18n"));
        await dryRun(project, { FAKE_JHIPSTER_WRITE: JSON.stringify([["src/main/webapp/i18n/global.json", "changed"]]) });
        assert.equal(await readFile(path.join(shared, "global.json"), "utf8"), "{}");
      } finally {
        await tmp.cleanup();
      }
    });

    it("copies a project whose folder is a symlink", async () => {
      const tmp = await makeTempDir();
      try {
        const real = path.join(tmp.path, "real");
        await seed(real);
        await symlink(real, path.join(tmp.path, "link"));
        const files = copied(await dryRun(path.join(tmp.path, "link"), { FAKE_JHIPSTER_LIST_CWD: "1" }));
        assert.ok(files.includes("src/main/java/com/example/config/CacheConfiguration.java"));
      } finally {
        await tmp.cleanup();
      }
    });

    it("reports a failed copy instead of previewing a partial project", async () => {
      const tmp = await makeTempDir();
      try {
        await seed(tmp.path);
        execFileSync("mkfifo", [path.join(tmp.path, "pipe")]);
        const text = await dryRun(tmp.path, {});
        assert.match(text, /Couldn't copy .* into a temp folder for the preview/);
        assert.doesNotMatch(text, /fake-jhipster/);
      } finally {
        await tmp.cleanup();
      }
    });
  });

  it("import_jdl refuses an empty jdlFilename", async () => {
    const tmp = await makeTempDir();
    const fake = await installFakeJhipster();
    const { client, close } = await createMcpPair(registerImportJdl);
    try {
      const res = await client.callTool({
        name: "import_jdl",
        arguments: { workingDirectory: tmp.path, jdl: "entity Foo { bar String }", jdlFilename: "" },
      });
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(getText(res as never), /jdlFilename/);
      assert.doesNotMatch(getText(res as never), /fake-jhipster/);
    } finally {
      await close();
      fake.restorePath();
      await fake.cleanup();
      await tmp.cleanup();
    }
  });
});
