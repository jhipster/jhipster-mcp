import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runJhipster, formatRunResult } from "../jhipster.js";
import { makeProgressReporter } from "../progress.js";
import { structuredOutputShape, toStructuredResult } from "../result.js";
import { assertWithinRoot } from "../config.js";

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
    .describe("Additional flags forwarded to `jhipster ci-cd`. --help, -h, --version and -V are refused, since they generate nothing."),
};

export function registerGenerateCiCd(server: McpServer): void {
  server.registerTool(
    "generate_ci_cd",
    {
      title: "Generate CI/CD pipeline configuration",
      description:
        "Runs `jhipster ci-cd` non-interactively to scaffold a pipeline for the chosen provider.",
      inputSchema: inputShape,
      outputSchema: structuredOutputShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workingDirectory, pipeline, extraArgs }, extra) => {
      assertWithinRoot(workingDirectory);
      const result = await runJhipster({
        cwd: workingDirectory,
        args: [
          "ci-cd",
          `--ci-cd=${pipeline}`,
          "--force",
          "--skip-git",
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
