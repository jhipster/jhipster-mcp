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

// JHipster's JDL reader deletes everything from // to the end of a line, even inside strings and patterns,
// and its strings have no escapes, so every value written into JDL is checked against both.
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/** A JDL string literal. A value with a double quote, a line break or // can't be written safely, so it's rejected. */
function jdlString(value: string, what: string): string {
  if (value.includes('"') || LINE_BREAK.test(value) || value.includes("//")) {
    throw new Error(`Invalid ${what}: "${value}" can't contain double quotes, line breaks or //`);
  }
  return `"${value}"`;
}

const NAME_VALUE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** A value JDL reads as a name (dto with mapstruct) when it is one, and as a string ("../shared") otherwise. */
function jdlValue(value: string | number, what: string): string {
  if (typeof value === "number") return String(value);
  return NAME_VALUE.test(value) ? value : jdlString(value, what);
}

const NUMBER = String.raw`\(\s*-?\d+(?:\.\d+)?\s*\)`;
const INTEGER = String.raw`\(\s*\d+\s*\)`;
const SIMPLE_VALIDATION = String.raw`(?:required|unique|(?:min|max)${NUMBER}|(?:minlength|maxlength|minbytes|maxbytes)${INTEGER})`;
// One or more space-separated validations, such as "required" or "required unique minlength(2)"
const VALIDATIONS = new RegExp(String.raw`^${SIMPLE_VALIDATION}(?:\s+${SIMPLE_VALIDATION})*$`);
// JDL reads a pattern from its first / to the last / on the line, so the regex may contain / but not a line break.
// It can't start with * (that opens a /* comment) or contain // (the reader strips it).
const PATTERN = /^pattern\(\/(?!\*)[^\n\r\u2028\u2029]+\/\)$/;

function renderValidations(field: string, validations: string[]): string {
  const patterns = validations.filter((v) => v.trim().startsWith("pattern("));
  if (patterns.length > 1) {
    throw new Error(`Field "${field}" has ${patterns.length} patterns; JDL allows one per field.`);
  }
  for (const v of validations) {
    const ok = v.trim().startsWith("pattern(") ? PATTERN.test(v.trim()) && !v.includes("//") : VALIDATIONS.test(v.trim());
    if (!ok) {
      throw new Error(
        `Invalid validation "${v}" on field "${field}": use required, unique, min(n), max(n), minlength(n), maxlength(n), minbytes(n), maxbytes(n) or pattern(/regex/), where the regex has no line breaks or //`,
      );
    }
  }
  return validations.map((v) => v.trim()).join(" ");
}

function assertOptionKey(key: string): void {
  if (!OPTION_KEY.test(key)) {
    throw new Error(`Invalid option key "${key}"`);
  }
}

