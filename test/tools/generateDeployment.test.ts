import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerGenerateDeployment } from "../../src/tools/generateDeployment.js";
import { createMcpPair, getText } from "../helpers/mcp.js";
import { installFakeJhipster } from "../helpers/fakeJhipster.js";
import { makeTempDir } from "../helpers/tmpdir.js";

interface CallResult {
  res: { isError?: boolean; structuredContent?: { warnings: string[] } };
  text: string;
  yoRc: Record<string, unknown> | undefined;
  dir: string;
}

interface Ctx {
  root: string;
  /** Writes `<root>/<name>/.yo-rc.json`; a string is written as is. */
  app: (name: string, config: Record<string, unknown> | string, folder?: string) => Promise<void>;
  /** Calls generate_deployment; a relative workingDirectory is resolved against root. */
  call: (args: Record<string, unknown>, opts?: { raw?: boolean }) => Promise<CallResult>;
}

async function withDeployment(fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  const tmp = await makeTempDir();
  const fake = await installFakeJhipster();
  try {
    const { client, close } = await createMcpPair(registerGenerateDeployment);
    try {
      await fn({
        root: tmp.path,
        app: async (name, config, folder = tmp.path) => {
          await mkdir(path.join(folder, name), { recursive: true });
          const text = typeof config === "string" ? config : JSON.stringify({ "generator-jhipster": config });
          await writeFile(path.join(folder, name, ".yo-rc.json"), text);
        },
        call: async (args, opts) => {
          const wd = String(args.workingDirectory ?? "docker-compose");
          const dir = path.isAbsolute(wd) || opts?.raw ? wd : path.join(tmp.path, wd);
          const res = await client.callTool({ name: "generate_deployment", arguments: { ...args, workingDirectory: dir } });
          const yoRc = await readFile(path.join(dir, ".yo-rc.json"), "utf8").then((t) => JSON.parse(t)["generator-jhipster"], () => undefined);
          return { res: res as CallResult["res"], text: getText(res as never), yoRc, dir };
        },
      });
    } finally {
      await close();
    }
  } finally {
    fake.restorePath();
    await fake.cleanup();
    await tmp.cleanup();
  }
}

const microservice = (baseName: string, serviceDiscoveryType?: string) => ({ baseName, applicationType: "microservice", serviceDiscoveryType });

