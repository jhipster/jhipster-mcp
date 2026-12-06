import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { makeProgressReporter } from "../progress.js";
import { applyJdl, formatApplyResult } from "../apply.js";
import { structuredOutputShape, toStructuredResult } from "../result.js";

const inputShape = {
  workingDirectory: z
    .string()
    .describe("Absolute path of an existing JHipster project."),
  jdl: z
    .string()
    .min(1)
    .describe("JDL source to apply (entities, relationships, options, etc.)."),
  jdlFilename: z
    .string()
    .default("changes.jdl")
    .describe(
      "File the JDL is saved to, relative to workingDirectory. Subfolders are allowed (e.g. jdl/changes.jdl); it must stay inside workingDirectory and end in .jdl or .jh.",
    ),
  dryRun: z
    .boolean()
    .default(false)
    .describe(
      "Preview only: generate from the project's config and entities in a throwaway directory and report the files it would generate. The project isn't modified.",
    ),
  backup: z
    .boolean()
    .default(false)
    .describe(
      "Snapshot the project into a temp backup dir before this `--force` apply (excludes node_modules/.git/build output) so it can be rolled back. Ignored on a dry run. The backup path is surfaced in the result.",
    ),
  blueprints: z
    .array(z.string())
    .default([])
    .describe(
      "Generator blueprints to apply (e.g. ['kotlin']), passed as `--blueprints`. Usually unnecessary after the app was created with them (they're recorded in .yo-rc.json). Each must be installed in the environment running jhipster.",
    ),
  extraArgs: z
    .array(z.string())
    .default([])
    .describe("Additional flags forwarded to `jhipster jdl`. --help, -h, --version and -V are refused, since they generate nothing."),
};

export function registerImportJdl(server: McpServer): void {
  server.registerTool(
    "import_jdl",
    {
      title: "Apply JDL to an existing JHipster project",
      description:
        "Writes the provided JDL into the project directory and runs `jhipster jdl <file> --force --skip-git` to apply it (adds entities, relationships, options). Pass dryRun=true to preview without modifying the project.",
      inputSchema: inputShape,
      outputSchema: structuredOutputShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workingDirectory, jdl, jdlFilename, dryRun, backup, blueprints, extraArgs }, extra) => {
      const result = await applyJdl({
        workingDirectory,
        jdl,
        filename: jdlFilename,
        dryRun,
        backup,
        blueprints,
        extraArgs,
        onData: makeProgressReporter(extra),
      });

      return {
        isError: result.exitCode !== 0,
        content: [{ type: "text", text: formatApplyResult(jdl, result, false) }],
        structuredContent: toStructuredResult(result, {
          jdl,
          dryRun: result.dryRun,
          backupPath: result.backupPath,
        }),
      };
    },
  );
}
