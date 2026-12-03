/**
 * Server instructions: sent to the client at initialize. Hosts such as Claude Code put them in the
 * agent's system prompt, so they're the one place to say how the tools fit together. Keep them short.
 */
export const SERVER_INSTRUCTIONS = `This server drives the JHipster generator (the \`jhipster\` CLI on PATH) through JDL.

- Every tool takes an absolute \`workingDirectory\`. There is no current directory.
- New app, or a whole microservices architecture: write one JDL document with the application block(s), entities, relationships, options and any deployment blocks, then call create_app_from_jdl once on an empty directory. With several application blocks, JHipster generates each app into a folder named after its baseName, and deployments into docker-compose/ or kubernetes/.
- Existing project: read jhipster://project/jdl?dir=<absolute path> first (or jhipster://project/entities or jhipster://project/yo-rc with the same query) to see the current model, then apply coordinated changes with one import_jdl call. add_entity, add_relationship and set_option are shortcuts for single changes.
- Preview: dryRun: true on any applying tool generates into a throwaway copy and reports what would change. validate_jdl checks JDL without touching anything.
- JDL syntax: read jhipster://docs/jdl-grammar. The config block takes JDL option names, which aren't the same as .yo-rc.json keys: write packageName, never packageFolder (JHipster derives it). In JHipster 9, a relationship to User needs \`with builtInEntity\`, and pagination is set with \`paginate <entities> with pagination\` or \`with infinite-scroll\`. In a deployment block, set serviceDiscoveryType to match the apps: JHipster 9.4 defaults deployments to consul even when the apps use eureka.
- This server generates code only. It doesn't build, run or test apps; project_commands reports the commands to do that.`;
