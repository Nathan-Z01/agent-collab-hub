import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { loadConfig } from "./config.js";
import { AceRepository } from "./ace/ace-repository.js";
import { AceService } from "./ace/ace-service.js";
import { createAceRouter } from "./ace/http-router.js";
import {
  DisabledSandboxProvider,
  HttpSandboxProvider,
  type SandboxProvider,
} from "./ace/sandbox-provider.js";
import { AceWebAuth } from "./ace/web-auth.js";
import { DomainError } from "./domain/errors.js";
import { log } from "./logger.js";
import { createMcpServer } from "./mcp/create-server.js";
import { CollaborationService } from "./services/collaboration-service.js";
import { CollaborationRepository } from "./storage/collaboration-repository.js";

const config = loadConfig();
const repository = new CollaborationRepository(config.databasePath);
const service = new CollaborationService(repository);
const aceRepository = new AceRepository(config.databasePath);
const sandboxProvider = createSandboxProvider();
const aceService = new AceService(aceRepository, sandboxProvider, {
  sandboxOperationLeaseMs: config.aceSandboxRequestTimeoutMs + 30_000,
});
const aceWebAuth = new AceWebAuth(config.serverToken);
const aceEventStreams = new Set<Response>();
const app = express();
app.set("trust proxy", config.trustProxy ? 1 : false);
const effectiveAllowedHosts = config.allowedHosts.length > 0
  ? config.allowedHosts
  : isLoopback(config.host) ? ["127.0.0.1", "localhost", "::1"] : [];

app.use((request: Request, response: Response, next: NextFunction) => {
  if (request.path === "/health") {
    next();
    return;
  }
  if (effectiveAllowedHosts.length === 0) {
    next();
    return;
  }
  const hostname = hostName(request.headers.host);
  if (!effectiveAllowedHosts.includes(hostname)) {
    response.status(403).json({ error: { code: "host_not_allowed", message: "Host is not allowed." } });
    return;
  }
  next();
});
app.use(express.json({ limit: "256kb" }));
app.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
  if (isPayloadTooLarge(error)) {
    response.status(413).json({
      error: { code: "payload_too_large", message: "Request body exceeds the 256 KB limit." },
    });
    return;
  }
  const clientError = bodyParserClientError(error);
  if (clientError) {
    response.status(clientError.status).json({
      error: { code: clientError.code, message: clientError.message },
    });
    return;
  }
  next(error);
});

app.get("/health", (_request: Request, response: Response) => {
  response.json({ data: { status: "ok", service: "agent-collab-mcp", version: "0.3.0" } });
});

app.get("/", (_request: Request, response: Response) => {
  response.json({
    data: {
      name: "Agent Collab MCP",
      mcpEndpoint: "/mcp",
      healthEndpoint: "/health",
      operatorStateEndpoint: "/api/v1/projects/:projectId/state",
      aceWorkspace: "/ace/",
      aceApi: "/api/v1/projects/:projectId/ace",
    },
  });
});

const requireServerToken = (request: Request, response: Response, next: NextFunction): void => {
  if (!config.serverToken) {
    next();
    return;
  }
  const authorization = request.headers.authorization;
  const supplied = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!safeTextEqual(supplied, config.serverToken)) {
    response.status(401).json({
      error: { code: "authentication_failed", message: "A valid bearer token is required." },
    });
    return;
  }
  next();
};

const acePublicDirectory = fileURLToPath(new URL("../public/ace", import.meta.url));
app.get(/^\/ace$/, (_request: Request, response: Response) => {
  response.redirect(308, "/ace/");
});
app.use(
  "/ace",
  express.static(acePublicDirectory, {
    index: "index.html",
    setHeaders(response) {
      response.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src http: https:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
      );
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("X-Frame-Options", "DENY");
      response.setHeader("Referrer-Policy", "no-referrer");
    },
  }),
);

app.use(createAceRouter({
  aceService,
  collaborationService: service,
  auth: aceWebAuth,
  eventStreams: aceEventStreams,
}));

