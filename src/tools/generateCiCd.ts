import { access, constants } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { runJhipster, formatRunResult } from "../jhipster.js";
import { makeProgressReporter } from "../progress.js";
import { structuredOutputShape, toStructuredResult } from "../result.js";
import { assertWithinRoot } from "../config.js";
import { ARG_PATTERN } from "./runJhipster.js";

const inputShape = {
  workingDirectory: z
    .string()
    .describe("Absolute path of an existing JHipster project."),
  pipeline: z
    .enum(["jenkins", "github", "gitlab", "azure", "travis", "circle"])
    .describe("Target CI/CD pipeline."),
  extraArgs: z
    .array(z.string())
    .default([])
    .describe("Additional `--` options forwarded to `jhipster ci-cd`. --help, -h, --version and -V are refused, since they generate nothing."),
};

function errorResult(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

export function registerGenerateCiCd(server: McpServer): void {
  server.registerTool(
    "generate_ci_cd",
    {
      title: "Generate CI/CD pipeline configuration",
      description:
        "Runs `jhipster ci-cd <pipeline> --defaults` non-interactively to scaffold a pipeline for the chosen provider. Needs generator-jhipster 9.x. Integrations (Sonar, Docker publish, Snyk, Heroku, Artifactory, Cypress Dashboard) can't be selected, and an existing pipeline file is replaced.",
      inputSchema: z.object(inputShape),
      outputSchema: z.object(structuredOutputShape),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workingDirectory, pipeline, extraArgs }, extra) => {
      assertWithinRoot(workingDirectory);
      try {
        await access(path.join(workingDirectory, ".yo-rc.json"), constants.F_OK);
      } catch {
        return errorResult(`No .yo-rc.json in ${workingDirectory}, so it isn't a JHipster project.`);
      }
      // A bare token would become another pipeline argument, so only options are allowed
      for (const a of extraArgs) {
        if (!a.startsWith("--") || !ARG_PATTERN.test(a)) {
          return errorResult(
            `extraArgs entry "${a}" isn't allowed. Each entry must be an option starting with "--" and match ${ARG_PATTERN}.`,
          );
        }
      }
      const result = await runJhipster({
        cwd: workingDirectory,
        args: [
          "ci-cd",
          pipeline,
          "--force",
          "--defaults",
          ...extraArgs,
        ],
        onData: makeProgressReporter(extra),
      });
      return {
        isError: result.exitCode !== 0,
        content: [{ type: "text", text: formatRunResult(result) }],
        structuredContent: toStructuredResult(result),
      };
    },
  );
}
