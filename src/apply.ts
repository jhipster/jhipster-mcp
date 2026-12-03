import { writeFile, readFile, readdir, mkdtemp, rm, cp, access, constants } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { mergeProjectModel, splitJdl, type MergeResult } from "./jdl/merge.js";
import { runJhipster, formatRunResult, type RunResult } from "./jhipster.js";
import { parseFileChanges, parseWarnings, summarizeChanges } from "./result.js";
import { buildBlueprintsArgs, checkConfigValues } from "./jdl/builders.js";
import { assertWithinRoot } from "./config.js";
import type { OnData } from "./progress.js";

const BASE_ARGS = ["--force", "--skip-git"];

/**
 * Project files copied into an isolated preview dir so a dry run reflects the
 * real application config + existing entities. JHipster 9's `--dry-run` only
 * prints conflicts (it still writes), so a true no-write preview means
 * generating into a throwaway copy and discarding it.
 */
const CONTEXT_ENTRIES = [".yo-rc.json", ".jhipster"];

/**
 * Top-level directories excluded from a safety backup — large and fully
 * regenerable, so copying them would be slow and pointless for rollback.
 */
const BACKUP_EXCLUDES = new Set(["node_modules", ".git", "target", "build", "dist", ".gradle"]);

export interface ApplyJdlOptions {
  workingDirectory: string;
  jdl: string;
  /**
   * Save the JDL in the project under this name (ignored on a dry run). Without it, the JDL goes to a hidden file that
   * is removed after the run: the project's model is already in .jhipster/, and `jhipster export-jdl` reproduces it.
   */
  filename?: string;
  extraArgs?: string[];
  /** When true, generate in an isolated temp copy and discard it — the project is never modified. */
  dryRun?: boolean;
  /** When true (and not a dry run), snapshot the project before the `--force` run so it can be restored. */
  backup?: boolean;
  /** Generator blueprints to apply, mapped to `--blueprints a,b` (validated). */
  blueprints?: string[];
  onData?: OnData;
}

export interface ApplyJdlResult extends RunResult {
  projectDir: string;
  /** Where the JDL was saved in the project, when it was saved. */
  jdlPath?: string;
  dryRun: boolean;
  /** Absolute path to the pre-generation backup, when one was taken. */
  backupPath?: string;
  /** Existing entities from the project that were merged into the JDL. */
  mergedEntities: string[];
}

/**
 * Snapshot a project directory into a fresh temp dir before a destructive run,
 * skipping large regenerable folders ([[BACKUP_EXCLUDES]]). Returns the backup's
 * absolute path so callers can surface a rollback instruction. No git involved —
 * this is the server's no-git safety net for `--force` overwrites.
 */
export async function backupProject(projectDir: string): Promise<string> {
  const base = path.basename(projectDir) || "project";
  const dest = await mkdtemp(path.join(tmpdir(), `jhipster-mcp-backup-${base}-`));
  await copyProjectSource(projectDir, dest);
  return dest;
}

/** Copy a project without its large, regenerable folders ([[BACKUP_EXCLUDES]]). */
async function copyProjectSource(projectDir: string, dest: string): Promise<void> {
  await cp(projectDir, dest, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(projectDir, src);
      if (rel === "") return true; // the project root itself
      const top = rel.split(path.sep)[0]!;
      return !BACKUP_EXCLUDES.has(top);
    },
  });
}

/** Best-effort copy of the project's generator context (`.yo-rc.json`, `.jhipster/`) into `dest`. */
export async function copyProjectContext(src: string, dest: string): Promise<void> {
  for (const entry of CONTEXT_ENTRIES) {
    const from = path.join(src, entry);
    try {
      await access(from, constants.F_OK);
    } catch {
      continue; // not present in this project — skip
    }
    await cp(from, path.join(dest, entry), { recursive: true });
  }
}

/**
 * Entities generated before JHipster 8 don't record `relationshipWithBuiltInEntity` on relationships to User (or
 * Authority), and `jhipster export-jdl` drops any relationship to an entity it can't find. Applying that JDL would
 * delete those relationships. A relationship whose target isn't one of the project's entities can only be to a
 * built-in one, so mark it as such in `dir`, a temp copy of the project's context.
 */