app.post("/mcp", requireServerToken, async (request: Request, response: Response) => {
  const server = createMcpServer(service, aceService);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  try {
    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  } catch (error) {
    log("error", "MCP request failed", { error: errorMessage(error) });
    if (!response.headersSent) {
      response.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  } finally {
    await transport.close();
    await server.close();
  }
});

app.get("/mcp", requireServerToken, (_request: Request, response: Response) => {
  response.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "GET is unavailable for this stateless MCP endpoint." },
    id: null,
  });
});

app.delete("/mcp", requireServerToken, (_request: Request, response: Response) => {
  response.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "DELETE is unavailable for this stateless MCP endpoint." },
    id: null,
  });
});

app.get(
  "/api/v1/projects/:projectId/state",
  requireServerToken,
  (request: Request, response: Response) => {
    try {
      const projectIdParameter = request.params.projectId;
      const projectId = Array.isArray(projectIdParameter)
        ? (projectIdParameter[0] ?? "")
        : (projectIdParameter ?? "");
      response.json({ data: service.getProjectStateForOperator(projectId) });
    } catch (error) {
      if (error instanceof DomainError) {
        response.status(error.code === "not_found" ? 404 : 422).json({
          error: { code: error.code, message: error.message, details: error.details },
        });
        return;
      }
      log("error", "Operator state request failed", { error: errorMessage(error) });
      response.status(500).json({
        error: { code: "internal_error", message: "Internal server error." },
      });
    }
  },
);

app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
  log("error", "Unhandled HTTP request failure", { error: errorMessage(error) });
  response.status(500).json({
    error: { code: "internal_error", message: "Internal server error." },
  });
});

const httpServer = app.listen(config.port, config.host, () => {
  log("info", "Agent Collab MCP listening", {
    host: config.host,
    port: config.port,
    databasePath: config.databasePath,
    authentication: config.serverToken ? "bearer" : "local-only/no-token",
    aceSandbox: sandboxProvider.capabilities(),
  });
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log("info", "Shutting down Agent Collab MCP", { signal });
    for (const stream of aceEventStreams) {
      stream.end();
    }
    aceEventStreams.clear();
    const forceClose = setTimeout(() => {
      httpServer.closeAllConnections();
    }, 5_000);
    forceClose.unref();
    httpServer.close(() => {
      clearTimeout(forceClose);
      aceRepository.close();
      repository.close();
      process.exit(0);
    });
  });
}

function safeTextEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createSandboxProvider(): SandboxProvider {
  if (!config.aceSandboxApiUrl || !config.aceSandboxToken) {
    return new DisabledSandboxProvider();
  }
  return new HttpSandboxProvider({
    baseUrl: config.aceSandboxApiUrl,
    token: config.aceSandboxToken,
    providerName: config.aceSandboxProviderName,
    isolation: config.aceSandboxIsolation,
    requestTimeoutMs: config.aceSandboxRequestTimeoutMs,
  });
}

function isPayloadTooLarge(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "type" in error &&
    error.type === "entity.too.large",
  );
}

function bodyParserClientError(error: unknown): {
  status: 400 | 415;
  code: "invalid_json" | "invalid_request" | "unsupported_encoding";
  message: string;
} | null {
  if (!error || typeof error !== "object" || !("type" in error)) {
    return null;
  }
  if (error.type === "entity.parse.failed") {
    return { status: 400, code: "invalid_json", message: "Request body must be valid JSON." };
  }
  if (error.type === "encoding.unsupported" || error.type === "charset.unsupported") {
    return {
      status: 415,
      code: "unsupported_encoding",
      message: "Request body encoding is not supported.",
    };
  }
  const status = "status" in error && typeof error.status === "number"
    ? error.status
    : "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode
      : null;
  if (status !== null && status >= 400 && status < 500) {
    return {
      status: status === 415 ? 415 : 400,
      code: status === 415 ? "unsupported_encoding" : "invalid_request",
      message: status === 415
        ? "Request body encoding is not supported."
        : "Request body is invalid.",
    };
  }
  return null;
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function hostName(hostHeader: string | undefined): string {
  const value = hostHeader?.trim().toLowerCase() ?? "";
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end > 1 ? value.slice(1, end) : "";
  }
  return value.split(":")[0] ?? "";
}
