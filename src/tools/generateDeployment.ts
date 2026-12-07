import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { makeProgressReporter } from "../progress.js";
import { runJhipster, formatRunResult } from "../jhipster.js";
import { parseFileChanges, summarizeChanges } from "../result.js";
import { structuredOutputShape, toStructuredResult } from "../result.js";
import { assertWithinRoot } from "../config.js";
import { assertDeploymentConfig, buildDeploymentJdl, deploymentJdlProblems, type DeploymentConfig } from "../jdl/builders.js";

const DISCOVERY_TYPES = new Set(["eureka", "consul", "no"]);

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
    .describe(
      "Service discovery used by the apps. Set it to match their .yo-rc.json: when it's left out, JHipster 9.4 defaults the deployment to consul even if the apps use eureka.",
    ),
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

// Flags that make the generator print and exit without generating.
const INFO_FLAGS = new Set(["--help", "-h", "--version", "-V"]);

// The deployment keys this tool writes, so a later call that leaves one out also drops it
const MANAGED_KEYS = new Set([
  "deploymentType",
  "appsFolders",
  "directoryPath",
  ...Object.keys(inputShape).filter((k) => k !== "workingDirectory" && k !== "extraArgs"),
]);

type YoRc = Record<string, unknown>;

/** Reads a .yo-rc.json, or undefined if there's none. Errors name the file. */
async function readYoRc(file: string): Promise<YoRc | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Nothing was generated. ${file} isn't valid JSON (${(err as Error).message}). Fix or delete it, then try again.`);
  }
  if (!isObject(parsed)) throw new Error(`Nothing was generated. ${file} doesn't hold a JSON object. Fix or delete it, then try again.`);
  return parsed;
}

function jhipsterConfig(yoRc: YoRc | undefined): YoRc | undefined {
  const config = yoRc?.["generator-jhipster"];
  return isObject(config) ? config : undefined;
}

