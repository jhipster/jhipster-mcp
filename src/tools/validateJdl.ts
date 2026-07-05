import { access, constants } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { formatRunResult } from "../jhipster.js";
import { makeProgressReporter } from "../progress.js";
import { projectUsesBlueprints, runJdlIsolated, unknownKeyHint, withProjectModel } from "../apply.js";
import { splitJdl } from "../jdl/merge.js";
import { structuredOutputShape, toStructuredResult } from "../result.js";
import { assertWithinRoot } from "../config.js";
import { checkConfigValues, quickLintJdl } from "../jdl/builders.js";

const inputShape = {
  jdl: z.string().min(1).describe("JDL source to validate."),
  workingDirectory: z
    .string()
    .optional()
    .describe(
      "Optional absolute path of an existing JHipster project to validate against, for JDL that changes or refers to its entities. The project is copied into an isolated temp dir (without node_modules, .git and build output) and its model is merged into the JDL, as the applying tools do; nothing in your project is ever written. When omitted, entity-only JDL is checked inside a throwaway default application.",
    ),
};

// Entities can't be generated without an application, so entity-only JDL with no project is checked inside this one
const PREVIEW_APP = "application {\n  config {\n    baseName preview\n  }\n  entities *\n}\n\n";

interface ValidationJdl {
  jdl: string;
  /** Project entities merged into the JDL. */
  merged: string[];
  /** The entities to regenerate when the JDL was merged. */
  regenerate?: string[];
  notes: string[];
}

/**
 * The JDL to generate: with the project's model merged in, or inside a throwaway application when there's no
 * project. Returns an error message instead when entity-only JDL is given a folder that isn't a JHipster project.
 */
async function validationJdl(jdl: string, workingDirectory?: string): Promise<ValidationJdl | string> {
  let hasApplication: boolean;
  try {
    hasApplication = splitJdl(jdl).some((s) => s.kind === "application");
  } catch {
    // Let JHipster report where the JDL is wrong
    return { jdl, merged: [], notes: [] };
  }
  if (!workingDirectory) {
    return { jdl: hasApplication ? jdl : `${PREVIEW_APP}${jdl}`, merged: [], notes: [] };
  }
  const hasProject = await access(path.join(workingDirectory, ".yo-rc.json"), constants.F_OK).then(() => true, () => false);
  if (!hasProject) {
    if (hasApplication) return { jdl, merged: [], notes: [] };
    return `No .yo-rc.json in ${workingDirectory}, so it isn't a JHipster project to validate against. Pass the project's own folder, or leave out workingDirectory to check the JDL in a throwaway application.`;
  }
  try {
    const { jdl: merged, merged: entities, touched } = await withProjectModel(workingDirectory, jdl);
    return {
      jdl: merged,
      merged: entities,
      regenerate: entities.length > 0 ? touched : undefined,
      notes: entities.length > 0 ? [`Included the project's existing entities (${entities.join(", ")}) so JHipster could resolve references to them.`] : [],
    };
  } catch (err) {
    return {
      jdl,
      merged: [],
      notes: [`Validated without the project's existing entities, because they couldn't be exported: ${(err as Error).message.split("\n")[0]}`],
    };
  }
}

export function registerValidateJdl(server: McpServer): void {
  server.registerTool(
    "validate_jdl",
    {
      title: "Validate JDL without generating",
      description:
        "Checks JDL for errors without modifying any project. Runs a fast local lint (empty input, unbalanced braces, and values JHipster doesn't accept for applicationType, authenticationType, databaseType, clientFramework and buildTool; when the JDL or project declares blueprints, those values only warn), then generates from the JDL in an isolated throwaway directory and discards it, so syntax/semantic errors surface before a real generation. With a workingDirectory, the project is copied in and its model merged into the JDL, as the applying tools do; without one, entity-only JDL is checked inside a throwaway application.",
      inputSchema: z.object(inputShape),
      outputSchema: z.object(structuredOutputShape),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ jdl, workingDirectory }, extra) => {
      // 1. Fast local lint — no spawn, works even when the CLI is unavailable.
      if (workingDirectory) assertWithinRoot(workingDirectory);
      const usesBlueprints = workingDirectory !== undefined && (await projectUsesBlueprints(workingDirectory));
      const lintIssues = quickLintJdl(jdl, { projectUsesBlueprints: usesBlueprints });
      if (lintIssues.length > 0) {
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid JDL:\n- ${lintIssues.join("\n- ")}` }],
        };
      }

      // 2. Validate by generating in an isolated copy (never touches the project).
      if (workingDirectory) {
        try {
          await access(workingDirectory, constants.F_OK);
        } catch {
          return {
            isError: true,
            content: [
              { type: "text", text: `workingDirectory does not exist: ${workingDirectory}` },
            ],
          };
        }
      }

      const prepared = await validationJdl(jdl, workingDirectory);
      if (typeof prepared === "string") {
        return { isError: true, content: [{ type: "text", text: prepared }] };
      }
      const result = await runJdlIsolated({
        jdl: prepared.jdl,
        contextDir: workingDirectory,
        regenerate: prepared.regenerate,
        onData: makeProgressReporter(extra),
      });

      const ok = result.exitCode === 0;
      const notes = prepared.notes.length ? `\n\n${prepared.notes.join("\n")}` : "";
      // quickLintJdl lets these through when blueprints are declared, since a blueprint can add its own values.
      const warnings = checkConfigValues(jdl).map((issue) => `Warning: ${issue} A declared blueprint may accept it.`);
      return {
        isError: !ok,
        content: [
          {
            type: "text",
            text: `${warnings.length ? `${warnings.join("\n")}\n\n` : ""}${ok ? "JDL is valid (generated cleanly in an isolated copy)." : "JDL validation failed."}\n\n${formatRunResult(result)}${unknownKeyHint(jdl, result)}${notes}`,
          },
        ],
        structuredContent: toStructuredResult(result, { jdl, dryRun: true }),
      };
    },
  );
}
