import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export interface EntityField {
  name: string;
  type: string;
  validations?: string[];
}

export interface EntityDef {
  name: string;
  fields?: EntityField[];
  options?: Record<string, string | number | boolean>;
}

const ENTITY_NAME = /^[A-Z][A-Za-z0-9]*$/;
const FIELD_NAME = /^[a-z][A-Za-z0-9]*$/;
const TYPE_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

function assertEntityName(name: string): void {
  if (!ENTITY_NAME.test(name)) {
    throw new Error(
      `Invalid entity name "${name}": must start with uppercase and contain only [A-Za-z0-9]`,
    );
  }
}

function assertFieldName(name: string): void {
  if (!FIELD_NAME.test(name)) {
    throw new Error(
      `Invalid field name "${name}": must start with lowercase and contain only [A-Za-z0-9]`,
    );
  }
}

function assertTypeName(name: string): void {
  if (!TYPE_NAME.test(name)) {
    throw new Error(`Invalid type "${name}": must match /^[A-Za-z][A-Za-z0-9]*$/`);
  }
}

export function buildEntityJdl(entity: EntityDef): string {
  assertEntityName(entity.name);
  const lines: string[] = [`entity ${entity.name} {`];
  for (const f of entity.fields ?? []) {
    assertFieldName(f.name);
    assertTypeName(f.type);
    const validations = (f.validations ?? []).join(" ");
    lines.push(`  ${f.name} ${f.type}${validations ? ` ${validations}` : ""}`);
  }
  lines.push("}");
  if (entity.options) {
    for (const [key, value] of Object.entries(entity.options)) {
      lines.push(`${key} ${entity.name} with ${String(value)}`);
    }
  }
  return lines.join("\n");
}

export type RelationshipKind =
  | "OneToOne"
  | "OneToMany"
  | "ManyToOne"
  | "ManyToMany";

export interface RelationshipDef {
  kind: RelationshipKind;
  from: { entity: string; field: string; required?: boolean; displayField?: string };
  to: { entity: string; field?: string; required?: boolean };
}

const BUILT_IN_ENTITIES = new Set(["User", "Authority"]);

export function buildRelationshipJdl(rel: RelationshipDef): string {
  assertEntityName(rel.from.entity);
  assertEntityName(rel.to.entity);
  assertFieldName(rel.from.field);
  if (rel.to.field) assertFieldName(rel.to.field);
  if (rel.from.displayField) assertFieldName(rel.from.displayField);
  const display = rel.from.displayField ? `(${rel.from.displayField})` : "";
  const left = `${rel.from.entity}{${rel.from.field}${display}${rel.from.required ? " required" : ""}}`;
  const right = rel.to.field
    ? `${rel.to.entity}{${rel.to.field}${rel.to.required ? " required" : ""}}`
    : rel.to.entity;
  // JHipster's own entities must be marked, or JDL reports them as undeclared
  const builtIn = BUILT_IN_ENTITIES.has(rel.to.entity) ? " with builtInEntity" : "";
  return `relationship ${rel.kind} {\n  ${left} to ${right}${builtIn}\n}`;
}

export interface ApplicationConfig {
  baseName: string;
  applicationType?: "monolith" | "gateway" | "microservice";
  authenticationType?: "jwt" | "oauth2" | "session";
  databaseType?: "sql" | "mongodb" | "cassandra" | "couchbase" | "neo4j" | "no";
  prodDatabaseType?: string;
  devDatabaseType?: string;
  clientFramework?: "angular" | "react" | "vue" | "no";
  buildTool?: "maven" | "gradle";
  packageName?: string;
  serverPort?: number;
  serviceDiscoveryType?: "eureka" | "consul" | "no";
  [k: string]: string | number | boolean | undefined;
}

const BASE_NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const PACKAGE = /^[a-z]+(\.[a-z][a-z0-9]*)*$/;

