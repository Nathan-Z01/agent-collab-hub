import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { AceRepository } from "./ace/ace-repository.js";
import { AceService } from "./ace/ace-service.js";
import {
  DisabledSandboxProvider,
  HttpSandboxProvider,
} from "./ace/sandbox-provider.js";
import { loadConfig } from "./config.js";
import { log } from "./logger.js";
import { createMcpServer } from "./mcp/create-server.js";
import { CollaborationService } from "./services/collaboration-service.js";
import { CollaborationRepository } from "./storage/collaboration-repository.js";

const config = loadConfig();
const repository = new CollaborationRepository(config.databasePath);
const service = new CollaborationService(repository);
const aceRepository = new AceRepository(config.databasePath);
const sandboxProvider = config.aceSandboxApiUrl && config.aceSandboxToken
  ? new HttpSandboxProvider({
      baseUrl: config.aceSandboxApiUrl,
      token: config.aceSandboxToken,
      providerName: config.aceSandboxProviderName,
      isolation: config.aceSandboxIsolation,
      requestTimeoutMs: config.aceSandboxRequestTimeoutMs,
    })
  : new DisabledSandboxProvider();
const aceService = new AceService(aceRepository, sandboxProvider, {
  sandboxOperationLeaseMs: config.aceSandboxRequestTimeoutMs + 30_000,
});
const server = createMcpServer(service, aceService);
const transport = new StdioServerTransport();

await server.connect(transport);
log("info", "Agent Collab MCP started over stdio", { databasePath: config.databasePath });

process.on("SIGINT", async () => {
  await server.close();
  aceRepository.close();
  repository.close();
  process.exit(0);
});
