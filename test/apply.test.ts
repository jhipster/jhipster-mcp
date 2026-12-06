import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { unknownKeyHint } from "../src/apply.js";

const failed = (stderr: string) => ({ command: "jhipster jdl app.jdl", exitCode: 1, stdout: "", stderr });

describe("unknownKeyHint", () => {
  it("explains a key in a config block written on one line", () => {
    const hint = unknownKeyHint(
      "application { config { baseName x packageFolder org/x } }",
      failed("Found an invalid token 'packageFolder'"),
    );
    assert.match(hint, /"packageFolder" isn't a JDL application config option\. JHipster derives it from packageName/);
  });

  it("says nothing when the invalid token is outside the config block", () => {
    const jdl = "application {\n  config {\n    baseName x\n  }\n}\nentity Foo\npagination Foo with pagination\n";
    assert.equal(unknownKeyHint(jdl, failed("Found an invalid token 'pagination'")), "");
  });

  it("gives the generic advice for a key named like an Object method", () => {
    const hint = unknownKeyHint(
      "application {\n  config {\n    constructor x\n  }\n}",
      failed("Found an invalid token 'constructor'"),
    );
    assert.match(hint, /"constructor" isn't a JDL application config option\. Remove it/);
    assert.doesNotMatch(hint, /native code/);
  });
});
