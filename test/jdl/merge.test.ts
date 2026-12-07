import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mergeProjectModel, splitJdl } from "../../src/jdl/merge.js";

// What `jhipster export-jdl` writes for a project with two entities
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
    assert.deepEqual(mergeProjectModel("application {\n  config {\n    baseName a\n  }\n}\n", incoming), {
      jdl: `${incoming}\n`,
      merged: [],
      touched: ["Points"],
    });
  });

  it("puts the inherited changelog date after the incoming doc comment", () => {
    const { jdl } = mergeProjectModel(PROJECT, "/** A weigh-in */\nentity Weight {\n  weight Double required\n}");
    assert.match(jdl, /\/\*\* A weigh-in \*\/\n@ChangelogDate\("20261203062617"\)\nentity Weight \{/);
    assert.doesNotMatch(jdl, /Body weight/);
  });

  it("keeps the changelog date when the project has nothing else to merge", () => {
    const project = '@ChangelogDate("20261203062617")\nentity Weight {\n  weight Double\n}\n';
    const { jdl, merged } = mergeProjectModel(project, "entity Weight {\n  weight Double\n  notes String\n}");
    assert.deepEqual(merged, []);
    assert.match(jdl, /^@ChangelogDate\("20261203062617"\)\nentity Weight \{/);
  });

  it("replaces a project relationship that the incoming JDL redefines, instead of adding a second one", () => {
    const project = `${PROJECT}\nrelationship ManyToOne {\n  Points{user(login)} to User with builtInEntity\n  Weight{user(login)} to User with builtInEntity\n}\n`;
    const { jdl, touched } = mergeProjectModel(project, "relationship OneToOne {\n  Points{user(email)} to User with builtInEntity\n}");
    assert.equal(jdl.match(/Points\{user/g)?.length, 1);
    assert.match(jdl, /relationship ManyToOne \{\n  Weight\{user\(login\)\} to User with builtInEntity\n\}/);
    assert.match(jdl, /Points\{user\(email\)\} to User/);
    assert.deepEqual(touched, ["Points"]);
  });

  it("drops the relationships of an entity the incoming JDL redeclares", () => {
    const project = `${PROJECT}\nrelationship ManyToOne {\n  Points{weight} to Weight,\n  Weight{user(login)} to User with builtInEntity\n}\n`;
    const { jdl, touched } = mergeProjectModel(
      project,
      "entity Points {\n  date LocalDate required\n}\nrelationship ManyToOne {\n  Points{user(login)} to User with builtInEntity\n}",
    );
    assert.doesNotMatch(jdl, /Points\{weight\}/);
    assert.match(jdl, /Weight\{user\(login\)\} to User/);
    // Points{weight} to Weight was unidirectional, so Weight's code doesn't change
    assert.deepEqual(touched, ["Points"]);
  });

  it("limits * in an incoming option to the entities the incoming JDL declares", () => {
    const { jdl, touched } = mergeProjectModel(
      PROJECT,
      "entity BloodPressure {\n  systolic Integer\n}\ndto * with mapstruct\npaginate all with pagination except BloodPressure",
    );
    assert.match(jdl, /^dto BloodPressure with mapstruct$/m);
    assert.doesNotMatch(jdl, /dto \*|paginate all|with pagination/);
    assert.deepEqual(touched, ["BloodPressure"]);
  });

  it("applies * to every project entity when the incoming JDL declares none", () => {
    const { jdl, touched } = mergeProjectModel(PROJECT, "service * with serviceClass except Weight");
    assert.match(jdl, /^service Points with serviceClass$/m);
    assert.deepEqual(touched, ["Points"]);
  });

  it("regenerates only the entities an option names", () => {
    const { touched } = mergeProjectModel(PROJECT, "service Weight with serviceClass");
    assert.deepEqual(touched, ["Weight"]);
  });

  it("keeps the project's definition when the incoming JDL only names an entity", () => {
    const { jdl, merged, touched } = mergeProjectModel(
      PROJECT,
      "entity Weight\nentity BloodPressure {\n  systolic Integer\n}\nrelationship ManyToOne {\n  BloodPressure{weight} to Weight\n}",
    );
    assert.deepEqual(merged, ["Points", "Weight"]);
    assert.match(jdl, /entity Weight \{\n  timestamp ZonedDateTime required/);
    assert.doesNotMatch(jdl, /entity Weight\n/);
    assert.deepEqual(touched, ["BloodPressure"]);
  });

  it("regenerates the target of a bidirectional or OneToMany relationship too", () => {
    assert.deepEqual(mergeProjectModel(PROJECT, "relationship OneToMany {\n  Points{weights} to Weight\n}").touched, ["Points", "Weight"]);
    assert.deepEqual(
      mergeProjectModel(PROJECT, "relationship ManyToOne {\n  Weight{points} to Points{weights}\n}").touched,
      ["Points", "Weight"],
    );
  });

  it("regenerates the entities that use an enum the incoming JDL redeclares", () => {
    const project = `${PROJECT}\nenum Units {\n  KG,\n  LB\n}\n`.replace("weight Double required", "weight Double required\n  units Units");
    const { jdl, touched } = mergeProjectModel(project, "enum Units {\n  KG,\n  LB,\n  ST\n}");
    assert.equal(jdl.match(/enum Units/g)?.length, 1);
    assert.deepEqual(touched, ["Weight"]);
  });

  it("leaves User out of the entities to regenerate", () => {
    const { touched } = mergeProjectModel(PROJECT, "relationship ManyToOne {\n  Points{user(login)} to User with builtInEntity\n}");
    assert.deepEqual(touched, ["Points"]);
  });
});