export function buildApplicationJdl(cfg: ApplicationConfig): string {
  if (!BASE_NAME.test(cfg.baseName)) {
    throw new Error(`Invalid baseName "${cfg.baseName}"`);
  }
  if (cfg.packageName && !PACKAGE.test(cfg.packageName)) {
    throw new Error(`Invalid packageName "${cfg.packageName}"`);
  }
  const lines: string[] = ["application {", "  config {"];
  for (const [key, value] of Object.entries(cfg)) {
    if (value === undefined) continue;
    const rendered =
      typeof value === "string" && !/^[A-Za-z0-9_.-]+$/.test(value)
        ? JSON.stringify(value)
        : String(value);
    lines.push(`    ${key} ${rendered}`);
  }
  lines.push("  }", "}");
  return lines.join("\n");
}

export interface OptionEntry {
  option: string;
  value?: string | number | boolean;
  entities?: string[];
  except?: string[];
}

const OPTION_KEY = /^[a-zA-Z][a-zA-Z0-9]*$/;

export function buildOptionJdl(opt: OptionEntry): string {
  if (!OPTION_KEY.test(opt.option)) {
    throw new Error(`Invalid option key "${opt.option}"`);
  }
  const target =
    !opt.entities || opt.entities.length === 0 || opt.entities.includes("*")
      ? "*"
      : opt.entities.map((e) => {
          assertEntityName(e);
          return e;
        }).join(", ");
  const except =
    opt.except && opt.except.length > 0
      ? ` except ${opt.except.map((e) => {
          assertEntityName(e);
          return e;
        }).join(", ")}`
      : "";
  if (opt.value === undefined) {
    return `${opt.option} ${target}${except}`;
  }
  return `${opt.option} ${target} with ${String(opt.value)}${except}`;
}

/**
 * Cheap, dependency-free lint of raw JDL. Catches the obvious mistakes (empty
 * input, unbalanced braces, config values JHipster doesn't accept) instantly and
 * without spawning `jhipster` — useful both as a fast-fail and when the CLI is
 * unavailable. The config value check is skipped when the JDL or the project
 * declares blueprints, since a blueprint can add its own values. Deeper semantic
 * validation is delegated to the generator via a dry run.
 */
export function quickLintJdl(jdl: string, opts: { projectUsesBlueprints?: boolean } = {}): string[] {
  const issues: string[] = [];
  if (jdl.trim().length === 0) {
    issues.push("JDL is empty.");
    return issues;
  }
  let depth = 0;
  for (const ch of jdl) {
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth < 0) {
        issues.push("Unbalanced braces: a '}' appears with no matching '{'.");
        return issues;
      }
    }
  }
  if (depth > 0) {
    issues.push(`Unbalanced braces: ${depth} '{' left unclosed.`);
  }
  if (opts.projectUsesBlueprints || jdlDeclaresBlueprints(jdl)) return issues;
  return [...issues, ...checkConfigValues(jdl)];
}

/**
 * The values generator-jhipster accepts for config keys whose mistakes cost the most, from the `choices` in its
 * `command.ts` files. Its JDL parser takes any value, so `databaseType postgresql` only fails partway through
 * generation, and the bad value stays in .yo-rc.json. `angularX` is the pre-JHipster 8 name for angular, which the
 * client generator still rewrites to `angular`.
 */
const CONFIG_CHOICES: Record<string, string[]> = {
  applicationType: ["monolith", "gateway", "microservice"],
  authenticationType: ["jwt", "oauth2", "session"],
  databaseType: ["sql", "mongodb", "couchbase", "cassandra", "neo4j", "no"],
  clientFramework: ["angular", "react", "vue", "no", "angularX"],
  buildTool: ["maven", "gradle"],
};

const CONFIG_HINTS: Record<string, string> = {
  databaseType: " For PostgreSQL, MySQL, MariaDB, Oracle or MSSQL, use databaseType sql and set prodDatabaseType.",
};

/**
 * Blank out line and block comments, keeping newlines, double-quoted strings and `pattern(/.../)` regexes, so a
 * comment can't look like config.
 */
