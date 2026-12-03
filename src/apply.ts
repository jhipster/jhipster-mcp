import { existsSync } from "node:fs";
import { writeFile, readFile, readdir, mkdtemp, rm, cp, access, realpath, constants } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { changesEntities, mergeProjectModel, splitJdl, type MergeResult } from "./jdl/merge.js";
import { runJhipster, formatRunResult, type RunResult } from "./jhipster.js";
import { parseFileChanges, summarizeChanges } from "./result.js";
import { buildBlueprintsArgs } from "./jdl/builders.js";
import { assertWithinRoot } from "./config.js";
import type { OnData } from "./progress.js";

const BASE_ARGS = ["--force", "--skip-git"];

/** The generator context that `export-jdl` reads, copied into the export and upgrade-preview temp dirs. */
const CONTEXT_ENTRIES = [".yo-rc.json", ".jhipster"];

/**
 * Folders left out of project copies (backups, dry runs and validation), at any depth: large, regenerable, and never
 * read by the generator.
 */
const COPY_EXCLUDES = new Set(["node_modules", ".git", ".gradle", ".angular"]);

/**
 * Build output folders, left out of project copies when they sit next to a build file. A source package can also be
 * called `build` or `dist`, so the name alone isn't enough below the top level.
 */
const BUILD_OUTPUTS = new Set(["target", "build", "dist"]);
const BUILD_FILES = ["pom.xml", "build.gradle", "build.gradle.kts", "package.json"];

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
  /** The JDL JHipster ran, when the project's model was merged in. */
  mergedJdl?: string;
  /**
   * When the project's model was merged in, the only entities whose code was regenerated. Undefined when every
   * entity was, because the project uses incremental changelogs.
   */
  regeneratedEntities?: string[];
}

/**
 * Snapshot a project directory into a fresh temp dir before a destructive run,
 * skipping large regenerable folders (see [[excludedFromCopy]]). Returns the backup's
 * absolute path so callers can surface a rollback instruction. No git involved —
 * this is the server's no-git safety net for `--force` overwrites.
 */
export async function backupProject(projectDir: string): Promise<string> {
  const base = path.basename(projectDir) || "project";
  const dest = await mkdtemp(path.join(tmpdir(), `jhipster-mcp-backup-${base}-`));
  await copyProjectSource(projectDir, dest);
  return dest;
}

function excludedFromCopy(src: string): boolean {
  const name = path.basename(src);
  if (COPY_EXCLUDES.has(name)) return true;
  if (!BUILD_OUTPUTS.has(name)) return false;
  const parent = path.dirname(src);
  return BUILD_FILES.some((f) => existsSync(path.join(parent, f)));
}

/**
 * Copy a project without its large, regenerable folders. A symlinked project directory is resolved first. With
 * `dereference`, symlinks inside it are copied as the files they point to, so writes to the copy can't reach the
 * project through them.
 */
