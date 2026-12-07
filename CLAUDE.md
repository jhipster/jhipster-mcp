# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

An **MCP (Model Context Protocol) server** that lets AI agents drive the [JHipster](https://github.com/jhipster/generator-jhipster) CLI to scaffold and evolve applications via **JDL** (JHipster Domain Language). The server spawns the user's **global `jhipster` binary**; it does not bundle the generator.

Transport is **stdio**. The entry point is [src/index.ts](src/index.ts), which connects the server built by `createServer()` in [src/server.ts](src/server.ts).

## Documentation

User-facing documentation lives in [docs/](docs/) (a numbered, progressive guide for JHipster users new to MCP — installation, tools/resources/prompts reference, context management, advanced usage, and an engine page that mirrors this file). **Keep it in sync as features land:** when a roadmap item ships, update the relevant `docs/*.md` page alongside the code, the same way you update the README. The roadmap itself is [docs/ROADMAP.md](docs/ROADMAP.md).

## Commands

```bash
npm run build       # tsup → dist/index.js (the published binary)
npm run dev         # tsup --watch
npm run typecheck   # tsc --noEmit (checks src AND test)
npm test            # node --test via tsx, runs test/**/*.test.ts
npm run test:watch  # tests in watch mode
npm start           # node dist/index.js (must build first)
```

Always run `npm run typecheck` and `npm test` before considering a change done.

## Architecture

```
src/
  index.ts            # connects the server to the stdio transport
  server.ts           # createServer(): registers all tools + resources + prompts, sets the instructions
  instructions.ts     # server instructions, which hosts put in the agent's system prompt
  jhipster.ts         # spawn wrapper around the `jhipster` CLI + result formatting
  apply.ts            # applyJdl() — shared persist-vs-dry-run + result formatting
  progress.ts         # makeProgressReporter() — streams output as progress notes
  result.ts           # toStructuredResult() + shared outputSchema (parses generator output)
  jdl/builders.ts     # pure JDL string builders + quickLintJdl, strict name validation
  jdl/merge.ts        # splits JDL into statements; merges the project's model into incoming JDL
  tools/*.ts          # one MCP tool per file, each exports register<Name>(server)
  resources/*.ts      # one MCP resource per file, each exports register<Name>(server)
  prompts/*.ts        # one MCP prompt per file, each exports register<Name>(server)
```

Data flow: a JDL-applying tool builds its JDL, then calls `applyJdl()` ([src/apply.ts](src/apply.ts)), which either writes the JDL to a hidden `.jhipster-mcp-<id>.jdl` in `workingDirectory` (JHipster only reads JDL files inside the project), runs `jhipster jdl <file> --force --skip-git` and removes the file, or keeps it when `import_jdl`/`create_app_from_jdl`/`generate_deployment` name one, or (when `dryRun`) calls `runJdlIsolated()` — generate in a throwaway temp dir and discard. All five applying tools (`create_app_from_jdl`, `import_jdl`, `add_entity`, `add_relationship`, `set_option`) share this and expose a `dryRun` flag. `validate_jdl` always isolates: local `quickLintJdl` first, then (with a project) the same `withProjectModel` merge the applying tools use, then `runJdlIsolated`. When the project has entities and the JDL refers to them, `applyJdl` first merges the project's exported model in ([src/jdl/merge.ts](src/jdl/merge.ts)) and applies it in two steps (`jhipster jdl --json-only`, then `jhipster entities <touched and referenced>`), so untouched entities aren't force-regenerated; see docs/09.

**Important — dry-run is isolation, not a flag.** JHipster 9.0's `--dry-run` only *printed conflicts* and still wrote files. 9.4.0's writes nothing unless the JDL has a `deployment` block; with one it fails and leaves an empty deployment folder. So a dependable no-write preview, whatever the installed version, means generating in a temp dir. `runJdlIsolated` copies the project into the temp dir (without `node_modules`, `.git`, `.gradle`, `.angular` and build output at any depth, with symlinks dereferenced so writes can't reach the project; generating an entity edits app files such as `CacheConfiguration.java`, so `.yo-rc.json` + `.jhipster/` alone aren't enough), runs `jhipster jdl preview.jdl --force --skip-git --skip-install` there, then `rm`s it. Don't rely on `--dry-run` for no writes.

## Conventions (match these)

- **ESM with `.js` import extensions** in TypeScript source (e.g. `import { runJhipster } from "../jhipster.js"`). Required for Node ESM resolution; tsup/tsx honor it.
- **Tool schemas are zod 4 objects.** Define a raw shape (a plain object of zod validators) and pass `z.object(shape)` as `inputSchema`/`outputSchema` to `server.registerTool(name, { title, description, inputSchema }, handler)`, and as `argsSchema` to `registerPrompt`. The MCP SDK is v2 (`@modelcontextprotocol/server`, and `@modelcontextprotocol/client` in tests); its raw-shape overload is deprecated.
- **Every tool takes an absolute `workingDirectory`.** The server has no notion of a cwd. Validate it via `assertDirectoryExists` (already done inside `runJhipster`).
- **Non-interactive always.** Pass `--force` to every generator invocation, and `--skip-git` only to `jhipster jdl` and app generation; JHipster 9.4 rejects `--skip-git` on `ci-cd`, `export-jdl`, `docker-compose` and `kubernetes` ("unknown option"). The spawn wrapper sets `CI=true` and ignores stdin, so a generator that prompts fails at once (with a hint to pass the answer as an option) instead of waiting for the timeout. Never run `jhipster` interactively.
- **Spawn with `shell: false`** — no shell. Spawning goes through `cross-spawn` (≥ 7.1.2) so Windows `.cmd` shims (npm's `jhipster.cmd`) run, through `cmd.exe` with quoted arguments. On Windows never hand cross-spawn a bare name: its lookup searches the spawn's cwd (the project) first, so `runJhipster` passes the full path from `resolveWindowsCommand` (trusted PATH entries only) and gives the child only those entries. Containment is checked on paths as written and resolved with `realpathSync.native` (junctions, symlinks, 8.3 short names), for the working directory, each PATH entry, the found file and `ComSpec`; anything that can't be resolved is dropped or refused. A run in a temp copy of the project passes `projectDir` so the real project counts as untrusted too. Validate any user-influenced args (see `run_jhipster`'s allowlist + `ARG_PATTERN`).
- **JDL injection guard:** entity/field/type/package names are validated against strict regex in [src/jdl/builders.ts](src/jdl/builders.ts). Reuse those builders rather than hand-concatenating JDL.
- Handlers return `{ isError, content: [{ type: "text", text }] }`. A thrown error is also surfaced by the SDK as an `isError` result.
- **Structured output:** every jhipster-running tool declares `outputSchema: structuredOutputShape` and returns `structuredContent: toStructuredResult(result, { jdl?, dryRun? })`. The SDK validates `structuredContent` against the schema **only on non-error results** — pre-spawn guard failures (allowlist, empty-dir, lint) stay `isError` with no `structuredContent` and are fine. `StructuredRunResult` has an index signature so it satisfies the SDK's `{ [x: string]: unknown }` requirement.

## Adding a new tool

1. Create `src/tools/<name>.ts` exporting `register<Name>(server: McpServer)`.
2. If it emits JDL, add/reuse a builder in `src/jdl/builders.ts` (with name validation).
3. Register it in [src/server.ts](src/server.ts). If agents need to know when to use it, add a line to [src/instructions.ts](src/instructions.ts).
4. Add a test in `test/tools/<name>.test.ts` (pattern below).

## Testing approach

- Runner: Node's built-in `node:test` driven by `tsx` — **no Jest/Vitest.**
- Tools/resources are tested through a **real in-memory MCP client+server pair** ([test/helpers/mcp.ts](test/helpers/mcp.ts)), not by calling handlers directly.
- The `jhipster` CLI is faked by [test/helpers/fakeJhipster.ts](test/helpers/fakeJhipster.ts): it writes a fake `jhipster` script to a temp dir, prepends it to `PATH`, and echoes `{cwd, args}` as JSON. Use `FAKE_JHIPSTER_EXIT` / `FAKE_JHIPSTER_STDERR` to simulate failures. Like JHipster 9.4, it rejects `--ci-cd=<x>` and `--skip-git` on `ci-cd` and `export-jdl`, and `FAKE_JHIPSTER_PROMPT` makes it ask a question that fails when stdin closes. The JSDoc in that file lists the other `FAKE_JHIPSTER_*` options. Always `restorePath()` + `cleanup()` in a `finally`.
- Gotcha: on macOS, `/var/folders/...` canonicalizes to `/private/var/folders/...` — compare against `fs.realpath(dir)`, not the raw temp path.
- Changes that affect how an agent uses the server (tool descriptions, prompts, server instructions, result text) should be checked with [jhipster-mcp-evals](https://github.com/jhipster/jhipster-mcp-evals) against a build of the branch (`./run.py <eval> --server <this checkout>`), and the before/after pass rates should go in the PR.

## Gotchas

- `tsconfig.json` has `rootDir: "."` and includes both `src` and `test` so tests typecheck. tsup still builds only `src/index.ts` via its explicit `entry`, so test files never ship in `dist`.
- The published artifact is `dist/index.js` with a `#!/usr/bin/env node` banner (added by tsup) and is `chmod +x`. The `bin` field points there.
- CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs typecheck → build → test on Node 22 & 24 (ubuntu). Keep changes green on both. A separate `windows-security` job (windows-latest, Node 22) runs typecheck → build → `test/windowsCommand.test.ts` only, since the rest of the suite assumes POSIX; its symlink fixtures need the runner's elevation and fail rather than skip when `CI` is set.
- License is Apache-2.0; keep the `LICENSE` header/year consistent if adding notices.

## Out of scope for this server

It does not run `mvn`/`npm` builds, start generated apps, run their tests, or touch git. Those belong to the host's own shell tooling.

## Roadmap

Ongoing improvement work is tracked in [docs/ROADMAP.md](docs/ROADMAP.md) — check it at the start of a session to see what's in progress and what's next. Update the Status column and the decision log as items land, and update the matching [docs/](docs/) page(s) for any user-visible change.
