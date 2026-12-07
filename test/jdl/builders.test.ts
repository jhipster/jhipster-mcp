import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import {
  buildApplicationJdl,
  buildEntityJdl,
  buildOptionJdl,
  buildRelationshipJdl,
  quickLintJdl,
  checkConfigValues,
  stripJdlComments,
  withTempJdlFile,
  addImpliedDatabaseType,
  analyzeAppConfig,
  configLinesFromAnswers,
  injectConfigLines,
  buildBlueprintsArgs,
  assertDeploymentConfig,
  buildDeploymentJdl,
  deploymentJdlProblems,
} from "../../src/jdl/builders.js";

describe("buildDeploymentJdl", () => {
  it("renders a minimal docker-compose deployment", () => {
    assert.equal(
      buildDeploymentJdl({ deploymentType: "docker-compose", appsFolders: ["store", "invoice"] }),
      "deployment {\n  deploymentType docker-compose\n  appsFolders [store, invoice]\n}",
    );
  });

  it("renders options, quoting values that need it and keeping arrays bracketed", () => {
    const jdl = buildDeploymentJdl({
      deploymentType: "kubernetes",
      appsFolders: ["store"],
      options: { kubernetesNamespace: "jhipster", kubernetesServiceType: "Ingress", istio: true },
    });
    assert.match(jdl, /deploymentType kubernetes/);
    assert.match(jdl, /kubernetesNamespace jhipster/);
    assert.match(jdl, /kubernetesServiceType Ingress/);
    assert.match(jdl, /istio true/);
  });

  it("quotes the keys JHipster's JDL types as strings, even plain words", () => {
    const jdl = buildDeploymentJdl({
      deploymentType: "kubernetes",
      appsFolders: ["store"],
      options: { dockerRepositoryName: "myuser", ingressDomain: "example.com", kubernetesNamespace: "demo" },
    });
    assert.match(jdl, /dockerRepositoryName "myuser"/);
    assert.match(jdl, /ingressDomain "example\.com"/);
    assert.match(jdl, /kubernetesNamespace demo\n/);
  });

  it("lists what JHipster's JDL would reject", () => {
    assert.deepEqual(deploymentJdlProblems({ deploymentType: "kubernetes", appsFolders: ["store"], options: { dockerRepositoryName: "docker.io/me" } }), []);
    const problems = deploymentJdlProblems({ deploymentType: "kubernetes", appsFolders: ["store", "my-store"], options: { dockerRepositoryName: "my_user" } });
    assert.equal(problems.length, 2);
    assert.match(problems[0]!, /my-store/);
    assert.match(problems[1]!, /dockerRepositoryName .*my_user/);
  });

  it("rejects deployment values that could inject JDL", () => {
    assert.match(
      buildDeploymentJdl({ deploymentType: "kubernetes", appsFolders: ["store"], options: { dockerPushCommand: "docker push" } }),
      /dockerPushCommand "docker push"/,
    );
    assert.throws(
      () => buildDeploymentJdl({ deploymentType: "kubernetes", appsFolders: ["store"], options: { kubernetesNamespace: "a }\nentity Evil {" } }),
      /Invalid value for deployment option "kubernetesNamespace"/,
    );
    assert.throws(
      () => buildDeploymentJdl({ deploymentType: "kubernetes", appsFolders: ["store"], options: { dockerRepositoryName: 'me" }\nentity Evil { x String }\ndeployment { "' } }),
      /can't contain double quotes/,
    );
    assert.throws(
      () => buildDeploymentJdl({ deploymentType: "kubernetes", appsFolders: ["store"], options: { kubernetesNamespace: "prod//staging" } }),
      /Invalid value for deployment option "kubernetesNamespace"/,
    );
  });

  it("reports string values JDL can't hold, without rejecting them up front", () => {
    const cfg = { deploymentType: "kubernetes" as const, appsFolders: ["store"], options: { dockerRepositoryName: "https://registry.example.com/me" } };
    assert.doesNotThrow(() => assertDeploymentConfig(cfg));
    assert.deepEqual(deploymentJdlProblems(cfg), ["dockerRepositoryName can't contain double quotes, backslashes, line breaks or // (https://registry.example.com/me)"]);
    assert.throws(() => buildDeploymentJdl(cfg), /can't contain double quotes, backslashes, line breaks or \/\//);
    assert.deepEqual(deploymentJdlProblems({ deploymentType: "kubernetes", appsFolders: ["store"], options: { kubernetesNamespace: "team.a", istio: true } }), [
      "kubernetesNamespace must be a single name of letters, digits, _ and - (team.a)",
    ]);
    assert.throws(
      () => assertDeploymentConfig({ deploymentType: "kubernetes", appsFolders: ["store"], options: { dockerPushCommand: ["a }\nentity Evil {"] } }),
      /Invalid value for deployment option "dockerPushCommand"/,
    );
  });

  it("rejects an invalid deploymentType, empty appsFolders, and unsafe entries", () => {
    assert.throws(
      () => buildDeploymentJdl({ deploymentType: "swarm" as never, appsFolders: ["a"] }),
      /Invalid deploymentType/,
    );
    assert.throws(
      () => buildDeploymentJdl({ deploymentType: "docker-compose", appsFolders: [] }),
      /at least one entry/,
    );
    assert.throws(
      () => buildDeploymentJdl({ deploymentType: "docker-compose", appsFolders: ["a; rm -rf /"] }),
      /Invalid appsFolders entry/,
    );
  });
});

describe("buildBlueprintsArgs", () => {
  it("returns [] for empty/undefined input", () => {
    assert.deepEqual(buildBlueprintsArgs(undefined), []);
    assert.deepEqual(buildBlueprintsArgs([]), []);
    assert.deepEqual(buildBlueprintsArgs(["  ", ""]), []);
  });

  it("builds a comma-joined --blueprints pair", () => {
    assert.deepEqual(buildBlueprintsArgs(["kotlin"]), ["--blueprints", "kotlin"]);
    assert.deepEqual(buildBlueprintsArgs(["kotlin", "ionic"]), ["--blueprints", "kotlin,ionic"]);
    assert.deepEqual(buildBlueprintsArgs(["@scope/generator-jhipster-foo"]), [
      "--blueprints",
      "@scope/generator-jhipster-foo",
    ]);
  });

  it("rejects names with shell metacharacters or flags", () => {
    assert.throws(() => buildBlueprintsArgs(["kotlin; rm -rf /"]), /Invalid blueprint name/);
    assert.throws(() => buildBlueprintsArgs(["--skip-server"]), /Invalid blueprint name/);
    assert.throws(() => buildBlueprintsArgs(["a b"]), /Invalid blueprint name/);
  });
});

describe("analyzeAppConfig", () => {
  const full = `application { config { baseName a, applicationType monolith, databaseType sql, authenticationType jwt, clientFramework angular } entities * }`;

  it("reports no missing keys when all are present", () => {
    const a = analyzeAppConfig(full);
    assert.equal(a.appBlockCount, 1);
    assert.equal(a.hasConfigBlock, true);
    assert.deepEqual(a.missing, []);
  });

  it("detects each missing key", () => {
    const a = analyzeAppConfig(`application { config { baseName a } }`);
    assert.deepEqual(a.missing.sort(), ["authentication", "clientFramework"]);
  });

  it("never asks about the database, which JHipster defaults", () => {
    const onlyProd = `application { config { baseName a, prodDatabaseType postgresql, authenticationType jwt, clientFramework angular } }`;
    assert.deepEqual(analyzeAppConfig(onlyProd).missing, []);
  });

  it("doesn't ask about the client for a microservice or a skipClient app", () => {
    const ms = `application { config { baseName orders, applicationType microservice, authenticationType jwt } }`;
    assert.deepEqual(analyzeAppConfig(ms).missing, []);
    const noClient = `application { config { baseName api, skipClient true, authenticationType jwt } }`;
    assert.deepEqual(analyzeAppConfig(noClient).missing, []);
    const gateway = `application { config { baseName gw, applicationType gateway, authenticationType jwt } }`;
    assert.deepEqual(analyzeAppConfig(gateway).missing, ["clientFramework"]);
  });

  it("only looks for keys inside the config block, ignoring comments and entity fields", () => {
    const jdl = `application { config { baseName a // TODO pick authenticationType
    } entities * }
entity Pref { clientFramework String }`;
    assert.deepEqual(analyzeAppConfig(jdl).missing.sort(), ["authentication", "clientFramework"]);
  });

  it("counts multiple application blocks (microservices)", () => {
    const jdl = `application { config { baseName gw } } application { config { baseName svc } }`;
    assert.equal(analyzeAppConfig(jdl).appBlockCount, 2);
  });
});

describe("addImpliedDatabaseType", () => {
  it("adds databaseType for a NoSQL prodDatabaseType in each config block", () => {
    const jdl = `application { config { baseName a, prodDatabaseType mongodb } }
application { config { baseName b, prodDatabaseType cassandra } }`;
    const out = addImpliedDatabaseType(jdl);
    assert.match(out, /baseName a, prodDatabaseType mongodb/);
    assert.match(out, /config \{\n    databaseType mongodb baseName a/);
    assert.match(out, /config \{\n    databaseType cassandra baseName b/);
  });

  it("leaves SQL, explicit databaseType, and entity fields alone", () => {
    for (const jdl of [
      `application { config { baseName a, prodDatabaseType postgresql } }`,
      `application { config { baseName a, databaseType mongodb, prodDatabaseType mongodb } }`,
      `application { config { baseName a } }
entity E { prodDatabaseType String }`,
    ]) {
      assert.equal(addImpliedDatabaseType(jdl), jdl);
    }
  });
});

describe("configLinesFromAnswers", () => {
  it("maps auth and client (client 'none' → no)", () => {
    assert.deepEqual(configLinesFromAnswers({ authentication: "oauth2", clientFramework: "none" }), [
      "authenticationType oauth2",
      "clientFramework no",
    ]);
  });

  it("ignores unknown values defensively", () => {
    assert.deepEqual(configLinesFromAnswers({ authentication: "bogus", clientFramework: "rm -rf" }), []);
  });
});

describe("injectConfigLines", () => {
  it("inserts lines just inside the first config block", () => {
    const out = injectConfigLines(`application {\n  config {\n    baseName a\n  }\n}`, [
      "databaseType sql",
    ]);
    assert.match(out, /config \{\n {4}databaseType sql\n {4}baseName a/);
  });

  it("returns the JDL unchanged with no lines or no config block", () => {
    assert.equal(injectConfigLines("entity X {}", ["databaseType sql"]), "entity X {}");
    assert.equal(injectConfigLines("application { config { } }", []), "application { config { } }");
  });
});

describe("buildEntityJdl", () => {
  it("renders an empty entity", () => {
    assert.equal(buildEntityJdl({ name: "Customer" }), "entity Customer {\n}");
  });

  it("renders fields with validations", () => {
    const jdl = buildEntityJdl({
      name: "Customer",
      fields: [
        { name: "firstName", type: "String", validations: ["required", "minlength(2)"] },
        { name: "loyalty", type: "Integer", validations: ["min(0)", "max(100)"] },
      ],
    });
    assert.equal(
      jdl,
      [
        "entity Customer {",
        "  firstName String required minlength(2)",
        "  loyalty Integer min(0) max(100)",
        "}",
      ].join("\n"),
    );
  });

  it("appends per-entity option lines", () => {
    const jdl = buildEntityJdl({
      name: "Order",
      fields: [{ name: "total", type: "BigDecimal" }],
      options: { paginate: "pagination", service: "serviceClass" },
    });
    assert.match(jdl, /^entity Order \{/);
    assert.match(jdl, /paginate Order with pagination/);
    assert.match(jdl, /service Order with serviceClass/);
  });

  it("renders true as a unary option and rejects false, which JDL can't express", () => {
    const jdl = buildEntityJdl({ name: "Order", options: { readOnly: true, skipClient: "true" } });
    assert.match(jdl, /^readOnly Order$/m);
    assert.match(jdl, /^skipClient Order$/m);
    assert.doesNotMatch(jdl, /with true/);
    assert.throws(() => buildEntityJdl({ name: "Order", options: { readOnly: false } }), /can't be false/);
    assert.throws(() => buildEntityJdl({ name: "Order", options: { readOnly: "false" } }), /can't be false/);
  });

  it("rejects option values and validations that could inject JDL", () => {
    assert.throws(
      () => buildEntityJdl({ name: "Order", options: { paginate: "pagination\nentity Evil { x String }" } }),
      /Invalid value for option "paginate"/,
    );
    assert.throws(
      () => buildEntityJdl({ name: "Order", fields: [{ name: "x", type: "String", validations: ["required }\nentity Evil { y String"] }] }),
      /Invalid validation/,
    );
    const jdl = buildEntityJdl({
      name: "Order",
      fields: [{ name: "code", type: "String", validations: ["required", "unique", "minlength(2)", "pattern(/^[A-Z]+$/)"] }],
    });
    assert.match(jdl, /code String required unique minlength\(2\) pattern\(\/\^\[A-Z\]\+\$\/\)/);
  });

  it("accepts every validation form JDL does", () => {
    const jdl = buildEntityJdl({
      name: "Reading",
      fields: [
        { name: "value", type: "BigDecimal", validations: ["min(-10)", "max(99.99)"] },
        { name: "code", type: "String", validations: ["required unique", "minlength( 2 )", "pattern(/^\\d{2}/\\d{2}$/)"] },
      ],
    });
    assert.match(jdl, /value BigDecimal min\(-10\) max\(99\.99\)/);
    assert.match(jdl, /code String required unique minlength\( 2 \) pattern\(\/\^\\d\{2\}\/\\d\{2\}\$\/\)/);
  });

  it("rejects patterns that would break out of their line or be cut by a comment", () => {
    const bad = (validation: string) => () =>
      buildEntityJdl({ name: "Order", fields: [{ name: "x", type: "String", validations: [validation] }] });
    assert.throws(bad("pattern(/a/)\r}\rentity Evil { y String\r/)"), /Invalid validation/);
    assert.throws(bad("pattern(/a\u2028b/)"), /Invalid validation/);
    assert.throws(bad("pattern(/https?:\/\/x|a//b/)"), /Invalid validation/);
    assert.throws(bad("pattern(/*x/)"), /Invalid validation/);
    assert.throws(bad("min(1.5) required\nentity Evil {"), /Invalid validation/);
    assert.throws(bad("required\r\nunique"), /Invalid validation/);
    assert.throws(bad("min(\n5)"), /Invalid validation/);
    assert.throws(bad("pattern(/a/) unique pattern(/b/)"), /Invalid validation/);
    assert.throws(
      () => buildEntityJdl({ name: "Order", fields: [{ name: "x", type: "String", validations: ["pattern(/a/)", "pattern(/b/)"] }] }),
      /one per field/,
    );
  });

  it("rejects entity names that do not start uppercase", () => {
    assert.throws(() => buildEntityJdl({ name: "customer" }), /Invalid entity name/);
  });

  it("rejects field names that are not camelCase", () => {
    assert.throws(
      () =>
        buildEntityJdl({
          name: "Customer",
          fields: [{ name: "First_name", type: "String" }],
        }),
      /Invalid field name/,
    );
  });

  it("rejects invalid type names", () => {
    assert.throws(
      () =>
        buildEntityJdl({
          name: "Customer",
          fields: [{ name: "shady", type: "String; rm -rf" }],
        }),
      /Invalid type/,
    );
  });
});

describe("buildRelationshipJdl", () => {
  it("renders OneToMany without back-reference", () => {
    const jdl = buildRelationshipJdl({
      kind: "OneToMany",
      from: { entity: "Customer", field: "orders" },
      to: { entity: "Order" },
    });
    assert.equal(jdl, "relationship OneToMany {\n  Customer{orders} to Order\n}");
  });

  it("renders ManyToMany with back-reference and required flag", () => {
    const jdl = buildRelationshipJdl({
      kind: "ManyToMany",
      from: { entity: "Order", field: "products", required: true },
      to: { entity: "Product", field: "orders" },
    });
    assert.equal(
      jdl,
      "relationship ManyToMany {\n  Order{products required} to Product{orders}\n}",
    );
  });

  it("rejects bad entity casing on either side", () => {
    assert.throws(
      () =>
        buildRelationshipJdl({
          kind: "OneToOne",
          from: { entity: "customer", field: "profile" },
          to: { entity: "Profile" },
        }),
      /Invalid entity name/,
    );
    assert.throws(
      () =>
        buildRelationshipJdl({
          kind: "OneToOne",
          from: { entity: "Customer", field: "profile" },
          to: { entity: "profile" },
        }),
      /Invalid entity name/,
    );
  });
});

describe("buildApplicationJdl", () => {
  it("rejects config keys and values that could inject JDL", () => {
    assert.throws(() => buildApplicationJdl({ baseName: "shop", "x }\nentity Evil { y String }\napplication { config { z": "1" }), /Invalid application config key/);
    assert.throws(() => buildApplicationJdl({ baseName: "shop", jwtSecretKey: 'a" } }\nentity Evil { y String' }), /can't contain double quotes/);
  });

  it("renders a minimal application block", () => {
    const jdl = buildApplicationJdl({
      baseName: "shop",
      applicationType: "monolith",
    });
    assert.match(jdl, /^application \{\n  config \{/);
    assert.match(jdl, /baseName shop/);
    assert.match(jdl, /applicationType monolith/);
    assert.match(jdl, /\n  \}\n\}$/);
  });

  it("quotes string values that contain spaces or special chars", () => {
    const jdl = buildApplicationJdl({
      baseName: "shop",
      jhiPrefix: "my prefix",
    } as unknown as Parameters<typeof buildApplicationJdl>[0]);
    assert.match(jdl, /jhiPrefix "my prefix"/);
  });

  it("rejects an invalid baseName", () => {
    assert.throws(() => buildApplicationJdl({ baseName: "1shop" }), /Invalid baseName/);
  });

  it("rejects an invalid packageName", () => {
    assert.throws(
      () => buildApplicationJdl({ baseName: "shop", packageName: "Bad..pkg" }),
      /Invalid packageName/,
    );
  });
});

describe("buildOptionJdl", () => {
  it("renders a boolean option without 'with true'", () => {
    assert.equal(buildOptionJdl({ option: "readOnly", value: true, entities: ["Order"] }), "readOnly Order");
  });

  it("quotes a value that isn't a name, and rejects one that could end the string", () => {
    assert.equal(buildOptionJdl({ option: "clientRootFolder", value: "../shared" }), 'clientRootFolder * with "../shared"');
    assert.equal(buildOptionJdl({ option: "paginate", value: "pagination * except Evil" }), 'paginate * with "pagination * except Evil"');
    assert.throws(() => buildOptionJdl({ option: "paginate", value: 'x"\nentity Evil { y String }\n"' }), /can't contain double quotes/);
    assert.throws(() => buildOptionJdl({ option: "clientRootFolder", value: "a//b" }), /\/\//);
  });

  it("rejects a backslash, which generator-jhipster 10 reads as an escape in JDL strings", () => {
    assert.throws(() => buildOptionJdl({ option: "clientRootFolder", value: "a\\" }), /backslashes/);
    assert.throws(
      () => buildEntityJdl({ name: "Order", options: { clientRootFolder: "a\\", angularSuffix: " entity Evil { secret String } " } }),
      /backslashes/,
    );
    assert.throws(() => buildApplicationJdl({ baseName: "shop", jwtSecretKey: "abc\\" }), /backslashes/);
    assert.throws(
      () => buildDeploymentJdl({ deploymentType: "kubernetes", appsFolders: ["store"], options: { dockerPushCommand: "docker push\\" } }),
      /backslashes/,
    );
  });

  it("treats the string \"true\" as a unary option, like the boolean", () => {
    assert.equal(buildOptionJdl({ option: "readOnly", value: "true", entities: ["Order"] }), "readOnly Order");
  });

  it("rejects false, which JDL can't express", () => {
    assert.throws(() => buildOptionJdl({ option: "readOnly", value: false, entities: ["Order"] }), /can't be false/);
    assert.throws(() => buildOptionJdl({ option: "readOnly", value: "false", entities: ["Order"] }), /can't be false/);
  });

  it("writes a number as a string, since JDL takes only a name or a string after with", () => {
    assert.equal(buildOptionJdl({ option: "someOption", value: "10" }), 'someOption * with "10"');
    assert.equal(buildOptionJdl({ option: "someOption", value: 10 }), 'someOption * with "10"');
  });

  it("renders 'paginate * with pagination'", () => {
    assert.equal(
      buildOptionJdl({ option: "paginate", value: "pagination" }),
      "paginate * with pagination",
    );
  });

  it("scopes to a list of entities", () => {
    assert.equal(
      buildOptionJdl({ option: "search", value: "elasticsearch", entities: ["Order", "Product"] }),
      "search Order, Product with elasticsearch",
    );
  });

  it("supports 'except' clause", () => {
    assert.equal(
      buildOptionJdl({ option: "paginate", value: "pagination", except: ["Country"] }),
      "paginate * with pagination except Country",
    );
  });

  it("omits 'with' when value is undefined (boolean-style option)", () => {
    assert.equal(buildOptionJdl({ option: "readOnly", entities: ["Country"] }), "readOnly Country");
  });

  it("rejects bad entity names in target list", () => {
    assert.throws(
      () => buildOptionJdl({ option: "paginate", value: "pagination", entities: ["bad"] }),
      /Invalid entity name/,
    );
  });
});

describe("quickLintJdl", () => {
  it("passes valid, balanced JDL", () => {
    assert.deepEqual(quickLintJdl("entity Foo {\n  bar String\n}"), []);
    assert.deepEqual(quickLintJdl("paginate * with pagination"), []);
  });

  it("flags empty input", () => {
    assert.deepEqual(quickLintJdl("   \n  "), ["JDL is empty."]);
  });

  it("flags an unclosed brace", () => {
    const issues = quickLintJdl("entity Foo {");
    assert.equal(issues.length, 1);
    assert.match(issues[0]!, /unclosed/);
  });

  it("flags a stray closing brace", () => {
    const issues = quickLintJdl("entity Foo {} }");
    assert.equal(issues.length, 1);
    assert.match(issues[0]!, /no matching/);
  });
});

describe("withTempJdlFile", () => {
  it("creates the file with the given content and cleans up afterwards", async () => {
    let observedPath = "";
    let observedContent = "";
    await withTempJdlFile("entity Foo {}", async (filePath) => {
      observedPath = filePath;
      observedContent = await readFile(filePath, "utf8");
      // file must still exist while the callback runs
      const s = await stat(filePath);
      assert.ok(s.isFile());
    });
    assert.equal(observedContent, "entity Foo {}");
    await assert.rejects(() => stat(observedPath), /ENOENT/);
  });
});

describe("checkConfigValues", () => {
  it("names values JHipster doesn't accept, with the choices", () => {
    const issues = checkConfigValues(
      "application {\n  config {\n    baseName a\n    databaseType postgresql\n    authenticationType oauth\n    clientFramework react18\n  }\n}",
    );
    assert.equal(issues.length, 3);
    assert.match(issues[0]!, /^authenticationType oauth isn't a value JHipster accepts\. Use one of: jwt, oauth2, session\.$/);
    assert.match(issues[1]!, /databaseType postgresql .* use databaseType sql and set prodDatabaseType/);
    assert.match(issues[2]!, /clientFramework react18/);
  });

  it("accepts valid values, on one line or several, and ignores entities", () => {
    assert.deepEqual(checkConfigValues('application { config { baseName a databaseType "mongodb" buildTool gradle } }'), []);
    assert.deepEqual(checkConfigValues("application {\n  config {\n    clientFramework vue\n  }\n}\nentity Tool {\n  buildTool String\n}"), []);
  });

  it("accepts angularX, which JHipster rewrites to angular", () => {
    assert.deepEqual(checkConfigValues("application { config { baseName a clientFramework angularX } }"), []);
  });

  it("ignores comments that mention a key or a config block", () => {
    const jdl = [
      "// config { databaseType postgresql }",
      "application {",
      "  config {",
      "    baseName a",
      "    // buildTool is maven unless you pick gradle",
      "    /* applicationType defaults to monolith */",
      "    // see {docs}",
      "    buildTool gradle",
      "  }",
      "}",
    ].join("\n");
    assert.deepEqual(checkConfigValues(jdl), []);
  });

  it("checks every occurrence of a key, including one after a commented-out value", () => {
    const issues = checkConfigValues("application { config {\n // databaseType mongodb\n // see {docs}\n databaseType postgresql } }");
    assert.equal(issues.length, 1);
    assert.match(issues[0]!, /^databaseType postgresql /);
    assert.equal(checkConfigValues("application { config { buildTool maven buildTool ant } }").length, 1);
  });

  it("lets quickLintJdl pass blueprint values when the JDL or project declares a blueprint", () => {
    const jdl = "application { config { baseName a blueprints [generator-jhipster-svelte] clientFramework svelte } }";
    assert.equal(checkConfigValues(jdl).length, 1);
    assert.deepEqual(quickLintJdl(jdl), []);
    const plain = "application { config { baseName a clientFramework svelte } }";
    assert.match(quickLintJdl(plain).join(), /clientFramework svelte/);
    assert.deepEqual(quickLintJdl(plain, { projectUsesBlueprints: true }), []);
  });
});

describe("stripJdlComments", () => {
  it("blanks comments but keeps strings, pattern regexes and line breaks", () => {
    assert.equal(stripJdlComments('a // b\nc /* d\ne */ f'), "a \nc     \n     f");
    assert.equal(stripJdlComments('jhiPrefix "x//y" name String pattern(/^a\\/\\/*$/)'), 'jhiPrefix "x//y" name String pattern(/^a\\/\\/*$/)');
  });
});