async function copyProjectSource(projectDir: string, dest: string, opts: { dereference?: boolean } = {}): Promise<void> {
  const root = await realpath(projectDir);
  await cp(root, dest, {
    recursive: true,
    dereference: opts.dereference ?? false,
    filter: (src) => src === root || !excludedFromCopy(src),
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
 * Run `jhipster jdl` for the given JDL in an isolated temp directory and discard
 * it afterwards. Used for dry-run previews and validation so nothing in the real
 * project changes. The project is copied in first (if it exists), without its
 * regenerable folders, so the preview is faithful.
 */
export async function runJdlIsolated(opts: {
  jdl: string;
  /** Project to copy into the temp dir; may not exist (new-app preview). */
  contextDir?: string;
  extraArgs?: string[];
  /** Regenerate only these entities, as `applyJdl` does for JDL merged with the project's model. */
  regenerate?: string[];
  onData?: OnData;
}): Promise<RunResult & { regenerated?: string[] }> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "jhipster-mcp-preview-"));
  try {
    const exists = opts.contextDir
      ? await access(opts.contextDir, constants.F_OK).then(() => true, () => false)
      : false;
    // A missing contextDir is a brand-new app, with nothing to copy
    if (opts.contextDir && exists) {
      try {
        // Generating entities edits the app's own files (CacheConfiguration, routes, i18n), so they must be there too
        await copyProjectSource(opts.contextDir, tempDir, { dereference: true });
      } catch (err) {
        throw new Error(`Couldn't copy ${opts.contextDir} into a temp folder for the preview: ${(err as Error).message}`);
      }
    }
    const filename = "preview.jdl";
    await writeFile(path.join(tempDir, filename), opts.jdl, "utf8");
    return await runJdlFile({
      cwd: tempDir,
      filename,
      extraArgs: ["--skip-install", ...(opts.extraArgs ?? [])],
      regenerate: opts.regenerate,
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
  await copyProjectContext(opts.contextDir, dir);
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
 * JHipster validates a JDL file on its own, so a relationship or option that mentions an entity the project already
 * has fails ("X is not declared") or is silently dropped. Merge the project's model in first, unless the JDL defines
 * an application (then it describes the whole app itself), only describes deployments, or the project has no
 * entities yet. JDL this server can't split is passed through unmerged, so JHipster reports where it's wrong.
 */
export async function withProjectModel(projectDir: string, jdl: string): Promise<MergeResult> {
  const unmerged = { jdl, merged: [], touched: [] };
  let statements;
  try {
    statements = splitJdl(jdl);
  } catch {
    return unmerged;
  }
  if (statements.some((s) => s.kind === "application") || !changesEntities(statements)) return unmerged;
  const entities = await readdir(path.join(projectDir, ".jhipster")).catch(() => [] as string[]);
  if (!entities.some((f) => f.endsWith(".json"))) return unmerged;
  const exported = await exportJdlIsolated(projectDir);
  if (exported.result.exitCode !== 0) {
    throw new Error(
      `Couldn't read the project's entities with jhipster export-jdl (exit ${exported.result.exitCode}), and JHipster needs them to apply JDL that refers to existing entities.\n${exported.result.stderr.trim().slice(-1500)}`,
    );
  }
  if (!exported.jdl.trim()) {
    throw new Error(
      `jhipster export-jdl produced no JDL for ${projectDir}, and JHipster needs the project's entities to apply JDL that refers to them.\n${`${exported.result.stdout}\n${exported.result.stderr}`.trim().slice(-1500)}`,
    );
  }
  return mergeProjectModel(exported.jdl, jdl);
}

/**
 * The entities to pass to `jhipster entities`: `names` plus every entity they reference, following relationships in
 * `.jhipster/`. JHipster 9.4 fails with "could not find the entity" when it regenerates an entity without the
 * entities it references.
 */
async function withReferencedEntities(entitiesDir: string, names: string[]): Promise<string[]> {
  const files = new Map(
    (await readdir(entitiesDir).catch(() => [] as string[]))
      .filter((f) => f.endsWith(".json"))
      .map((f) => [f.slice(0, -".json".length).toLowerCase(), f] as const),
  );
  const result: string[] = [];
  const seen = new Set<string>();
  const queue = [...names];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    result.push(name);
    const file = files.get(name.toLowerCase());
    if (!file) continue;
    let entity: unknown;
    try {
      entity = JSON.parse(await readFile(path.join(entitiesDir, file), "utf8"));
    } catch {
      continue;
    }
    const relationships = (entity as { relationships?: unknown } | null)?.relationships;
    for (const r of Array.isArray(relationships) ? relationships : []) {
      const target = (r as { otherEntityName?: unknown } | null)?.otherEntityName;
      const targetFile = typeof target === "string" ? files.get(target.toLowerCase()) : undefined;
      if (targetFile) queue.push(targetFile.slice(0, -".json".length));
    }
  }
  return result;
}

/**
 * Run `jhipster jdl <filename>` in `cwd`. With `regenerate`, the JDL holds the project's whole model, and a plain
 * `jhipster jdl` would regenerate, with `--force`, every entity it declares. So it's applied in two steps:
 * `jhipster jdl --json-only` updates `.jhipster/`, the other entities' files are put back as they were, then
 * `jhipster entities` regenerates the code of those entities and the ones they reference. If either step fails,
 * `.jhipster/` is put back as it was. Returns the entities whose code was regenerated.
 */
async function runJdlFile(opts: {
  cwd: string;
  filename: string;
  extraArgs: string[];
  regenerate?: string[];
  onData?: OnData;
}): Promise<RunResult & { regenerated?: string[] }> {
  const jdlArgs = ["jdl", opts.filename, ...BASE_ARGS, ...opts.extraArgs];
  if (!opts.regenerate) {
    return runJhipster({ cwd: opts.cwd, args: jdlArgs, onData: opts.onData });
  }

  const regenerate = new Set(opts.regenerate.map((n) => n.toLowerCase()));
  const entitiesDir = path.join(opts.cwd, ".jhipster");
  const listJson = async () => (await readdir(entitiesDir).catch(() => [] as string[])).filter((f) => f.endsWith(".json"));
  const before = await listJson();
  const saved = new Map(await Promise.all(before.map(async (f) => [f, await readFile(path.join(entitiesDir, f))] as const)));
  const restore = async (all: boolean) => {
    for (const [f, content] of saved) {
      if (all || !regenerate.has(f.slice(0, -".json".length).toLowerCase())) await writeFile(path.join(entitiesDir, f), content);
    }
    if (all) {
      for (const f of await listJson()) if (!saved.has(f)) await rm(path.join(entitiesDir, f), { force: true });
    }
  };

  const json = await runJhipster({ cwd: opts.cwd, args: [...jdlArgs, "--json-only"], onData: opts.onData });
  if (json.exitCode !== 0) {
    await restore(true);
    return json;
  }
  await restore(false);
  if (opts.regenerate.length === 0) return { ...json, regenerated: [] };

  // `entities` rejects --skip-git; with no names it would regenerate every entity, hence the check above
  const names = await withReferencedEntities(entitiesDir, opts.regenerate);
  const code = await runJhipster({
    cwd: opts.cwd,
    args: ["entities", ...names, "--force", ...opts.extraArgs],
    onData: opts.onData,
  });
  if (code.exitCode !== 0) await restore(true);
  const failed = code.exitCode !== 0 ? "\n[jhipster-mcp] Regenerating the entities failed, so .jhipster/ was put back as it was." : "";
  return {
    exitCode: code.exitCode,
    stdout: `${json.stdout}${code.stdout}`,
    stderr: `${json.stderr}${code.stderr}${failed}`,
    command: `${json.command} && ${code.command}`,
    regenerated: names,
  };
}

async function usesIncrementalChangelog(projectDir: string): Promise<boolean> {
  try {
    const config = JSON.parse(await readFile(path.join(projectDir, ".yo-rc.json"), "utf8"));
    return config?.["generator-jhipster"]?.incrementalChangelog === true;
  } catch {
    return false;
  }
}

/**
 * Persist the JDL and apply it via `jhipster jdl`, or (when `dryRun`) generate in
 * an isolated copy and discard it. Centralises the branching shared by every
 * JDL-applying tool.
 */
export async function applyJdl(opts: ApplyJdlOptions): Promise<ApplyJdlResult> {
  assertWithinRoot(opts.workingDirectory);
  const { jdl, merged: mergedEntities, touched } = await withProjectModel(opts.workingDirectory, opts.jdl);
  // Only JDL merged with the project's model needs the entities it changes picked out. An incremental changelog is
  // written by comparing with the entity files on disk, which the two-step apply has already updated.
  const regenerate =
    mergedEntities.length > 0 && !(await usesIncrementalChangelog(opts.workingDirectory)) ? touched : undefined;
  // Blueprint flags ride alongside any caller-supplied extra args.
  const extraArgs = [...buildBlueprintsArgs(opts.blueprints), ...(opts.extraArgs ?? [])];

  if (opts.dryRun) {
    const result = await runJdlIsolated({
      jdl,
      contextDir: opts.workingDirectory,
      extraArgs,
      regenerate,
      onData: opts.onData,
    });
    return {
      ...result,
      projectDir: opts.workingDirectory,
      dryRun: true,
      mergedEntities,
      mergedJdl: mergedEntities.length ? jdl : undefined,
      regeneratedEntities: result.regenerated,
    };
  }

  // Snapshot the pristine project before writing the JDL or running --force,
  // so a bad generation is one restore away. Skipped on dry runs (no writes).
  const backupPath = opts.backup ? await backupProject(opts.workingDirectory) : undefined;

  // JHipster only reads JDL files inside the project (it treats other paths as samples to download)
  const named = Boolean(opts.filename);
  const filename = named ? opts.filename! : `.jhipster-mcp-${randomUUID().slice(0, 8)}.jdl`;
  const file = path.join(opts.workingDirectory, filename);
  await writeFile(file, jdl, "utf8");
  try {
    const result = await runJdlFile({
      cwd: opts.workingDirectory,
      filename,
      extraArgs,
      regenerate,
      onData: opts.onData,
    });
    return {
      ...result,
      projectDir: opts.workingDirectory,
      jdlPath: named ? file : undefined,
      dryRun: false,
      backupPath,
      mergedEntities,
      mergedJdl: mergedEntities.length ? jdl : undefined,
      regeneratedEntities: result.regenerated,
    };
  } finally {
    // A failed cleanup mustn't hide the run's result, which may already have changed the project
    if (!named) await rm(file, { force: true }).catch(() => {});
  }
}

function regenerated(entities: string[] | undefined): string {
  if (!entities) {
    return "The project uses incremental Liquibase changelogs, which JHipster only writes when it applies the whole JDL in one run, so every entity in it was regenerated.";
  }
  return entities.length ? `Regenerated only ${entities.join(", ")}.` : "No entity code was regenerated.";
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
    ? `${result.dryRun ? "Validated JDL" : result.mergedEntities.length ? "Requested JDL" : "Applied JDL"}:\n${jdl}\n\n${formatRunResult(result)}`
    : formatRunResult(result);

  const summary = summarizeChanges(parseFileChanges(`${result.stdout}\n${result.stderr}`));
  const projectDir = result.projectDir;
  const backup = result.backupPath
    ? `\n\nBackup taken before this run: ${result.backupPath}\n` +
      `To roll back, restore it over the project and remove the backup:\n` +
      `  cp -R "${result.backupPath}/." "${projectDir}/" && rm -rf "${result.backupPath}"`
    : "";

  const merged = result.mergedEntities.length
    ? `\n\nIncluded the project's existing entities (${result.mergedEntities.join(", ")}) so JHipster could resolve references to them. ${regenerated(result.regeneratedEntities)} ${result.jdlPath ? `The full JDL is in ${result.jdlPath}.` : ""}`.trimEnd()
    : "";
  // The merged JDL isn't saved, so show what JHipster parsed when it fails
  const ran =
    result.exitCode !== 0 && result.mergedJdl && !result.jdlPath
      ? `\n\nThe JDL JHipster ran, with the project's model merged in:\n${result.mergedJdl}`
      : "";
  const temporary =
    !result.dryRun && !result.jdlPath ? "\n\nThe JDL file in the command above was temporary and has been removed." : "";

  return `${note}${body}\n\n${summary}${merged}${ran}${temporary}${backup}`;
}