/** The JDL for an option. true is a unary option (readOnly Customer); false returns undefined, because JDL has no way to say "off". */
function optionJdl(key: string, target: string, value: string | number | boolean | undefined, except = ""): string | undefined {
  assertOptionKey(key);
  if (value === false) return undefined;
  if (value === undefined || value === true) return `${key} ${target}${except}`;
  return `${key} ${target} with ${jdlValue(value, `value for option "${key}"`)}${except}`;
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
    const validations = renderValidations(f.name, f.validations ?? []);
    lines.push(`  ${f.name} ${f.type}${validations ? ` ${validations}` : ""}`);
  }
  lines.push("}");
  if (entity.options) {
    for (const [key, value] of Object.entries(entity.options)) {
      const line = optionJdl(key, entity.name, value);
      if (line) lines.push(line);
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
    if (!OPTION_KEY.test(key)) throw new Error(`Invalid application config key "${key}"`);
    const rendered =
      typeof value === "string" && !/^[A-Za-z0-9_.-]+$/.test(value)
        ? jdlString(value, `value for config key "${key}"`)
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
  assertOptionKey(opt.option);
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
  const line = optionJdl(opt.option, target, opt.value, except);
  if (!line) {
    throw new Error(`Option "${opt.option}" can't be false: JDL turns an option on by naming it, so leave it out instead.`);
  }
  return line;
}

/**
 * Cheap, dependency-free structural lint of raw JDL. Catches the obvious
 * mistakes (empty input, unbalanced braces) instantly and without spawning
 * `jhipster` — useful both as a fast-fail and when the CLI is unavailable.
 * Curly braces are structural in JDL and never appear inside values, so this
 * check is free of false positives. Deeper semantic validation is delegated to
 * the generator via a dry run.
 */
export function quickLintJdl(jdl: string): string[] {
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
  return [...issues, ...checkConfigValues(jdl)];
}

/**
 * The values JHipster 9 accepts for config keys whose mistakes cost the most. Its JDL parser takes any value, so
 * `databaseType postgresql` only fails partway through generation, and the bad value stays in .yo-rc.json.
 */
const CONFIG_CHOICES: Record<string, string[]> = {
  applicationType: ["monolith", "gateway", "microservice"],
  authenticationType: ["jwt", "oauth2", "session"],
  databaseType: ["sql", "mongodb", "cassandra", "couchbase", "neo4j", "no"],
  clientFramework: ["angular", "react", "vue", "no"],
  buildTool: ["maven", "gradle"],
};

const CONFIG_HINTS: Record<string, string> = {
  databaseType: " For PostgreSQL, MySQL, MariaDB, Oracle or MSSQL, use databaseType sql and set prodDatabaseType.",
};

/** Problems with values in the JDL's application config blocks. */
export function checkConfigValues(jdl: string): string[] {
  const issues: string[] = [];
  for (const block of jdl.matchAll(/\bconfig\s*\{([^}]*)\}/g)) {
    for (const [key, choices] of Object.entries(CONFIG_CHOICES)) {
      const value = new RegExp(`\\b${key}\\s+"?([^\\s",]+)`).exec(block[1]!)?.[1];
      if (value !== undefined && !choices.includes(value)) {
        issues.push(`${key} ${value} isn't a value JHipster accepts. Use one of: ${choices.join(", ")}.${CONFIG_HINTS[key] ?? ""}`);
      }
    }
  }
  return issues;
}

/**
 * Application-config decisions this server can elicit when a JDL `application`
 * block leaves them unspecified (JHipster would otherwise silently default them).
 * The option lists are the single source of truth shared by the elicitation
 * schema and the answer→JDL mapping below.
 */
// The database isn't asked about: every database key is optional, and JHipster defaults to SQL with PostgreSQL
export type ElicitableConfigKey = "authentication" | "clientFramework";

export const AUTH_OPTIONS = ["jwt", "oauth2", "session"] as const;
export const CLIENT_OPTIONS = ["angular", "react", "vue", "none"] as const;

const APP_BLOCK = /\bapplication\s*\{/g;

export interface AppConfigAnalysis {
  /** How many `application { ... }` blocks the JDL declares. */
  appBlockCount: number;
  /** Whether there's a `config { ... }` block to inject into. */
  hasConfigBlock: boolean;
  /** Which elicitable keys are absent from the JDL. */
  missing: ElicitableConfigKey[];
}

/** Detect, without a full parse, how many app blocks exist and which key config decisions are unspecified. */
export function analyzeAppConfig(jdl: string): AppConfigAnalysis {
  const appBlockCount = (jdl.match(APP_BLOCK) ?? []).length;
  const hasConfigBlock = /\bconfig\s*\{/.test(jdl);
  const missing: ElicitableConfigKey[] = [];
  if (!/\bauthenticationType\b/.test(jdl)) missing.push("authentication");
  if (!/\bclientFramework\b/.test(jdl)) missing.push("clientFramework");
  return { appBlockCount, hasConfigBlock, missing };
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
const SAFE_VALUE = /^[A-Za-z0-9_./@-]+$/;
// Deployment keys whose values JDL requires as string literals; the rest are names, booleans or numbers
const STRING_KEYS = new Set([
  "directoryPath",
  "dockerRepositoryName",
  "dockerPushCommand",
  "kubernetesStorageClassName",
  "ingressDomain",
]);

function renderDeploymentValue(key: string, value: string | number | boolean): string {
  if (STRING_KEYS.has(key)) return jdlString(String(value), `value for deployment option "${key}"`);
  if (typeof value === "string" && (!SAFE_VALUE.test(value) || value.includes("//"))) {
    throw new Error(`Invalid value for deployment option "${key}": "${value}"`);
  }
  return String(value);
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
    if (!APP_FOLDER.test(app)) {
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
        if (!SAFE_VALUE.test(String(v)) || String(v).includes("//")) throw new Error(`Invalid value in "${key}": ${v}`);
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