function isObject(value: unknown): value is YoRc {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function registerGenerateDeployment(server: McpServer): void {
  server.registerTool(
    "generate_deployment",
    {
      title: "Generate a docker-compose or kubernetes deployment",
      description:
        "Generates Docker Compose or Kubernetes configuration for existing apps: writes the answers to the deployment folder's .yo-rc.json, then runs `jhipster docker-compose` or `jhipster kubernetes` without prompts. The appsFolders must already be generated JHipster apps in workingDirectory's parent folder.",
      inputSchema: z.object(inputShape),
      outputSchema: z.object(structuredOutputShape),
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
      if (!path.isAbsolute(workingDirectory)) {
        throw new Error(`workingDirectory must be an absolute path, got: ${workingDirectory}`);
      }
      assertWithinRoot(workingDirectory);
      const infoFlag = extraArgs.find((a) => INFO_FLAGS.has(a));
      if (infoFlag) {
        throw new Error(`Nothing was generated. ${infoFlag} only prints JHipster's usage or version, so leave it out of extraArgs.`);
      }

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
      assertDeploymentConfig({ deploymentType, appsFolders, options });

      const parent = path.dirname(workingDirectory);
      const notes: string[] = [];
      const missing: string[] = [];
      const discovery = new Map<string, { type: string; defaulted: boolean }>();
      for (const app of appsFolders) {
        const appDir = path.join(parent, app);
        assertWithinRoot(appDir);
        const config = jhipsterConfig(await readYoRc(path.join(appDir, ".yo-rc.json")));
        if (typeof config?.baseName !== "string") {
          missing.push(app);
          continue;
        }
        const configured = config.serviceDiscoveryType;
        if (typeof configured === "string" && DISCOVERY_TYPES.has(configured)) {
          discovery.set(app, { type: configured, defaulted: false });
          continue;
        }
        // JHipster's own default when an app's .yo-rc.json leaves the key out
        const type = config.applicationType === "gateway" || config.applicationType === "microservice" ? "consul" : "no";
        discovery.set(app, { type, defaulted: true });
        if (configured !== undefined) {
          notes.push(`Warning: ${app}'s .yo-rc.json has serviceDiscoveryType ${JSON.stringify(configured)}, which isn't eureka, consul or no, so it was treated as ${type}.`);
        }
      }
      if (missing.length) {
        const appsInside = await Promise.all(
          missing.map(async (m) => typeof jhipsterConfig(await readYoRc(path.join(workingDirectory, m, ".yo-rc.json")).catch(() => undefined))?.baseName === "string"),
        );
        const suggestion = appsInside.every(Boolean)
          ? `The apps are in ${workingDirectory}, so use a new folder inside it, such as ${path.join(workingDirectory, deploymentType)}.`
          : `workingDirectory should be a new folder next to the apps, such as ${path.join(parent, deploymentType)}.`;
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Nothing was generated. No JHipster app in ${missing.map((m) => path.join(parent, m)).join(", ")}. ${suggestion}`,
            },
          ],
        };
      }

      // JHipster's deployment generators use Consul unless told otherwise, whatever the apps use
      const appDiscovery = [...new Set([...discovery.values()].map((d) => d.type))];
      const describeApps = [...discovery].map(([a, d]) => `${a}: ${d.type}${d.defaulted ? " (JHipster's default)" : ""}`).join(", ");
      if (serviceDiscoveryType === undefined) {
        options.serviceDiscoveryType = appDiscovery.length === 1 ? appDiscovery[0]! : (appDiscovery.find((d) => d !== "no") ?? "no");
        notes.push(`Used serviceDiscoveryType ${options.serviceDiscoveryType}, to match the apps (${describeApps}).`);
      }
      if (appDiscovery.length > 1 || (serviceDiscoveryType !== undefined && appDiscovery[0] !== serviceDiscoveryType)) {
        notes.push(
          `Warning: the apps' service discovery (${describeApps}) doesn't match serviceDiscoveryType ${options.serviceDiscoveryType}, so they may not find each other.`,
        );
      }
      if (dockerRepositoryName !== undefined && deploymentType === "docker-compose") {
        notes.push("JHipster uses dockerRepositoryName only for Kubernetes. Docker Compose runs the images built locally, named after each app.");
      }
      // The JDL is shown so the deployment can go in the apps' JDL file
      const jdlProblems = deploymentJdlProblems({ deploymentType, appsFolders, options });
      const jdlText = jdlProblems.length
        ? `No deployment { … } block is shown, because JHipster's JDL wouldn't accept it: ${jdlProblems.join("; ")}.`
        : `To keep the deployment with the apps' JDL, add:\n${buildDeploymentJdl({ deploymentType, appsFolders, options })}`;

      // JHipster 9.4 can't apply a JDL file with only a deployment block (it generates a default app instead), so
      // answer the deployment generator's questions in its .yo-rc.json and run it with --defaults
      const yoRcPath = path.join(workingDirectory, ".yo-rc.json");
      const yoRc = (await readYoRc(yoRcPath)) ?? {};
      const current = jhipsterConfig(yoRc) ?? {};
      if (current.baseName !== undefined || current.applicationType !== undefined) {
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
      // Keys left from an earlier call would still apply, so only the generator's own keys (such as jwtSecretKey) are kept
      const kept = Object.fromEntries(Object.entries(current).filter(([k]) => !MANAGED_KEYS.has(k)));
      yoRc["generator-jhipster"] = { ...kept, deploymentType, appsFolders, directoryPath: "../", ...options };
      await mkdir(workingDirectory, { recursive: true });
      await writeFile(yoRcPath, `${JSON.stringify(yoRc, null, 2)}\n`, "utf8");

      // No --skip-git: the deployment generators reject it as an unknown option, and they don't run git
      const result = await runJhipster({
        cwd: workingDirectory,
        args: [deploymentType, "--defaults", "--force", ...extraArgs],
        onData: makeProgressReporter(extra),
      });
      const summary = summarizeChanges(parseFileChanges(`${result.stdout}\n${result.stderr}`));
      const text = `${result.exitCode === 0 ? "Succeeded" : "Failed"} (exit ${result.exitCode}). ${summary}${notes.map((n) => `\n${n}`).join("")}\n\n${jdlText}\n\n${formatRunResult(result)}`;
      const structured = toStructuredResult(result);

      return {
        isError: result.exitCode !== 0,
        content: [{ type: "text", text }],
        structuredContent: { ...structured, warnings: [...notes, ...structured.warnings] },
      };
    },
  );
}
