import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { loadConfig } from "./config.js";
import { log } from "./logger.js";
import { createMcpServer } from "./mcp/create-server.js";
import { CollaborationService } from "./services/collaboration-service.js";
import { CollaborationRepository } from "./storage/collaboration-repository.js";

const config = loadConfig();
const repository = new CollaborationRepository(config.databasePath);
const service = new CollaborationService(repository);
const server = createMcpServer(service);
const transport = new StdioServerTransport();

await server.connect(transport);
log("info", "Agent Collab MCP started over stdio", { databasePath: config.databasePath });

process.on("SIGINT", async () => {
  await server.close();
  repository.close();
  process.exit(0);
});
