/**
 * JHipster validates each JDL file on its own, so JDL that mentions an entity the project already has
 * (a relationship to it, an option for it) fails with "X is not declared", or for options, is silently
 * ignored. Merging the project's own model (from `jhipster export-jdl`) into the incoming JDL fixes both.
 */

export type StatementKind = "application" | "deployment" | "entity" | "enum" | "relationship" | "other";

export interface Statement {
  kind: StatementKind;
  /** Entity or enum name. */
  name?: string;
  /** Annotations (@ChangelogDate(...)) and doc comments written before the statement. */
  prefix: string;
  /** The statement itself, from its keyword to its closing brace or the end of its line. */
  body: string;
}

const BLOCK_KINDS = new Set(["application", "deployment", "entity", "enum", "relationship"]);

/**
 * The index just past the block that opens at `open`. Mirrors JHipster's reader and lexer: `//` comments run to
 * the end of the line, strings have no escapes, and a regex runs from its `/` to the last `/` on the line.
 */
function blockEnd(jdl: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < jdl.length) {
    const c = jdl[i]!;
    const next = jdl[i + 1];
    if (c === "/" && next === "/") {
      const eol = jdl.indexOf("\n", i);
      i = eol === -1 ? jdl.length : eol;
      continue;
    }
    if (c === "/" && next === "*") {
      const close = jdl.indexOf("*/", i + 2);
      i = close === -1 ? jdl.length : close + 2;
      continue;
    }
    if (c === '"') {
      const close = jdl.indexOf('"', i + 1);
      i = close === -1 ? jdl.length : close + 1;
      continue;
    }
    if (c === "/") {
      const eol = jdl.slice(i).search(/[\n\r]/);
      const line = eol === -1 ? jdl.slice(i) : jdl.slice(i, i + eol);
      const last = line.lastIndexOf("/");
      i += last > 0 ? last + 1 : 1;
      continue;
    }
    if (c === "{") depth += 1;
    if (c === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  throw new Error("Unbalanced braces in JDL.");
}

/** Split JDL into its top-level statements, keeping each one's annotations and doc comments with it. */
export function splitJdl(jdl: string): Statement[] {
  const statements: Statement[] = [];
  let prefix = "";
  let i = 0;
  while (i < jdl.length) {
    const rest = jdl.slice(i);
    const space = /^\s+/.exec(rest);
    if (space) {
      i += space[0].length;
      continue;
    }
    if (rest.startsWith("//")) {
      const eol = rest.indexOf("\n");
      i += eol === -1 ? rest.length : eol;
      continue;
    }
    if (rest.startsWith("/*")) {
      const close = rest.indexOf("*/");
      const end = close === -1 ? rest.length : close + 2;
      prefix += `${rest.slice(0, end)}\n`;
      i += end;
      continue;
    }
    const annotation = /^@\w+(?:\([^)\n]*\))?/.exec(rest);
    if (annotation) {
      prefix += `${annotation[0]}\n`;
      i += annotation[0].length;
      continue;
    }
    const keyword = /^[A-Za-z]\w*/.exec(rest)?.[0] ?? "";
    let end: number;
    let name: string | undefined;
    if (BLOCK_KINDS.has(keyword)) {
      if (keyword === "entity" || keyword === "enum") {
        name = /^\w+\s+(\w+)/.exec(rest)?.[1];
      }
      const open = rest.search(/[{\n]/);
      if (open !== -1 && rest[open] === "{") {
        end = i + blockEnd(rest, open);
      } else {
        // An entity with no body: "entity Foo" or "entity Foo(table_name)"
        end = i + (open === -1 ? rest.length : open);
      }
    } else {
      // An option ("paginate A, B with pagination"); a line ending with a comma continues on the next one
      const line = /^(?:[^\n]*,[ \t]*\r?\n)*[^\n]*/.exec(rest)![0];
      end = i + line.length;
    }
    statements.push({
      kind: BLOCK_KINDS.has(keyword) ? (keyword as StatementKind) : "other",
      name,
      prefix,
      body: jdl.slice(i, end).trim(),
    });
    prefix = "";
    i = end;
  }
  return statements;
}

export interface MergeResult {
  jdl: string;
  /** Entities from the project that were added to the JDL. */
  merged: string[];
}

/**
 * Prepend the project's model to the incoming JDL. The project's application and deployment blocks are left out
 * (applying them would regenerate the whole app), and so are entities and enums the incoming JDL declares itself.
 * An entity the incoming JDL redeclares keeps the project's annotations, such as @ChangelogDate, unless it sets
 * its own, so its Liquibase changelog isn't renamed.
 */
export function mergeProjectModel(projectJdl: string, incomingJdl: string): MergeResult {
  const incoming = splitJdl(incomingJdl);
  const declared = new Set(
    incoming.filter((s) => s.kind === "entity" || s.kind === "enum").map((s) => `${s.kind}:${s.name}`),
  );
  const kept: string[] = [];
  const merged: string[] = [];
  const annotationsOf = new Map<string, string>();
  for (const s of splitJdl(projectJdl)) {
    if (s.kind === "application" || s.kind === "deployment") continue;
    if ((s.kind === "entity" || s.kind === "enum") && declared.has(`${s.kind}:${s.name}`)) {
      if (s.kind === "entity") annotationsOf.set(s.name!, s.prefix);
      continue;
    }
    if (s.kind === "entity") merged.push(s.name!);
    kept.push(`${s.prefix}${s.body}`);
  }
  const incomingText = incoming
    .map((s) => {
      const inherited = s.kind === "entity" && !s.prefix.includes("@ChangelogDate") ? (annotationsOf.get(s.name!) ?? "") : "";
      return `${inherited}${s.prefix}${s.body}`;
    })
    .join("\n\n");
  if (kept.length === 0) return { jdl: incomingJdl, merged };
  return {
    jdl: `// The project's current model, from jhipster export-jdl\n${kept.join("\n\n")}\n\n// The requested changes\n${incomingText}\n`,
    merged,
  };
}
