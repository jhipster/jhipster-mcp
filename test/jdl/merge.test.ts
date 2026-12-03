import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mergeProjectModel, splitJdl } from "../../src/jdl/merge.js";

// What `jhipster export-jdl` writes for a project with two entities (generator-jhipster 9.4.0)
const PROJECT = `application {
  config {
    baseName TwentyOnePoints
    jwtSecretKey "ab{c}d=="
  }

  entities Points, Weight
}

@ChangelogDate("20261203062615")
entity Points {
  date LocalDate required
  code String pattern(/^\\d{2}-[a-z]{3}$/)
  notes String maxlength(140)
}
/** Body weight */
@ChangelogDate("20261203062617")
entity Weight {
  timestamp ZonedDateTime required // when it was measured {
  weight Double required
}

paginate Points, Weight with infinite-scroll
search Points, Weight with no
`;

describe("splitJdl", () => {
  it("splits top-level statements, keeping annotations and doc comments with them", () => {
    const statements = splitJdl(PROJECT);
    assert.deepEqual(
      statements.map((s) => [s.kind, s.name ?? ""]),
      [
        ["application", ""],
        ["entity", "Points"],
        ["entity", "Weight"],
        ["other", ""],
        ["other", ""],
      ],
    );
    assert.equal(statements[1]!.prefix, '@ChangelogDate("20261203062615")\n');
    assert.match(statements[2]!.prefix, /\/\*\* Body weight \*\/\n@ChangelogDate\("20261203062617"\)/);
    assert.match(statements[1]!.body, /pattern\(\/\^\\d\{2\}-\[a-z\]\{3\}\$\/\)\n  notes String maxlength\(140\)\n\}$/);
    assert.equal(statements[3]!.body, "paginate Points, Weight with infinite-scroll");
  });

  it("handles entities without a body, relationships and enums", () => {
    const statements = splitJdl(`entity Tag\nentity Blog(blog_table) {\n  name String\n}\nenum Units { KG, LB }\nrelationship ManyToOne {\n  Blog{user(login)} to User with builtInEntity\n}\n`);
    assert.deepEqual(
      statements.map((s) => [s.kind, s.name ?? "", s.body.split("\n")[0]]),
      [
        ["entity", "Tag", "entity Tag"],
        ["entity", "Blog", "entity Blog(blog_table) {"],
        ["enum", "Units", "enum Units { KG, LB }"],
        ["relationship", "", "relationship ManyToOne {"],
      ],
    );
  });

  it("keeps a multi-line option together", () => {
    const statements = splitJdl("paginate Points,\n  Weight with pagination\ndto * with mapstruct\n");
    assert.deepEqual(
      statements.map((s) => s.body),
      ["paginate Points,\n  Weight with pagination", "dto * with mapstruct"],
    );
  });
});

describe("mergeProjectModel", () => {
  it("adds the project's entities and options, without its application block", () => {
    const { jdl, merged } = mergeProjectModel(PROJECT, "relationship ManyToOne {\n  Points{user(login)} to User with builtInEntity\n}");
    assert.deepEqual(merged, ["Points", "Weight"]);
    assert.doesNotMatch(jdl, /application \{|jwtSecretKey/);
    assert.match(jdl, /@ChangelogDate\("20261203062615"\)\nentity Points \{/);
    assert.match(jdl, /paginate Points, Weight with infinite-scroll/);
    assert.match(jdl, /Points\{user\(login\)\} to User with builtInEntity/);
  });

  it("lets the incoming JDL redefine an entity, keeping the project's changelog date", () => {
    const { jdl, merged } = mergeProjectModel(PROJECT, "entity Weight {\n  timestamp ZonedDateTime required\n  weight Double required\n  notes String\n}");
    assert.deepEqual(merged, ["Points"]);
    assert.equal(jdl.match(/entity Weight/g)?.length, 1);
    assert.match(jdl, /@ChangelogDate\("20261203062617"\)\nentity Weight \{\n  timestamp ZonedDateTime required\n  weight Double required\n  notes String\n\}/);
  });

  it("leaves JDL alone when the project has no entities", () => {
    const incoming = "entity Points {\n  date LocalDate\n}";
    assert.deepEqual(mergeProjectModel("application {\n  config {\n    baseName a\n  }\n}\n", incoming), { jdl: incoming, merged: [] });
  });
});