describe("generate_deployment tool", () => {
  it("answers the deployment generator's questions in .yo-rc.json and runs it without prompts", () =>
    withDeployment(async ({ app, call }) => {
      await app("store", microservice("store"));
      await app("invoice", microservice("invoice"));
      const { res, text, yoRc } = await call({ deploymentType: "docker-compose", appsFolders: ["store", "invoice"], dockerRepositoryName: "myuser" });
      assert.equal(res.isError ?? false, false, text);
      assert.deepEqual(yoRc, {
        deploymentType: "docker-compose",
        appsFolders: ["store", "invoice"],
        directoryPath: "../",
        dockerRepositoryName: "myuser",
        serviceDiscoveryType: "consul",
      });
      assert.match(text, /"args":\["docker-compose","--defaults","--force"\]/);
      assert.match(text, /deployment \{\n  deploymentType docker-compose\n  appsFolders \[store, invoice\]\n  dockerRepositoryName "myuser"/);
      assert.match(text, /JHipster uses dockerRepositoryName only for Kubernetes/);
    }));

  it("refuses --help and --version in extraArgs before writing anything", () =>
    withDeployment(async ({ app, call }) => {
      await app("store", microservice("store"));
      for (const flag of ["--help", "-V"]) {
        const { res, text, yoRc } = await call({ deploymentType: "docker-compose", appsFolders: ["store"], extraArgs: [flag] });
        assert.equal(res.isError, true, text);
        assert.match(text, /Nothing was generated/);
        assert.equal(yoRc, undefined);
      }
    }));

  it("supports kubernetes options", () =>
    withDeployment(async ({ app, call }) => {
      await app("store", microservice("store"));
      const { text, yoRc } = await call({
        workingDirectory: "k8s",
        deploymentType: "kubernetes",
        appsFolders: ["store"],
        kubernetesNamespace: "jhipster",
        kubernetesServiceType: "Ingress",
        ingressDomain: "example.com",
      });
      assert.equal(yoRc?.kubernetesNamespace, "jhipster");
      assert.equal(yoRc?.ingressDomain, "example.com");
      assert.match(text, /"args":\["kubernetes","--defaults","--force"\]/);
      assert.match(text, /kubernetesNamespace jhipster\n/);
      assert.match(text, /ingressDomain "example\.com"/);
    }));

  it("uses the apps' service discovery when none is given", () =>
    withDeployment(async ({ app, call }) => {
      await app("gateway", microservice("gateway", "eureka"));
      await app("store", microservice("store", "eureka"));
      const { res, yoRc } = await call({ deploymentType: "docker-compose", appsFolders: ["gateway", "store"] });
      assert.equal(yoRc?.serviceDiscoveryType, "eureka");
      assert.match(res.structuredContent!.warnings[0]!, /Used serviceDiscoveryType eureka, to match the apps \(gateway: eureka, store: eureka\)/);
      assert.equal(res.structuredContent!.warnings.some((w) => w.startsWith("Warning")), false);
    }));

  it("uses JHipster's own defaults for apps whose .yo-rc.json leaves service discovery out", () =>
    withDeployment(async ({ app, call }) => {
      await app("gateway", { baseName: "gateway", applicationType: "gateway" });
      await app("store", microservice("store"));
      const { text, yoRc } = await call({ deploymentType: "docker-compose", appsFolders: ["gateway", "store"], serviceDiscoveryType: "consul" });
      assert.equal(yoRc?.serviceDiscoveryType, "consul");
      assert.doesNotMatch(text, /Warning/);
    }));

  it("treats a monolith without a service discovery setting as no discovery", () =>
    withDeployment(async ({ app, call }) => {
      await app("blog", { baseName: "blog" });
      const { yoRc } = await call({ deploymentType: "docker-compose", appsFolders: ["blog"] });
      assert.equal(yoRc?.serviceDiscoveryType, "no");
    }));

  it("warns, in the text and the structured warnings, when the apps' service discovery doesn't match", () =>
    withDeployment(async ({ app, call }) => {
      await app("gateway", microservice("gateway", "consul"));
      await app("store", microservice("store", "Consul"));
      const { res, text, yoRc } = await call({ deploymentType: "docker-compose", appsFolders: ["gateway", "store"], serviceDiscoveryType: "eureka" });
      assert.equal(yoRc?.serviceDiscoveryType, "eureka");
      const warning = /Warning: the apps' service discovery \(gateway: consul, store: consul \(JHipster's default\)\) doesn't match serviceDiscoveryType eureka/;
      assert.match(text, warning);
      assert.ok(res.structuredContent!.warnings.some((w) => warning.test(w)));
      assert.ok(res.structuredContent!.warnings.some((w) => /store's \.yo-rc\.json has serviceDiscoveryType "Consul", which isn't eureka, consul or no/.test(w)));
    }));

  it("drops options from an earlier call that a later call leaves out, and keeps the generator's own keys", () =>
    withDeployment(async ({ app, call }) => {
      await app("store", microservice("store"));
      const first = await call({ workingDirectory: "k8s", deploymentType: "kubernetes", appsFolders: ["store"], monitoring: "prometheus", istio: true, ingressDomain: "example.com" });
      const yoRcPath = path.join(first.dir, ".yo-rc.json");
      const generated = JSON.parse(await readFile(yoRcPath, "utf8"));
      generated["generator-jhipster"].jwtSecretKey = "secret";
      await writeFile(yoRcPath, JSON.stringify(generated));
      const { yoRc } = await call({ workingDirectory: "k8s", deploymentType: "kubernetes", appsFolders: ["store"] });
      assert.deepEqual(yoRc, {
        jwtSecretKey: "secret",
        deploymentType: "kubernetes",
        appsFolders: ["store"],
        directoryPath: "../",
        serviceDiscoveryType: "consul",
      });
    }));

  it("leaves out the deployment block when JHipster's JDL wouldn't accept it", () =>
    withDeployment(async ({ app, call }) => {
      await app("my-store", microservice("store"));
      const { res, text } = await call({ deploymentType: "kubernetes", appsFolders: ["my-store"], dockerRepositoryName: "my-user" });
      assert.equal(res.isError ?? false, false, text);
      assert.doesNotMatch(text, /deployment \{\n/);
      assert.match(text, /No deployment \{ … \} block is shown, because JHipster's JDL wouldn't accept it: appsFolders names .* \(my-store\); dockerRepositoryName .* \(my-user\)\./);
    }));

  it("deploys a registry URL, which JDL can't hold because it reads // as a comment", () =>
    withDeployment(async ({ app, call }) => {
      await app("store", microservice("store"));
      const { res, text, yoRc } = await call({ deploymentType: "kubernetes", appsFolders: ["store"], dockerRepositoryName: "https://registry.example.com/me" });
      assert.equal(res.isError ?? false, false, text);
      assert.equal(yoRc?.dockerRepositoryName, "https://registry.example.com/me");
      assert.match(text, /No deployment \{ … \} block is shown, because JHipster's JDL wouldn't accept it: dockerRepositoryName can't contain double quotes, backslashes, line breaks or \/\//);
    }));

  it("names app folders it can't find, without running JHipster", () =>
    withDeployment(async ({ app, call }) => {
      await app("store", microservice("store"));
      await app("gateway", { "other-generator": {} });
      const { res, text, dir } = await call({ deploymentType: "docker-compose", appsFolders: ["store", "gateway", "invoice"] });
      assert.equal(res.isError, true);
      assert.match(text, /^Nothing was generated\. No JHipster app in .*gateway, .*invoice\. workingDirectory should be a new folder next to the apps/);
      assert.doesNotMatch(text, /fake-jhipster/);
      await assert.rejects(readdir(dir));
    }));

  it("suggests a folder inside workingDirectory when the apps are there", () =>
    withDeployment(async ({ root, app, call }) => {
      await app("store", microservice("store"));
      const { res, text } = await call({ workingDirectory: root, deploymentType: "docker-compose", appsFolders: ["store"] });
      assert.equal(res.isError, true);
      assert.ok(text.includes(`The apps are in ${root}, so use a new folder inside it, such as ${path.join(root, "docker-compose")}.`), text);
    }));

  it("names a .yo-rc.json that isn't valid JSON", () =>
    withDeployment(async ({ root, app, call }) => {
      await app("store", "");
      const { res, text } = await call({ deploymentType: "docker-compose", appsFolders: ["store"] });
      assert.equal(res.isError, true);
      assert.ok(text.includes(`${path.join(root, "store", ".yo-rc.json")} isn't valid JSON`), text);
    }));

  it("refuses to write deployment settings into an app", () =>
    withDeployment(async ({ app, call }) => {
      await app("invoice", microservice("invoice"));
      await app("blog", { baseName: "blog" });
      const { res, text, yoRc } = await call({ workingDirectory: "blog", deploymentType: "docker-compose", appsFolders: ["invoice"] });
      assert.equal(res.isError, true);
      assert.match(text, /is a JHipster app\. Use a new folder next to the apps/);
      assert.deepEqual(yoRc, { baseName: "blog" });
    }));

  it("rejects a relative workingDirectory before writing anything", () =>
    withDeployment(async ({ call }) => {
      const rel = path.join("jhipster-mcp-relative-test", "docker-compose");
      const { res, text } = await call({ workingDirectory: rel, deploymentType: "docker-compose", appsFolders: ["store"] }, { raw: true });
      assert.equal(res.isError, true);
      assert.match(text, /workingDirectory must be an absolute path, got: /);
      await assert.rejects(readdir(path.resolve("jhipster-mcp-relative-test")));
    }));

  it("rejects unsafe appsFolders entries without spawning", () =>
    withDeployment(async ({ call }) => {
      for (const entry of ["store; rm -rf /", "..", "."]) {
        const { res, text } = await call({ deploymentType: "docker-compose", appsFolders: [entry] });
        assert.equal(res.isError, true);
        assert.match(text, /Invalid appsFolders entry/);
      }
    }));
});
