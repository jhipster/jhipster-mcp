import { z } from "zod";

/** A file the generator reported creating/overwriting/skipping. */
export interface FileChange {
  action: string;
  path: string;
}

export interface StructuredRunResult {
  /** The `jhipster ...` command line that was run. */
  command: string;
  exitCode: number;
  success: boolean;
  dryRun: boolean;
  /** Entity names declared in the applied JDL (empty when not applicable). */
  entities: string[];
  /** Files the generator reported touching, at most MAX_FILES_LISTED, with overwrites and conflicts first. */
  filesChanged: FileChange[];
  /** How many files had each action ("create", "force", "conflict", ...), counting every file. */
  fileCounts: Record<string, number>;
  /** Warning lines surfaced by the generator. */
  warnings: string[];
  /** Absolute path to a pre-generation backup of the project, when one was taken. */
  backupPath?: string;
  /** Index signature so this satisfies the MCP `structuredContent` shape. */
  [key: string]: unknown;
}

/** zod raw shape for `outputSchema`, shared by every jhipster-running tool. */
export const structuredOutputShape = {
  command: z.string(),
  exitCode: z.number(),
  success: z.boolean(),
  dryRun: z.boolean(),
  entities: z.array(z.string()),
  filesChanged: z.array(z.object({ action: z.string(), path: z.string() })),
  fileCounts: z.record(z.string(), z.number()),
  warnings: z.array(z.string()),
  backupPath: z.string().optional(),
};

// eslint-disable-next-line no-control-regex
const ANSI = /\[[0-9;]*m/g;
const FILE_LINE =
  /^\s*(create|force|identical|skip|conflict|remove|delete|add|rename)\s+(\S.*?)\s*$/;
const ENTITY_DECL = /\bentity\s+([A-Z][A-Za-z0-9]*)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** Pull entity names out of JDL source (e.g. `entity Customer { ... }`). */
export function extractEntities(jdl: string): string[] {
  const out = new Set<string>();
  ENTITY_DECL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENTITY_DECL.exec(jdl)) !== null) {
    out.add(match[1]!);
  }
  return [...out];
}

/** Parse Yeoman/JHipster file-action lines (`create ...`, `force ...`, `conflict ...`). */
export function parseFileChanges(output: string): FileChange[] {
  const changes: FileChange[] = [];
  for (const raw of stripAnsi(output).split("\n")) {
    const match = FILE_LINE.exec(raw);
    if (match) {
      changes.push({ action: match[1]!, path: match[2]! });
    }
  }
  return changes;
}

/** One-line summary of file changes grouped by action, e.g. "12 file changes: 10 create, 2 force". */
export function summarizeChanges(changes: FileChange[]): string {
  if (changes.length === 0) return "No file changes reported.";
  const counts = new Map<string, number>();
  for (const c of changes) counts.set(c.action, (counts.get(c.action) ?? 0) + 1);
  const parts = [...counts.entries()].map(([action, n]) => `${n} ${action}`);
  return `${changes.length} file change${changes.length === 1 ? "" : "s"}: ${parts.join(", ")}.`;
}

/** Collect distinct warning lines from generator output. */
export function parseWarnings(output: string): string[] {
  const seen = new Set<string>();
  for (const raw of stripAnsi(output).split("\n")) {
    const line = raw.trim();
    if (line.length > 0 && /\bwarn(ing)?\b/i.test(line) && !FILE_LINE.test(line)) {
      seen.add(line.slice(0, 300));
    }
  }
  return [...seen];
}

// Warnings that send agents the wrong way, with what to do instead
const WARNING_NOTES: Array<[RegExp, string]> = [
  [
    /paginate option is deprecated/,
    " (Try pagination. If the JDL parser rejects it with \"invalid token\", as JHipster 9.4's does, keep paginate.)",
  ],
  [
    /definitions as it is using a built-in Entity/,
    " (Nothing to fix: JHipster only skips adding a back-reference to the built-in entity. The entity and its relationship are generated.)",
  ],
];
const MAX_WARNINGS_SHOWN = 10;

/**
 * The first line of a tool result: the outcome, the change summary and the warnings, so they're seen even when the
 * rest is skimmed. `shownWarnings` are the warning lines listed, which the output below can leave out.
 */
export function formatStatus(r: { exitCode: number; stdout: string; stderr: string }): {
  text: string;
  shownWarnings: string[];
} {
  const combined = `${r.stdout}\n${r.stderr}`;
  const outcome = `${r.exitCode === 0 ? "Succeeded" : "Failed"} (exit ${r.exitCode}). ${summarizeChanges(parseFileChanges(combined))}`;
  const warnings = parseWarnings(combined);
  if (warnings.length === 0) return { text: outcome, shownWarnings: [] };
  const shown = warnings.slice(0, MAX_WARNINGS_SHOWN);
  const more = warnings.length - shown.length;
  const list = shown.map((w) => `- ${w}${WARNING_NOTES.find(([re]) => re.test(w))?.[1] ?? ""}`);
  if (more > 0) list.push(`- and ${more} more`);
  return {
    text: `${outcome} ${warnings.length} warning${warnings.length === 1 ? "" : "s"}:\n${list.join("\n")}`,
    shownWarnings: shown,
  };
}

// A new app creates hundreds of files; listing them all costs an agent thousands of tokens and tells it little
const MAX_FILES_LISTED = 50;
const ROUTINE = new Set(["create", "identical"]);

function listedFiles(changes: FileChange[]): FileChange[] {
  const notable = changes.filter((c) => !ROUTINE.has(c.action));
  const routine = changes.filter((c) => ROUTINE.has(c.action));
  return [...notable, ...routine].slice(0, MAX_FILES_LISTED);
}

function countFiles(changes: FileChange[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const c of changes) counts[c.action] = (counts[c.action] ?? 0) + 1;
  return counts;
}

/** Build the structured result from a raw run result plus optional context. */
export function toStructuredResult(
  r: { command: string; exitCode: number; stdout: string; stderr: string },
  opts: { jdl?: string; dryRun?: boolean; backupPath?: string } = {},
): StructuredRunResult {
  const combined = `${r.stdout}\n${r.stderr}`;
  const changes = parseFileChanges(combined);
  const result: StructuredRunResult = {
    command: r.command,
    exitCode: r.exitCode,
    success: r.exitCode === 0,
    dryRun: opts.dryRun ?? false,
    entities: opts.jdl ? extractEntities(opts.jdl) : [],
    filesChanged: listedFiles(changes),
    fileCounts: countFiles(changes),
    warnings: parseWarnings(combined),
  };
  if (opts.backupPath) result.backupPath = opts.backupPath;
  return result;
}
