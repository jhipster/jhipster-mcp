import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";

describe("server instructions", () => {
  it("are sent at initialize and name only tools and resources that exist", async () => {
    const server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientTransport);
    try {
      const instructions = client.getInstructions() ?? "";
      assert.ok(instructions.length > 0);

      const tools = new Set((await client.listTools()).tools.map((t) => t.name));
      for (const name of instructions.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) {
        assert.ok(tools.has(name), `instructions mention ${name}, which isn't a tool`);
      }

      const resources = (await client.listResources()).resources.map((r) => r.uri);
      const templates = (await client.listResourceTemplates()).resourceTemplates.map((t) =>
        t.uriTemplate.replace(/\{.*\}$/, ""),
      );
      for (const uri of instructions.match(/jhipster:\/\/[a-z/-]+/g) ?? []) {
        assert.ok(resources.includes(uri) || templates.includes(uri), `instructions mention ${uri}, which isn't a resource`);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
