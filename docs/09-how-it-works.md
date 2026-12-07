# 9. How it works (engine)

← [Advanced usage](08-advanced-and-customization.md) · [Docs index](README.md)

You don't need this page to *use* the server — it's for the curious, and for anyone evaluating whether to trust it with their projects. It mirrors the architecture in [CLAUDE.md](../CLAUDE.md); the source is the ground truth.

## The shape of it

- **Transport:** stdio. Your host launches the server as a child process and speaks MCP over stdin/stdout.
- **Entry point:** `src/index.ts` connects the stdio transport to the server built by `createServer()` in `src/server.ts`, which registers every tool, resource, and prompt and sets the server instructions (`src/instructions.ts`).
- **It spawns your `jhipster`.** The server is a thin adapter; the real work is done by the global `generator-jhipster` on your `PATH`.

```
src/
  index.ts            connects stdio
  server.ts           createServer(): registers tools + resources + prompts, sets instructions
  instructions.ts     server instructions for the agent's system prompt
  config.ts           env-driven sandbox root, default flags, pinned generator version
  jhipster.ts         spawn wrapper around the `jhipster` CLI + result formatting
  apply.ts            applyJdl() — shared persist-vs-dry-run; runJdlIsolated(); exportJdlIsolated()
  progress.ts         streams generator output as MCP progress notifications
  result.ts           parses generator output into the structured result + shared schema
  jdl/builders.ts     pure JDL string builders + quickLintJdl + strict name validation
  jdl/merge.ts        splits JDL into statements; merges the project's model into incoming JDL
  tools/*.ts          one tool per file
  resources/*.ts      one resource per file
  prompts/*.ts        one prompt per file
```

## The spawn wrapper (`jhipster.ts`)

All CLI execution funnels through one `runJhipster()` function. It:

