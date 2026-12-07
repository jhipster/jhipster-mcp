import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { makeProgressReporter } from "../progress.js";
import { applyJdl, formatApplyResult } from "../apply.js";
import { structuredOutputShape, toStructuredResult } from "../result.js";
import { buildEntityJdl, type EntityDef } from "../jdl/builders.js";

const fieldSchema = z.object({
  name: z.string().describe("Field name in camelCase."),
  type: z
    .string()
    .describe(
      "JDL type, e.g. String, Integer, Long, BigDecimal, LocalDate, Instant, Boolean, UUID, Blob, AnyBlob, ImageBlob, TextBlob, or an enum name.",
    ),
  validations: z
    .array(z.string())
    .optional()
    .describe(
      "Validations: 'required', 'unique', 'min(n)' and 'max(n)' (n may be negative or a decimal), 'minlength(n)', 'maxlength(n)', 'minbytes(n)', 'maxbytes(n)', and one 'pattern(/regex/)' per field, e.g. 'pattern(/^[A-Z]+$/)'. A regex can't contain line breaks, // or /), or start with *.",
    ),
});

const inputShape = {
  workingDirectory: z
    .string()
    .describe("Absolute path of an existing JHipster project."),
  name: z
    .string()
    .describe("Entity name in PascalCase (e.g. Customer, OrderItem)."),
  fields: z.array(fieldSchema).default([]).describe("Fields for the entity."),
  options: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe(
      "Per-entity options keyed by JDL option, applied after the entity declaration. Example: { paginate: 'pagination', service: 'serviceClass', readOnly: true }. true writes a unary option; false is rejected, because JDL can't turn an option off.",
    ),
  dryRun: z
    .boolean()
    .default(false)
    .describe("Preview only: generate from the project's config and entities in a throwaway directory and report the files it would generate. The project isn't modified."),
  backup: z
    .boolean()
    .default(false)
    .describe(
      "Snapshot the project into a temp backup dir before this `--force` apply (excludes node_modules/.git/build output) so it can be rolled back. Ignored on a dry run. The backup path is surfaced in the result.",
    ),
};

export function registerAddEntity(server: McpServer): void {
  server.registerTool(
    "add_entity",
    {
      title: "Add a single entity to a JHipster project",
      description:
        "Builds a JDL snippet for one entity (and optional per-entity options) and applies it with `jhipster jdl`.",
      inputSchema: z.object(inputShape),
      outputSchema: z.object(structuredOutputShape),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workingDirectory, name, fields, options, dryRun, backup }, extra) => {
      const def: EntityDef = { name, fields, options };
      const jdl = buildEntityJdl(def);

      const result = await applyJdl({
        workingDirectory,
        jdl,
        dryRun,
        backup,
        onData: makeProgressReporter(extra),
      });

      return {
        isError: result.exitCode !== 0,
        content: [{ type: "text", text: formatApplyResult(jdl, result, true) }],
        structuredContent: toStructuredResult(result, {
          jdl,
          dryRun: result.dryRun,
          backupPath: result.backupPath,
        }),
      };
    },
  );
}