export async function markBuiltInRelationships(dir: string): Promise<void> {
  const entitiesDir = path.join(dir, ".jhipster");
  const files = (await readdir(entitiesDir).catch(() => [] as string[])).filter((f) => f.endsWith(".json"));
  const names = new Set(files.map((f) => f.slice(0, -".json".length).toLowerCase()));
  for (const file of files) {
    const filePath = path.join(entitiesDir, file);
    let entity: { relationships?: Array<{ otherEntityName?: string; relationshipWithBuiltInEntity?: boolean }> };
    try {
      entity = JSON.parse(await readFile(filePath, "utf8"));
    } catch {
      continue;
    }
    let changed = false;
    for (const r of entity.relationships ?? []) {
      if (r.otherEntityName && !names.has(r.otherEntityName.toLowerCase()) && r.relationshipWithBuiltInEntity === undefined) {
        r.relationshipWithBuiltInEntity = true;
        changed = true;
      }
    }
    if (changed) await writeFile(filePath, JSON.stringify(entity, null, 2), "utf8");
  }
}

/**
 * Run `jhipster jdl` for the given JDL in an isolated temp directory and discard
 * it afterwards. Used for dry-run previews and validation so nothing in the real
 * project changes. The project's config/entities are copied in first (if present)
 * so the preview is faithful.
 */
