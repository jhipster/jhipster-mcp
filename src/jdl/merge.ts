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

/** Skip a comment or string at `i`, returning the index after it, or -1 when `i` doesn't start one. */
function skipCommentOrString(text: string, i: number): number {
  if (text.startsWith("//", i)) {
    const eol = text.indexOf("\n", i);
    return eol === -1 ? text.length : eol;
  }
  if (text.startsWith("/*", i)) {
    const close = text.indexOf("*/", i + 2);
    return close === -1 ? text.length : close + 2;
  }
  if (text[i] === '"') {
    const close = text.indexOf('"', i + 1);
    return close === -1 ? text.length : close + 1;
  }
  return -1;
}

const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const ANNOTATIONS = /@\w+(?:\([^)]*\))?/g;

export interface RelationshipEntry {
  /** The entry as written, with any comments and annotations before it. */
  text: string;
  from: string;
  /** The injected field on the `from` side; JHipster defaults it to the target's name in lower camel case. */
  fromField: string;
  to: string;
  /** The injected field on the `to` side, when the relationship is bidirectional. */
  toField?: string;
}

function lowerFirst(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

/** Split a `relationship Kind { ... }` statement into its kind and entries. */
export function parseRelationship(body: string): { kind: string; entries: RelationshipEntry[] } | undefined {
  const head = /^relationship\s+(\w+)\s*\{/.exec(body);
  if (!head) return undefined;
  const inner = body.slice(head[0].length, body.lastIndexOf("}"));
  const pieces: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < inner.length) {
    const skipped = skipCommentOrString(inner, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    const c = inner[i]!;
    if (c === "{" || c === "(") depth += 1;
    if (c === "}" || c === ")") depth -= 1;
    if (depth === 0 && (c === "," || c === "\n")) {
      pieces.push(inner.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  pieces.push(inner.slice(start));

  const entries: RelationshipEntry[] = [];
  let pending = "";
  for (const piece of pieces) {
    const text = piece.trim();
    if (!text) continue;
    const plain = text.replace(COMMENTS, " ").replace(ANNOTATIONS, " ").trim();
    if (!plain) {
      // A comment or annotation on its own line belongs to the next entry
      pending += `${text}\n  `;
      continue;
    }
    const m = /^(\w+)\s*(?:\{\s*(\w+)[^}]*\})?\s+to\s+(\w+)\s*(?:\{\s*(\w+)[^}]*\})?/.exec(plain);
    if (!m) return undefined;
    entries.push({ text: `${pending}${text}`, from: m[1]!, fromField: m[2] ?? lowerFirst(m[3]!), to: m[3]!, toField: m[4] });
    pending = "";
  }
  return { kind: head[1]!, entries };
}

export interface OptionStatement {
  option: string;
  /** The entities it applies to, or "*" for every entity in the file. */
  entities: string[] | "*";
  value?: string;
  except: string[];
}

/** Parse an option such as `dto * with mapstruct except Points` or `filter Points, Weight`. */
export function parseOption(body: string): OptionStatement | undefined {
  const flat = body.replace(COMMENTS, " ").replace(/\s+/g, " ").trim();
  const m = /^(\w+) (\*|all|\w+(?: ?, ?\w+)*)(?: with (\S+))?(?: except (\w+(?: ?, ?\w+)*))?$/.exec(flat);
  if (!m || m[2] === "with" || m[2] === "except") return undefined;
  const names = (list: string) => list.split(",").map((n) => n.trim());
  return {
    option: m[1]!,
    entities: m[2] === "*" || m[2] === "all" ? "*" : names(m[2]!),
    value: m[3],
    except: m[4] ? names(m[4]) : [],
  };
}

function formatOption(o: OptionStatement, entities: string[]): string {
  return `${o.option} ${entities.join(", ")}${o.value ? ` with ${o.value}` : ""}`;
}

export interface MergeResult {
  jdl: string;
  /** Entities from the project that were added to the JDL. */
  merged: string[];
  /**
   * Entities the requested changes affect: those the incoming JDL declares, the targets of its options, the project
   * entities that use an enum it redeclares, and the entities whose code its relationships (or the project
   * relationships they replace) change: the source, and the target when the relationship is bidirectional or
   * OneToMany. JHipster's own User and Authority are left out. The other entities were merged in only so references
   * to them resolve.
   */
  touched: string[];
}

const BUILT_IN = new Set(["User", "Authority"]);

/** An entity statement with no body, such as `entity Weight`, which only names the entity. */
function isStub(s: Statement): boolean {
  return s.kind === "entity" && !s.body.includes("{");
}

/** True when the JDL changes entities, as opposed to only describing deployments. */
export function changesEntities(statements: Statement[]): boolean {
  return statements.some((s) => s.kind === "entity" || s.kind === "enum" || s.kind === "relationship" || s.kind === "other");
}

/**
 * Prepend the project's model to the incoming JDL. The project's application and deployment blocks are left out
 * (applying them would regenerate the whole app), and so are entities and enums the incoming JDL declares itself.
 *
 * - An entity the incoming JDL redeclares with a body replaces the project's, including its relationships: the
 *   project's relationships from it are dropped. It keeps the project's `@ChangelogDate` unless it sets its own, so
 *   its Liquibase changelog isn't renamed.
 * - A body-less `entity Weight` only names the entity, so the project's definition is kept.
 * - A project relationship that the incoming JDL redefines (same entity and field on either end) is dropped, so a
 *   change of kind or display field replaces it instead of adding a second one.
 * - `*` in an incoming option means the entities the incoming JDL declares, as it would in that file alone. When it
 *   declares none, `*` means every entity in the project.
 */
export function mergeProjectModel(projectJdl: string, incomingJdl: string): MergeResult {
  const incoming = splitJdl(incomingJdl);
  const project = splitJdl(projectJdl);
  const projectEntities = project.filter((s) => s.kind === "entity").map((s) => s.name!);
  const projectNames = new Set(projectEntities);
  const stubs = new Set(incoming.filter((s) => isStub(s) && projectNames.has(s.name!)).map((s) => s.name!));
  const declaredEntities = incoming.filter((s) => s.kind === "entity").map((s) => s.name!);
  const redeclared = new Set(declaredEntities.filter((n) => !stubs.has(n)));
  const declaredEnums = new Set(incoming.filter((s) => s.kind === "enum").map((s) => s.name!));

  const touched = new Set<string>(redeclared);
  const allEntities = new Set([...projectEntities, ...declaredEntities]);
  const touch = (name: string) => {
    if (!BUILT_IN.has(name) || allEntities.has(name)) touched.add(name);
  };

  // The target's code changes when the relationship is bidirectional, or when it's OneToMany (its table holds the key)
  const touchEnds = (kind: string, e: RelationshipEntry) => {
    touch(e.from);
    if (e.toField || kind === "OneToMany") touch(e.to);
  };

  // An entity's .jhipster file holds the values of the enums it uses, so redeclaring an enum changes its users
  for (const enumName of declaredEnums) {
    const usage = new RegExp(`^\\s*\\w+\\s+${enumName}\\b`, "m");
    for (const p of project) if (p.kind === "entity" && usage.test(p.body)) touch(p.name!);
  }

  // Entity ends that the incoming relationships define, as "Entity.field"
  const incomingEnds = new Set<string>();
  for (const s of incoming.filter((st) => st.kind === "relationship")) {
    const parsed = parseRelationship(s.body);
    for (const e of parsed?.entries ?? []) {
      incomingEnds.add(`${e.from}.${e.fromField}`);
      if (e.toField) incomingEnds.add(`${e.to}.${e.toField}`);
      touchEnds(parsed!.kind, e);
    }
    // A relationship block this parser can't read could touch anything
    if (!parsed) allEntities.forEach(touch);
  }

  const incomingText: string[] = [];
  for (const s of incoming) {
    if (stubs.has(s.name!) && isStub(s)) continue;
    if (s.kind === "other") {
      const option = parseOption(s.body);
      if (!option) {
        // An option this parser can't read could name any entity
        allEntities.forEach(touch);
      } else if (option.entities === "*") {
        const scope = declaredEntities.length > 0 ? declaredEntities : projectEntities;
        const targets = scope.filter((n) => !option.except.includes(n));
        targets.forEach(touch);
        if (targets.length > 0) incomingText.push(`${s.prefix}${formatOption(option, targets)}`);
        continue;
      } else {
        option.entities.forEach(touch);
      }
    }
    if (s.kind === "entity" && redeclared.has(s.name!) && !s.prefix.includes("@ChangelogDate")) {
      const changelogDate = project.find((p) => p.kind === "entity" && p.name === s.name)?.prefix.match(/@ChangelogDate\([^)]*\)/)?.[0];
      // JDL allows a doc comment, then annotations, then the entity, so the date goes last
      if (changelogDate) {
        incomingText.push(`${s.prefix}${changelogDate}\n${s.body}`);
        continue;
      }
    }
    incomingText.push(`${s.prefix}${s.body}`);
  }

  const kept: string[] = [];
  const merged: string[] = [];
  for (const s of project) {
    if (s.kind === "application" || s.kind === "deployment") continue;
    if (s.kind === "entity" && redeclared.has(s.name!)) continue;
    if (s.kind === "enum" && declaredEnums.has(s.name!)) continue;
    if (s.kind === "relationship") {
      const parsed = parseRelationship(s.body);
      if (parsed) {
        const keep = parsed.entries.filter((e) => {
          const replaced =
            redeclared.has(e.from) ||
            incomingEnds.has(`${e.from}.${e.fromField}`) ||
            (e.toField !== undefined && incomingEnds.has(`${e.to}.${e.toField}`));
          if (replaced) touchEnds(parsed.kind, e);
          return !replaced;
        });
        if (keep.length === 0) continue;
        if (keep.length < parsed.entries.length) {
          kept.push(`${s.prefix}relationship ${parsed.kind} {\n  ${keep.map((e) => e.text).join("\n  ")}\n}`);
          continue;
        }
      }
    }
    if (s.kind === "entity") merged.push(s.name!);
    kept.push(`${s.prefix}${s.body}`);
  }

  const order = [...projectEntities, ...declaredEntities.filter((n) => !projectNames.has(n))];
  const touchedList = order.filter((n) => touched.has(n));
  const requested = incomingText.join("\n\n");
  if (kept.length === 0) return { jdl: `${requested}\n`, merged, touched: touchedList };
  return {
    jdl: `// The project's current model, from jhipster export-jdl\n${kept.join("\n\n")}\n\n// The requested changes\n${requested}\n`,
    merged,
    touched: touchedList,
  };
}
