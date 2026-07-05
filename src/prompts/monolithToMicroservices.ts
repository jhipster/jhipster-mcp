import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";

const argsSchema = {
  workingDirectory: z
    .string()
    .describe("Absolute path of the existing monolith to use as the source of truth."),
  targetDirectory: z
    .string()
    .describe("Absolute path of an empty directory where the microservices JDL will be generated."),
  services: z
    .string()
    .describe(
      "How to split the domain into services, e.g. `orders: Order, OrderItem; catalog: Product, Category`. Entities not listed stay on the gateway.",
    ),
  gatewayName: z.string().optional().describe("Name for the gateway application (default `gateway`)."),
};

export function registerMonolithToMicroservices(server: McpServer): void {
  server.registerPrompt(
    "monolith_to_microservices",
    {
      title: "Plan a monolith → microservices split",
      description:
        "Turn an existing monolith's model into a gateway + microservice JDL, assigning entities to services.",
      argsSchema: z.object(argsSchema),
    },
    ({ workingDirectory, targetDirectory, services, gatewayName }) => {
      const dirParam = encodeURIComponent(workingDirectory);
      const gw = gatewayName || "gateway";
      const text = `Convert the JHipster monolith at \`${workingDirectory}\` into a microservices architecture, generating into \`${targetDirectory}\`.

1. Read the \`jhipster://project/jdl?dir=${dirParam}\` resource to get the monolith's current model (entities, fields, relationships, options) as a single JDL document. This is your source of truth — preserve the existing field definitions.
2. Design the split. Requested layout: ${services}
   - Create one \`application { config { applicationType microservice ... } }\` block per service, each with its own \`baseName\`, a distinct \`serverPort\` (8081, 8082, …), and an \`entities <Comma,List>\` line naming the entities it owns.
   - Add one \`application { config { applicationType gateway, baseName ${gw} ... } }\` block as the front door. Entities not assigned to any service stay with the gateway.
   - Keep \`authenticationType\`, \`databaseType\`, and \`packageName\` consistent with the monolith unless there's a reason to diverge; microservices typically use \`jwt\` or \`oauth2\`.
3. Carry over the entity definitions and relationships from step 1. Relationships between your own entities should not cross service boundaries: flag any in the source model that would, and either keep both entities in the same service or replace the relationship with an id reference. Relationships to User (\`with builtInEntity\`) are different: with \`authenticationType oauth2\`, every service has its own synced User table, so keep them as they are. With jwt or session, JHipster refuses User relationships in microservices, so replace them with a String field holding the user's login, but only on entities that move into a microservice. Entities that stay on the gateway keep their User relationships.
4. Carry over the monolith's entity options (\`paginate\`, \`service\`, \`dto\`, and so on) exactly as they are. Don't add options it doesn't have, with one exception: add \`microservice <Entities> with <service>\` for each service's entities, so the gateway proxies them instead of generating its own tables.
5. Validate the assembled JDL with the \`validate_jdl\` tool, without a \`workingDirectory\` (the target may not exist yet). It already generates the JDL in a throwaway directory. Make sure \`${targetDirectory}\` is empty or doesn't exist, then generate for real with \`create_app_from_jdl\` targeting it. A separate dry run isn't needed.

Consult \`jhipster://docs/jdl-grammar\` for the microservice/gateway JDL syntax.`;

      return {
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );
}