- spawns `jhipster` with **`shell: false`** via `cross-spawn` (no shell on macOS/Linux, so no metacharacter injection). On Windows it first finds the full path of `jhipster` or `npx` in trusted PATH entries only (`resolveWindowsCommand`: full-path entries outside the working directory as written and as resolved by `realpathSync.native`, so junctions, symlinks and 8.3 short names can't alias into it; `.com`/`.exe`/`.bat`/`.cmd` in `PATHEXT`), refuses arguments with a line break or NUL, and starts the child with only those PATH entries and `NoDefaultCurrentDirectoryInExePath=1`; npm's `.cmd` shim then runs through `cmd.exe` with each argument quoted by `cross-spawn` ([limits](08-advanced-and-customization.md#safety-controls-what-protects-you)). `CI=true` and stdin ignored, so a prompt fails at once instead of waiting; when inquirer reports a closed prompt, the result says to pass the answer as an option,
- streams stdout/stderr through an `onData` hook (that's what feeds progress notifications) while buffering for the final result,
- decodes output as UTF-8 on the stream, so a character split across chunks stays intact,
- enforces a **timeout** (10 min default) and a **max output buffer** (8 MB, stdout and stderr together), killing the child and noting it in stderr if either is exceeded,
- turns a missing binary (`ENOENT`) into a clear "install generator-jhipster globally" message.

Every invocation passes `--force`, and only `jdl` runs and app generation also pass `--skip-git` (JHipster 9.4 rejects it on `ci-cd`, `export-jdl`, `docker-compose` and `kubernetes`). The server never runs `jhipster` interactively. The spawn command and arguments are resolved through `config.ts`: an unpinned setup runs the global `jhipster`, a pinned `JHIPSTER_MCP_GENERATOR_VERSION` dispatches via `npx`, and `JHIPSTER_MCP_DEFAULT_ARGS` are appended here. The sandbox root (`JHIPSTER_MCP_ROOT`) is **not** enforced in this wrapper — it's checked at the user-facing boundary (tool handlers, `applyJdl`, resource `dirOf`) so the isolated preview/export temp dirs, which live outside any root, aren't rejected.

## Applying JDL (`apply.ts`)

JDL-applying tools build their JDL string, then call `applyJdl()`. First, when the project has entities and the JDL has no `application` block and changes entities, `withProjectModel()` runs `exportJdlIsolated()` and merges the project's model into the JDL with `mergeProjectModel()` ([jdl/merge.ts](../src/jdl/merge.ts)), since JHipster validates each JDL file alone and would reject references to existing entities. The merge also works out which entities the change touches. JDL that can't be split into statements is passed through unmerged, so JHipster reports the error. Then it branches:

- **Persist (normal):** write the JDL to a hidden `.jhipster-mcp-<id>.jdl` in the `workingDirectory` (JHipster only reads JDL files inside the project), run `jhipster jdl <file> --force --skip-git`, and remove the file, even when the run fails. `import_jdl` with `jdlFilename`, `create_app_from_jdl` (`app.jdl`) and `generate_deployment` (`deployment.jdl`) keep theirs.
- **Dry run / validate:** call `runJdlIsolated()` — make a temp dir, copy the project in (without `node_modules`, `.git`, `.gradle`, `.angular` and build output at any depth, since generating an entity edits the app's own files; symlinks are copied as the files they point to, and a failed copy is reported instead of previewing a partial project), write `preview.jdl`, run `jhipster jdl preview.jdl --force --skip-git --skip-install` **there**, parse the output, and delete the temp dir.

When the JDL was merged, a plain `jhipster jdl` would regenerate, with `--force`, every entity in the file. So both branches apply it in two steps instead (`runJdlFile()`): `jhipster jdl <file> --json-only` updates `.jhipster/`, the untouched entities' JSON files are restored, and `jhipster entities <names> --force` regenerates the touched entities plus the entities they reference, which JHipster 9.4 needs loaded ("could not find the entity"). `entities` rejects `--skip-git`, and with no names it would regenerate everything, so it's skipped when nothing is touched. A failure in either step restores `.jhipster/`. Projects with `incrementalChangelog: true` use the one-step run, because JHipster diffs against the entity files on disk to write incremental changelogs.

When the JDL was merged, a plain `jhipster jdl` would regenerate, with `--force`, every entity in the file. So both branches apply it in two steps instead (`runJdlFile()`): `jhipster jdl <file> --json-only` updates `.jhipster/`, the untouched entities' JSON files are restored, and `jhipster entities <names> --force` regenerates the touched entities plus the entities they reference, which JHipster 9.4 needs loaded ("could not find the entity"). `entities` rejects `--skip-git`, and with no names it would regenerate everything, so it's skipped when nothing is touched. A failure in either step restores `.jhipster/`. Projects with `incrementalChangelog: true` use the one-step run, because JHipster diffs against the entity files on disk to write incremental changelogs.

Because JHipster's own `--dry-run` wrote files in 9.0 and, in 9.4.0, fails for JDL with a `deployment` block, **isolation is the dependable "no-write" preview** — see [page 7](07-context-management.md#4-dry-run-is-isolation-not-a-flag). A third helper, `exportJdlIsolated()`, backs the `jhipster://project/jdl` resource the same way: it runs `export-jdl` in a temp copy so reading your model never mutates it. Before exporting, `markBuiltInRelationships()` flags relationships to User or Authority as built in when the entity file predates JHipster 8 and doesn't say so, since export-jdl drops relationships to entities it can't find. It edits only the temp copy, which is copied with symlinks resolved, so the change can't reach the project.

## Parsing into structured output (`result.ts`)

Generator output (much of which arrives on **stderr**) is run through a parser that strips ANSI codes, recognizes Yeoman file-action lines (`create`/`force`/`conflict`/…), extracts entity names from the applied JDL, and collects warnings. The result is validated against a shared zod `outputSchema` and returned as `structuredContent`. The SDK validates that schema **only on success** — so pre-spawn guard failures stay plain `isError` results with no structured payload.

## Input safety (`jdl/builders.ts`)

The agent never hand-concatenates JDL into a shell command. Instead, tools call pure **builder functions** that validate every entity/field/type/package name against strict regexes before assembling the JDL string. `quickLintJdl()` does a fast, spawn-free check (empty input, unbalanced braces, and `checkConfigValues()` for config values JHipster doesn't accept, with comments stripped first) so obviously-broken JDL is rejected without starting the generator.

## Resources & prompts

- **Resources** are registered with the SDK's `ResourceTemplate`. The project-state ones take the project directory as a percent-encoded `{?dir}` query variable (resources have no `workingDirectory` arg); the handler decodes it and reads the filesystem (`yo-rc`, `entities`) or runs the isolated export (`jdl`).
- **Prompts** take plain string arguments and return a single `user` message that steers the agent through the right tools — they hold no logic of their own beyond templating.

## Testing & CI (for contributors)

- Tests run on Node's built-in `node:test` via `tsx` — no Jest/Vitest.
- Tools, resources, and prompts are exercised through a **real in-memory MCP client+server pair**, not by calling handlers directly. The `jhipster` CLI is faked by a script on `PATH` that echoes its `{cwd, args}`, so tests are fast and hermetic.
- CI runs typecheck → build → test across Node 22/24 on Linux, plus the Windows command-lookup security tests on Windows.

For the full contributor-facing detail, see [CLAUDE.md](../CLAUDE.md) at the repo root.

---

That's the engine. Back to the [docs index](README.md), or see the [ROADMAP](ROADMAP.md) for what's next.
