import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { makeProgressReporter } from "../progress.js";
import { runJhipster, formatRunResult } from "../jhipster.js";
import { parseFileChanges, summarizeChanges } from "../result.js";
import { structuredOutputShape, toStructuredResult } from "../result.js";
import { assertWithinRoot } from "../config.js";
import { buildDeploymentJdl, type DeploymentConfig } from "../jdl/builders.js";

const inputShape = {
  workingDirectory: z
    .string()
    .describe(
      "Absolute path of the deployment folder (created if missing), a new folder next to the application folders, such as `<parent>/docker-compose`. `appsFolders` are looked up in its parent folder.",
    ),
  deploymentType: z
    .enum(["docker-compose", "kubernetes"])
    .describe("Kind of deployment to generate."),
  appsFolders: z
    .array(z.string())
    .min(1)
    .describe("Application folder names to include, e.g. ['store', 'invoice', 'notification']."),
  dockerRepositoryName: z
    .string()
    .optional()
    .describe(
      "Kubernetes only: registry/repository prefix for the images the manifests pull (e.g. 'mydockerhubuser'). Docker Compose runs the locally built images, so it ignores this.",
    ),
  monitoring: z
    .enum(["no", "prometheus"])
    .optional()
    .describe("Monitoring stack to include."),
  serviceDiscoveryType: z
    .enum(["eureka", "consul", "no"])
    .optional()
    .describe("Service discovery used by the apps."),
  kubernetesNamespace: z
    .string()
    .optional()
    .describe("Kubernetes namespace (kubernetes only)."),
  kubernetesServiceType: z
    .enum(["LoadBalancer", "NodePort", "Ingress"])
    .optional()
    .describe("How services are exposed (kubernetes only)."),
  ingressDomain: z
    .string()
    .optional()
    .describe("Ingress base domain when kubernetesServiceType is Ingress (kubernetes only)."),
  istio: z.boolean().optional().describe("Enable Istio (kubernetes only)."),
  extraArgs: z
    .array(z.string())
    .default([])
    .describe("Additional flags forwarded to `jhipster docker-compose` or `jhipster kubernetes`."),
};

export function registerGenerateDeployment(server: McpServer): void {
  server.registerTool(
    "generate_deployment",
    {
      title: "Generate a docker-compose or kubernetes deployment",
      description:
        "Generates Docker Compose or Kubernetes configuration for existing apps: writes the answers to the deployment folder's .yo-rc.json, then runs `jhipster docker-compose` or `jhipster kubernetes` without prompts. The appsFolders must already be generated JHipster apps in workingDirectory's parent folder.",
      inputSchema: inputShape,
      outputSchema: structuredOutputShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (
      {
        workingDirectory,
        deploymentType,
        appsFolders,
        dockerRepositoryName,
        monitoring,
        serviceDiscoveryType,
        kubernetesNamespace,
        kubernetesServiceType,
        ingressDomain,
        istio,
        extraArgs,
      },
      extra,
    ) => {
      assertWithinRoot(workingDirectory);

      const options: DeploymentConfig["options"] = {};
      const maybe: Record<string, string | number | boolean | undefined> = {
        dockerRepositoryName,
        monitoring,
        serviceDiscoveryType,
        kubernetesNamespace,
        kubernetesServiceType,
        ingressDomain,
        istio,
      };
      for (const [k, v] of Object.entries(maybe)) {
        if (v !== undefined) options[k] = v;
      }
      // Validates the folder names and values before any of them is used in a path
      buildDeploymentJdl({ deploymentType, appsFolders, options });

      const parent = path.dirname(workingDirectory);
      const missing: string[] = [];
      const discovery = new Map<string, string>();
      for (const app of appsFolders) {
        const config = await readFile(path.join(parent, app, ".yo-rc.json"), "utf8").then(
          (t) => (JSON.parse(t) as Record<string, Record<string, unknown>>)["generator-jhipster"] ?? {},
          () => undefined,
        );
        if (!config) missing.push(app);
        else discovery.set(app, typeof config.serviceDiscoveryType === "string" ? config.serviceDiscoveryType : "no");
      }
      if (missing.length) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Nothing was generated. No JHipster app in ${missing.map((m) => path.join(parent, m)).join(", ")}. workingDirectory should be a new folder next to the apps, such as ${path.join(parent, deploymentType)}.`,
            },
          ],
        };
      }

      // JHipster's deployment generators default to Eureka, which breaks apps that use Consul or no discovery
      const notes: string[] = [];
      const appDiscovery = [...new Set(discovery.values())];
      if (serviceDiscoveryType === undefined) {
        options.serviceDiscoveryType = appDiscovery.length === 1 ? appDiscovery[0]! : (appDiscovery.find((d) => d !== "no") ?? "no");
        notes.push(`Used serviceDiscoveryType ${options.serviceDiscoveryType}, from the apps' .yo-rc.json.`);
      }
      if (appDiscovery.length > 1 || (serviceDiscoveryType !== undefined && appDiscovery[0] !== serviceDiscoveryType)) {
        notes.push(
          `Warning: the apps' service discovery (${[...discovery].map(([a, d]) => `${a}: ${d}`).join(", ")}) doesn't match serviceDiscoveryType ${options.serviceDiscoveryType}, so they may not find each other.`,
        );
      }
      if (dockerRepositoryName !== undefined && deploymentType === "docker-compose") {
        notes.push("JHipster uses dockerRepositoryName only for Kubernetes. Docker Compose runs the images built locally, named after each app.");
      }
      // The JDL is shown so the deployment can go in the apps' JDL file
      const jdl = buildDeploymentJdl({ deploymentType, appsFolders, options });

      // JHipster 9.4 can't apply a JDL file with only a deployment block (it generates a default app instead), so
      // answer the deployment generator's questions in its .yo-rc.json and run it with --defaults
      await mkdir(workingDirectory, { recursive: true });
      const yoRcPath = path.join(workingDirectory, ".yo-rc.json");
      const yoRc = await readFile(yoRcPath, "utf8").then((t) => JSON.parse(t) as Record<string, Record<string, unknown>>, () => ({}) as Record<string, Record<string, unknown>>);
      const current = yoRc["generator-jhipster"] ?? {};
      if (current.applicationType) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Nothing was generated. ${workingDirectory} is a JHipster app. Use a new folder next to the apps, such as ${path.join(parent, deploymentType)}.`,
            },
          ],
        };
      }
      yoRc["generator-jhipster"] = { ...current, deploymentType, appsFolders, directoryPath: "../", ...options };
      await writeFile(yoRcPath, `${JSON.stringify(yoRc, null, 2)}\n`, "utf8");

      const result = await runJhipster({
        cwd: workingDirectory,
        args: [deploymentType, "--defaults", "--force", ...extraArgs],
        onData: makeProgressReporter(extra),
      });
      const summary = summarizeChanges(parseFileChanges(`${result.stdout}\n${result.stderr}`));
      const text = `${result.exitCode === 0 ? "Succeeded" : "Failed"} (exit ${result.exitCode}). ${summary}${notes.map((n) => `\n${n}`).join("")}\n\nTo keep the deployment with the apps' JDL, add:\n${jdl}\n\n${formatRunResult(result)}`;

      return {
        isError: result.exitCode !== 0,
        content: [{ type: "text", text }],
        structuredContent: toStructuredResult(result),
      };
    },
  );
}
