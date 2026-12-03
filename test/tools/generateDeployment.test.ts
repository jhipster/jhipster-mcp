import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerGenerateDeployment } from "../../src/tools/generateDeployment.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

async function apps(parent: string, ...names: string[]): Promise<void> {
  for (const name of names) {
    await mkdir(path.join(parent, name));
    await writeFile(path.join(parent, name, ".yo-rc.json"), JSON.stringify({ "generator-jhipster": { baseName: name, applicationType: "microservice" } }));
  }
}

async function deploy(args: Record<string, unknown>) {
  const tmp = await makeTempDir();
  const fake = await installFakeJhipster();
  const { client, close } = await createMcpPair(registerGenerateDeployment);
  try {
    await apps(tmp.path, "store", "invoice");
    const dir = path.join(tmp.path, String(args.workingDirectory ?? "docker-compose"));
    const res = await client.callTool({ name: "generate_deployment", arguments: { ...args, workingDirectory: dir } });
    const yoRc = await readFile(path.join(dir, ".yo-rc.json"), "utf8").then((t) => JSON.parse(t)["generator-jhipster"], () => undefined);
    return { res, text: getText(res as never), yoRc, dir, tmp };
  } finally {
    await close();
    fake.restorePath();
    await fake.cleanup();
  }
}

describe("generate_deployment tool", () => {
  it("answers the deployment generator's questions in .yo-rc.json and runs it without prompts", async () => {
    const { res, text, yoRc, tmp } = await deploy({ deploymentType: "docker-compose", appsFolders: ["store", "invoice"], dockerRepositoryName: "myuser" });
    try {
      assert.equal((res as { isError?: boolean }).isError ?? false, false, text);
      assert.deepEqual(yoRc, {
        deploymentType: "docker-compose",
        appsFolders: ["store", "invoice"],
        directoryPath: "../",
        dockerRepositoryName: "myuser",
      });
      assert.match(text, /"args":\["docker-compose","--defaults","--force"\]/);
      assert.match(text, /deployment \{\n  deploymentType docker-compose\n  appsFolders \[store, invoice\]/);
    } finally {
      await tmp.cleanup();
    }
  });

  it("supports kubernetes options", async () => {
    const { text, yoRc, tmp } = await deploy({
      workingDirectory: "k8s",
      deploymentType: "kubernetes",
      appsFolders: ["store"],
      kubernetesNamespace: "jhipster",
      kubernetesServiceType: "LoadBalancer",
    });
    try {
      assert.equal(yoRc.kubernetesNamespace, "jhipster");
      assert.equal(yoRc.kubernetesServiceType, "LoadBalancer");
      assert.match(text, /"args":\["kubernetes","--defaults","--force"\]/);
    } finally {
      await tmp.cleanup();
    }
  });

  it("names app folders it can't find, without running JHipster", async () => {
    const { res, text, dir, tmp } = await deploy({ deploymentType: "docker-compose", appsFolders: ["store", "gateway"] });
    try {
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(text, /^Nothing was generated\. No JHipster app in .*gateway\. workingDirectory should be a new folder next to the apps/);
      assert.doesNotMatch(text, /fake-jhipster/);
      await assert.rejects(readdir(dir));
    } finally {
      await tmp.cleanup();
    }
  });

  it("refuses to write deployment settings into an app", async () => {
    const { res, text, yoRc, tmp } = await deploy({ workingDirectory: "store", deploymentType: "docker-compose", appsFolders: ["invoice"] });
    try {
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(text, /is a JHipster app\. Use a new folder next to the apps/);
      assert.equal(yoRc.deploymentType, undefined);
    } finally {
      await tmp.cleanup();
    }
  });

  it("rejects an unsafe appsFolders entry without spawning", async () => {
    const { res, text, tmp } = await deploy({ deploymentType: "docker-compose", appsFolders: ["store; rm -rf /"] });
    try {
      assert.equal((res as { isError?: boolean }).isError, true);
      assert.match(text, /Invalid appsFolders entry/);
    } finally {
      await tmp.cleanup();
    }
  });
});