export function stripJdlComments(jdl: string): string {
  let out = "";
  let i = 0;
  while (i < jdl.length) {
    const ch = jdl[i]!;
    const regex = ch === "/" && out.trimEnd().endsWith("(");
    if (ch === '"' || regex) {
      let j = i + 1;
      while (j < jdl.length && jdl[j] !== ch) j += jdl[j] === "\\" ? 2 : 1;
      out += jdl.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "/" && jdl[i + 1] === "/") {
      while (i < jdl.length && jdl[i] !== "\n") i += 1;
    } else if (ch === "/" && jdl[i + 1] === "*") {
      const close = jdl.indexOf("*/", i + 2);
      const end = close === -1 ? jdl.length : close + 2;
      out += jdl.slice(i, end).replace(/[^\n]/g, " ");
      i = end;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** The bodies of the JDL's application `config { ... }` blocks, with comments removed. */
function configBlocks(jdl: string): string[] {
  return [...stripJdlComments(jdl).matchAll(/\bconfig\s*\{([^}]*)\}/g)].map((m) => m[1]!);
}

/** Whether any application config in the JDL names at least one blueprint. */
export function jdlDeclaresBlueprints(jdl: string): boolean {
  return configBlocks(jdl).some((block) => /(?<![\w-])blueprints\s*\[\s*[^\]\s]/.test(block));
}

/**
 * Values in the JDL's application config blocks that core JHipster doesn't accept. Every occurrence of a key is
 * checked. A blueprint can add its own values, so callers decide whether these refuse the run or only warn.
 */
export function checkConfigValues(jdl: string): string[] {
  const issues: string[] = [];
  for (const block of configBlocks(jdl)) {
    for (const [key, choices] of Object.entries(CONFIG_CHOICES)) {
      for (const match of block.matchAll(new RegExp(`(?<![\\w"-])${key}\\s+"?([^\\s",}]+)`, "g"))) {
        const value = match[1]!;
        if (!choices.includes(value)) {
          issues.push(`${key} ${value} isn't a value JHipster accepts. Use one of: ${choices.join(", ")}.${CONFIG_HINTS[key] ?? ""}`);
        }
      }
    }
  }
  return issues;
}

/**
 * Application-config decisions this server can elicit when a JDL `application`
 * block leaves them unspecified (JHipster would otherwise silently default them).
 * The option lists are the single source of truth shared by the elicitation
 * schema, the answer→JDL mapping and the cancel hint.
 */
// The database isn't asked about: JHipster defaults to SQL with PostgreSQL, and a NoSQL
// prodDatabaseType is completed by addImpliedDatabaseType instead.
export type ElicitableConfigKey = "authentication" | "clientFramework";

export const AUTH_OPTIONS = ["jwt", "oauth2", "session"] as const;
export const CLIENT_OPTIONS = ["angular", "react", "vue", "none"] as const;

/** prodDatabaseType values that need a matching databaseType; JHipster defaults databaseType to sql and fails on these. */
const NOSQL_DATABASES = new Set(["mongodb", "cassandra", "couchbase", "neo4j"]);

const APP_BLOCK = /\bapplication\s*\{/g;
const CONFIG_OPEN = /\bconfig\s*\{/g;

/** Body of the `config {` block opening at `openEnd` (just past its `{`), with comments removed. */
function configBody(jdl: string, openEnd: number): string {
  let depth = 1;
  let i = openEnd;
  for (; i < jdl.length && depth > 0; i++) {
    if (jdl[i] === "{") depth += 1;
    else if (jdl[i] === "}") depth -= 1;
  }
  const end = depth === 0 ? i - 1 : jdl.length;
  return jdl
    .slice(openEnd, end)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");
}

function configValue(body: string, key: string): string | undefined {
  return new RegExp(`\\b${key}\\s+([A-Za-z0-9_]+)`).exec(body)?.[1];
}

export interface AppConfigAnalysis {
  /** How many `application { ... }` blocks the JDL declares. */
  appBlockCount: number;
  /** Whether there's a `config { ... }` block to inject into. */
  hasConfigBlock: boolean;
  /** Which elicitable keys the first config block leaves to JHipster's defaults. */
  missing: ElicitableConfigKey[];
}

/**
 * Detect, without a full parse, how many app blocks exist and which key config decisions
 * the first `config { }` block leaves unspecified. clientFramework isn't reported for a
 * microservice or a `skipClient true` app, where JHipster's default is `no`.
 */
export function analyzeAppConfig(jdl: string): AppConfigAnalysis {
  const appBlockCount = (jdl.match(APP_BLOCK) ?? []).length;
  const open = new RegExp(CONFIG_OPEN.source).exec(jdl);
  const missing: ElicitableConfigKey[] = [];
  if (!open) return { appBlockCount, hasConfigBlock: false, missing };
  const body = configBody(jdl, open.index + open[0].length);
  if (configValue(body, "authenticationType") === undefined) missing.push("authentication");
  const noClient =
    configValue(body, "applicationType") === "microservice" || configValue(body, "skipClient") === "true";
  if (!noClient && configValue(body, "clientFramework") === undefined) missing.push("clientFramework");
  return { appBlockCount, hasConfigBlock: true, missing };
}

/**
 * Add `databaseType <db>` to every config block that sets a NoSQL `prodDatabaseType` but no
 * `databaseType`. JHipster otherwise defaults databaseType to sql and the run fails with
 * "Database data not found for database mongodb".
 */
export function addImpliedDatabaseType(jdl: string): string {
  const inserts: Array<{ at: number; line: string }> = [];
  for (const m of jdl.matchAll(CONFIG_OPEN)) {
    const at = m.index + m[0].length;
    const body = configBody(jdl, at);
    const prod = configValue(body, "prodDatabaseType");
    if (prod && NOSQL_DATABASES.has(prod) && configValue(body, "databaseType") === undefined) {
      inserts.push({ at, line: `\n    databaseType ${prod}` });
    }
  }
  let out = jdl;
  for (const { at, line } of inserts.reverse()) out = out.slice(0, at) + line + out.slice(at);
  return out;
}

/** Map elicited answers to JDL config lines. Unknown/blank values are ignored (defensive against a misbehaving client). */
export function configLinesFromAnswers(
  answers: Partial<Record<ElicitableConfigKey, string>>,
): string[] {
  const lines: string[] = [];
  const auth = answers.authentication;
  if (auth && (AUTH_OPTIONS as readonly string[]).includes(auth)) {
    lines.push(`authenticationType ${auth}`);
  }
  const client = answers.clientFramework;
  if (client && (CLIENT_OPTIONS as readonly string[]).includes(client)) {
    lines.push(`clientFramework ${client === "none" ? "no" : client}`);
  }
  return lines;
}

/** Insert config lines just inside the first `config {` block of the JDL. Returns the JDL unchanged if there's no such block or no lines. */
export function injectConfigLines(jdl: string, lines: string[]): string {
  if (lines.length === 0) return jdl;
  const m = /\bconfig\s*\{/.exec(jdl);
  if (!m) return jdl;
  const insertAt = m.index + m[0].length;
  const inserted = lines.map((l) => `\n    ${l}`).join("");
  return jdl.slice(0, insertAt) + inserted + jdl.slice(insertAt);
}

export interface DeploymentConfig {
  deploymentType: "docker-compose" | "kubernetes";
  /** App folder names to include in the deployment (resolved by JHipster). */
  appsFolders: string[];
  /** Additional deployment keys (dockerRepositoryName, kubernetesNamespace, …). */
  options?: Record<string, string | number | boolean | string[]>;
}

const DEPLOYMENT_TYPES = new Set(["docker-compose", "kubernetes"]);
const APP_FOLDER = /^[A-Za-z0-9._-]+$/; // folder name / simple relative segment
const SAFE_VALUE = /^[A-Za-z0-9_./@-]+$/; // unquoted JDL token; else JSON-quoted

// Deployment keys the JDL grammar types as STRING, which must be quoted even when the value is a plain word
const JDL_STRING_KEYS = new Set(["directoryPath", "dockerRepositoryName", "dockerPushCommand", "ingressDomain", "kubernetesStorageClassName", "adminPassword"]);
// Patterns JHipster's JDL validator applies to deployment values (lib/jdl/core/parsing/validator.ts)
const JDL_APPS_FOLDER = /^[A-Za-z]\w*$/;
const JDL_REPO_NAME = /^((?:https?:\/\/)?(?:[\w-]+\.)+[\w-]+(?:[:/?#][\w\-._~:/?#[\]@!$&'()*+,;=]*)?|[a-zA-Z0-9]+)$/;

function renderDeploymentValue(key: string, value: string | number | boolean): string {
  if (typeof value === "string" && (JDL_STRING_KEYS.has(key) || !SAFE_VALUE.test(value))) return JSON.stringify(value);
  return String(value);
}

/**
 * Reasons JHipster's JDL would reject the `deployment { ... }` block for this config, though the deployment
 * generators accept it. Empty when the block can go in a JDL file as is.
 */
export function deploymentJdlProblems(cfg: DeploymentConfig): string[] {
  const problems: string[] = [];
  const badFolders = cfg.appsFolders.filter((app) => !JDL_APPS_FOLDER.test(app));
  if (badFolders.length) {
    problems.push(`appsFolders names must start with a letter and hold only letters, digits and _ (${badFolders.join(", ")})`);
  }
  for (const key of ["dockerRepositoryName", "ingressDomain"]) {
    const value = cfg.options?.[key];
    if (typeof value === "string" && !JDL_REPO_NAME.test(value)) {
      problems.push(`${key} must be a domain or URL, or only letters and digits (${value})`);
    }
  }
  return problems;
}

/**
 * Build a `deployment { ... }` JDL block (the declarative, non-interactive way to
 * generate docker-compose / kubernetes config via `jhipster jdl`). Validates the
 * type, app-folder names, and every option value so nothing can smuggle in JDL.
 */
export function buildDeploymentJdl(cfg: DeploymentConfig): string {
  if (!DEPLOYMENT_TYPES.has(cfg.deploymentType)) {
    throw new Error(`Invalid deploymentType "${cfg.deploymentType}": expected docker-compose or kubernetes`);
  }
  if (!cfg.appsFolders || cfg.appsFolders.length === 0) {
    throw new Error("A deployment requires at least one entry in appsFolders.");
  }
  for (const app of cfg.appsFolders) {
    if (!APP_FOLDER.test(app) || app === "." || app === "..") {
      throw new Error(`Invalid appsFolders entry "${app}": expected a folder name like "store".`);
    }
  }
  const lines = [
    "deployment {",
    `  deploymentType ${cfg.deploymentType}`,
    `  appsFolders [${cfg.appsFolders.join(", ")}]`,
  ];
  for (const [key, value] of Object.entries(cfg.options ?? {})) {
    if (value === undefined) continue;
    if (!OPTION_KEY.test(key)) throw new Error(`Invalid deployment option key "${key}"`);
    if (Array.isArray(value)) {
      for (const v of value) {
        if (!SAFE_VALUE.test(String(v))) throw new Error(`Invalid value in "${key}": ${v}`);
      }
      lines.push(`  ${key} [${value.join(", ")}]`);
    } else {
      lines.push(`  ${key} ${renderDeploymentValue(key, value)}`);
    }
  }
  lines.push("}");
  return lines.join("\n");
}

// npm-package-name shape: optional @scope/, then name. Each segment must start
// with an alphanumeric (so a value can't begin with '-' and pose as a CLI flag).
const BLUEPRINT_NAME = /^(@[a-z0-9~][a-z0-9-._~]*\/)?[a-z0-9~][a-z0-9-._~]*$/;

/**
 * Build the `--blueprints a,b` argument pair for the generator, validating each
 * name (so a blueprint name can't smuggle in extra flags or shell metacharacters).
 * Returns `[]` when no blueprints are requested.
 */
export function buildBlueprintsArgs(names: string[] | undefined): string[] {
  const list = (names ?? []).map((n) => n.trim()).filter((n) => n.length > 0);
  if (list.length === 0) return [];
  for (const name of list) {
    if (!BLUEPRINT_NAME.test(name)) {
      throw new Error(
        `Invalid blueprint name "${name}": expected an npm package name like "kotlin" or "@scope/generator-jhipster-foo".`,
      );
    }
  }
  return ["--blueprints", list.join(",")];
}

export async function withTempJdlFile<T>(
  content: string,
  fn: (filePath: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "jhipster-mcp-"));
  const file = path.join(dir, "snippet.jdl");
  await writeFile(file, content, "utf8");
  try {
    return await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