export async function runJdlIsolated(opts: {
  jdl: string;
  /** Project to copy context from; may not exist (new-app preview). */
  contextDir?: string;
  extraArgs?: string[];
  onData?: OnData;
}): Promise<RunResult> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "jhipster-mcp-preview-"));
  try {
    if (opts.contextDir) {
      try {
        await access(opts.contextDir, constants.F_OK);
        // Generating entities edits the app's own files (CacheConfiguration, routes, i18n), so they must be there too
        await copyProjectSource(opts.contextDir, tempDir);
      } catch {
        /* contextDir missing (e.g. brand-new app) — nothing to copy */
      }
    }
    const filename = "preview.jdl";
    await writeFile(path.join(tempDir, filename), opts.jdl, "utf8");
    return await runJhipster({
      cwd: tempDir,
      args: ["jdl", filename, ...BASE_ARGS, "--skip-install", ...(opts.extraArgs ?? [])],
      onData: opts.onData,
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * Synthesize the project's current JDL via `jhipster export-jdl`, run in an
 * isolated temp copy so the project directory is never written to. The project's
 * `.yo-rc.json` + `.jhipster/` are copied in first (export-jdl reads them), then
 * the generated `.jdl` is read back and the temp dir discarded.
 */
export async function exportJdlIsolated(contextDir: string): Promise<{ jdl: string; result: RunResult }> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "jhipster-mcp-export-"));
  try {
    await copyProjectContext(contextDir, tempDir);
    await markBuiltInRelationships(tempDir);
    const outFile = "export.jdl";
    const result = await runJhipster({
      cwd: tempDir,
      args: ["export-jdl", outFile, "--force"],
    });
    let jdl = "";
    try {
      jdl = await readFile(path.join(tempDir, outFile), "utf8");
    } catch {
      /* export-jdl produced no file (e.g. not a JHipster project) */
    }
    return { jdl, result };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export interface RegenResult {
  /** Temp dir containing the regenerated project. Caller MUST `rm` it when done. */
  dir: string;
  exportResult: RunResult;
  regenResult: RunResult;
  /** True when export-jdl produced a usable JDL to regenerate from. */
  exported: boolean;
}

/**
 * Regenerate a project from its own model into a throwaway temp dir, optionally
 * with a different generator version (via npx), for an upgrade preview. Copies
 * the project's `.yo-rc.json` + `.jhipster/`, runs `export-jdl` to capture the
 * model, then `jhipster jdl` to regenerate. The temp dir is returned (not
 * deleted) so the caller can diff it against the current project.
 */
export async function regenerateProjectIsolated(opts: {
  contextDir: string;
  generatorVersion?: string;
  onData?: OnData;
}): Promise<RegenResult> {
  const dir = await mkdtemp(path.join(tmpdir(), "jhipster-mcp-regen-"));
  try {
    return await regenerateInto(dir, opts);
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

async function regenerateInto(
  dir: string,
  opts: { contextDir: string; generatorVersion?: string; onData?: OnData },
): Promise<RegenResult> {
  await copyProjectContext(opts.contextDir, dir);
  await markBuiltInRelationships(dir);
  const jdlFile = "upgrade-preview.jdl";

  const exportResult = await runJhipster({
    cwd: dir,
    args: ["export-jdl", jdlFile, "--force"],
    generatorVersion: opts.generatorVersion,
    onData: opts.onData,
  });

  let exported = false;
  try {
    await access(path.join(dir, jdlFile), constants.F_OK);
    exported = true;
  } catch {
    /* nothing exported (e.g. not a JHipster project) */
  }

  let regenResult = exportResult;
  if (exported) {
    regenResult = await runJhipster({
      cwd: dir,
      args: ["jdl", jdlFile, ...BASE_ARGS, "--skip-install"],
      generatorVersion: opts.generatorVersion,
      onData: opts.onData,
    });
  }

  return { dir, exportResult, regenResult, exported };
}

/**
 * Persist the JDL and apply it via `jhipster jdl`, or (when `dryRun`) generate in
 * an isolated copy and discard it. Centralises the branching shared by every
 * JDL-applying tool.
 */
/**
 * JHipster validates a JDL file on its own, so a relationship or option that mentions an entity the project already
 * has fails ("X is not declared") or is silently dropped. Merge the project's model in first, unless the JDL defines
 * an application (then it describes the whole app itself) or the project has no entities yet.
 */
export async function withProjectModel(projectDir: string, jdl: string): Promise<MergeResult> {
  if (splitJdl(jdl).some((s) => s.kind === "application")) return { jdl, merged: [] };
  const entities = await readdir(path.join(projectDir, ".jhipster")).catch(() => [] as string[]);
  if (!entities.some((f) => f.endsWith(".json"))) return { jdl, merged: [] };
  const exported = await exportJdlIsolated(projectDir);
  if (exported.result.exitCode !== 0 || !exported.jdl.trim()) {
    throw new Error(
      `Couldn't read the project's entities with jhipster export-jdl (exit ${exported.result.exitCode}), and JHipster needs them to apply JDL that refers to existing entities.\n${exported.result.stderr.trim().slice(-1500)}`,
    );
  }
  return mergeProjectModel(exported.jdl, jdl);
}

// A file name in the project's root folder, so the JDL can't be written anywhere else
export const JDL_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.jdl$/;

export async function applyJdl(opts: ApplyJdlOptions): Promise<ApplyJdlResult> {
  assertWithinRoot(opts.workingDirectory);
  if (opts.filename !== undefined && !JDL_FILENAME.test(opts.filename)) {
    throw new Error(`Invalid JDL filename "${opts.filename}": use a name like app.jdl, without folders.`);
  }
  const configIssues = checkConfigValues(opts.jdl);
  if (configIssues.length) throw new Error(`Nothing was generated.\n${configIssues.join("\n")}`);
  const { jdl, merged: mergedEntities } = await withProjectModel(opts.workingDirectory, opts.jdl);
  // Blueprint flags ride alongside any caller-supplied extra args.
  const extraArgs = [...buildBlueprintsArgs(opts.blueprints), ...(opts.extraArgs ?? [])];

  if (opts.dryRun) {
    const result = await runJdlIsolated({
      jdl,
      contextDir: opts.workingDirectory,
      extraArgs,
      onData: opts.onData,
    });
    return { ...result, projectDir: opts.workingDirectory, dryRun: true, mergedEntities };
  }

  // Snapshot the pristine project before writing the JDL or running --force,
  // so a bad generation is one restore away. Skipped on dry runs (no writes).
  const backupPath = opts.backup ? await backupProject(opts.workingDirectory) : undefined;

  // JHipster only reads JDL files inside the project (it treats other paths as samples to download)
  const filename = opts.filename ?? `.jhipster-mcp-${randomUUID().slice(0, 8)}.jdl`;
  const file = path.join(opts.workingDirectory, filename);
  await writeFile(file, jdl, "utf8");
  try {
    const result = await runJhipster({
      cwd: opts.workingDirectory,
      args: ["jdl", filename, ...BASE_ARGS, ...extraArgs],
      onData: opts.onData,
    });
    const jdlPath = opts.filename ? file : undefined;
    return { ...result, projectDir: opts.workingDirectory, jdlPath, dryRun: false, backupPath, mergedEntities };
  } finally {
    if (!opts.filename) await rm(file, { force: true });
  }
}

// Warnings that send agents the wrong way, with what to do instead
const WARNING_NOTES: Array<[RegExp, string]> = [
  [/paginate option is deprecated/, " (Keep paginate: the JDL parser in this JHipster version doesn't accept pagination yet.)"],
  [
    /definitions as it is using a built-in Entity/,
    " (Nothing to fix: JHipster only skips adding a back-reference to the built-in entity. The entity and its relationship are generated.)",
  ],
];

// Keys people (and agents) copy from .yo-rc.json that JDL derives from other options instead
const DERIVED_KEYS: Record<string, string> = {
  packageFolder: "JHipster derives it from packageName (e.g. packageName org.jhipster.health).",
};

/**
 * JHipster 9 rejects an unknown application config key with "Found an invalid token 'x'" (and 10 with "Unknown
 * application option: x"), which doesn't say the key is the problem. Explain it when the key is in the JDL's config.
 */
function unknownKeyHint(jdl: string, result: RunResult): string {
  if (result.exitCode === 0) return "";
  const output = `${result.stdout}\n${result.stderr}`;
  const key = /invalid token '(\w+)'/.exec(output)?.[1] ?? /Unknown application option: (\w+)/.exec(output)?.[1];
  if (!key || !/\bconfig\s*\{/.test(jdl) || !new RegExp(`^\\s*${key}\\s`, "m").test(jdl)) return "";
  return `\n\n"${key}" isn't a JDL application config option. ${DERIVED_KEYS[key] ?? "Remove it, or check the option names in the jhipster://docs/jdl-grammar resource."}`;
}

/**
 * Render an apply result for a tool response. `echoJdl` controls whether the
 * (server-built) JDL is shown back — useful for granular tools where the agent
 * did not author the JDL directly.
 */
export function formatApplyResult(
  jdl: string,
  result: ApplyJdlResult,
  echoJdl: boolean,
): string {
  const note = result.dryRun
    ? "Dry run — generated in an isolated copy and discarded; your project was not modified. Preview below.\n\n"
    : "";
  const body = echoJdl
    ? `${result.dryRun ? "Validated JDL" : "Applied JDL"}:\n${jdl}\n\n${formatRunResult(result)}`
    : formatRunResult(result);

  const summary = summarizeChanges(parseFileChanges(`${result.stdout}\n${result.stderr}`));
  const projectDir = result.projectDir;
  const backup = result.backupPath
    ? `\n\nBackup taken before this run: ${result.backupPath}\n` +
      `To roll back, restore it over the project (this also deletes files the run added) and remove the backup:\n` +
      `  rsync -a --delete ${[...BACKUP_EXCLUDES].map((d) => `--exclude=/${d}`).join(" ")} "${result.backupPath}/" "${projectDir}/" && rm -rf "${result.backupPath}"`
    : "";

  const merged = result.mergedEntities.length
    ? `\n\nIncluded the project's existing entities (${result.mergedEntities.join(", ")}) so JHipster could resolve references to them. ${result.jdlPath ? `The full JDL is in ${result.jdlPath}.` : ""}`.trimEnd()
    : "";

  const warnings = parseWarnings(`${result.stdout}\n${result.stderr}`);
  const status = `${result.exitCode === 0 ? "Succeeded" : "Failed"} (exit ${result.exitCode}). ${summary}${warnings.length ? ` ${warnings.length} warning${warnings.length === 1 ? "" : "s"}:\n${warnings.map((w) => `- ${w}${WARNING_NOTES.find(([re]) => re.test(w))?.[1] ?? ""}`).join("\n")}` : ""}`;

  return `${status}\n\n${note}${body}${merged}${unknownKeyHint(jdl, result)}${backup}`;
}
