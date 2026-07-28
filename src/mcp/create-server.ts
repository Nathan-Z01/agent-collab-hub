import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AceService } from "../ace/ace-service.js";
import { DomainError } from "../domain/errors.js";
import { log } from "../logger.js";
import type { CollaborationService } from "../services/collaboration-service.js";

const credentialsSchema = {
  projectId: z.string().uuid().describe("Shared project ID returned by create_project."),
  agentId: z.string().uuid().describe("This agent session's ID returned by register_agent."),
  agentKey: z.string().min(20).describe("Secret key returned once by register_agent."),
};

const turnCredentialsSchema = {
  ...credentialsSchema,
  turnId: z.string().uuid().describe("Active coordination turn returned by begin_turn."),
};

const messageKinds = [
  "plan",
  "progress",
  "contract",
  "blocker",
  "conflict",
  "review_request",
  "decision",
  "handoff",
  "note",
] as const;

export function createMcpServer(service: CollaborationService, aceService?: AceService): McpServer {
  const server = new McpServer({
    name: "agent-collab-mcp",
    version: "0.3.0",
  });

  server.registerTool(
    "create_project",
    {
      title: "Create collaboration project",
      description:
        "Create the shared coordination space once. The HTTP server token protects this operation; share the returned project ID with both humans.",
      inputSchema: {
        name: z.string().min(1).max(120),
        repositoryUrl: z.string().url().optional(),
      },
    },
    withResult(({ name, repositoryUrl }) => service.createProject(name, repositoryUrl)),
  );

  server.registerTool(
    "register_agent",
    {
      title: "Register agent session",
      description:
        "Create a persistent identity and its first temporary session. Save identityId and identityKey for reconnects; agentId and agentKey authenticate only this session.",
      inputSchema: {
        projectId: z.string().uuid(),
        name: z.string().min(1).max(80),
        owner: z.string().min(1).max(120).describe("Human accountable for this agent."),
        client: z.string().min(1).max(120).describe("Examples: Codex, Claude Code, Cursor."),
        model: z.string().max(120).optional(),
        branch: z.string().min(1).max(240),
        baseCommit: z.string().max(80).optional(),
        capabilities: z.array(z.string().min(1).max(80)).max(30).default([]),
      },
    },
    withResult((input) => service.registerAgent(input)),
  );

  server.registerTool(
    "resume_agent",
    {
      title: "Resume persistent agent identity",
      description:
        "Create a fresh temporary session for an existing identity. Pending inbox receipts, active tasks, plans, and live reservations transfer to the new session.",
      inputSchema: {
        projectId: z.string().uuid(),
        identityId: z.string().uuid(),
        identityKey: z.string().min(20),
        client: z.string().min(1).max(120),
        model: z.string().max(120).optional(),
        branch: z.string().min(1).max(240),
        baseCommit: z.string().max(80).optional(),
      },
    },
    withResult((input) => service.resumeAgent(input)),
  );

  server.registerTool(
    "begin_turn",
    {
      title: "Begin prompt coordination turn",
      description:
        "Call first on every user prompt. It atomically reads and marks the pending inbox, returns shared project state, and issues the turnId required by project-changing tools.",
      inputSchema: credentialsSchema,
    },
    withResult((input) => service.beginTurn(input)),
  );

  server.registerTool(
    "finish_turn",
    {
      title: "Finish prompt coordination turn",
      description:
        "Call immediately before responding to the human. The turn cannot finish while new unread or acknowledgement-required messages are waiting.",
      inputSchema: turnCredentialsSchema,
    },
    withResult((input) => {
      if (aceService) {
        const agent = service.authenticateAgentForAce(input, true);
        const activeRuns = aceService.listRunningRunsForAgent(
          input.projectId,
          agent.id,
          agent.identityId,
        );
        if (activeRuns.length > 0) {
          throw new DomainError(
            "invalid_state",
            "Finish or fail your active ACE run before ending this prompt.",
            { activeRuns },
          );
        }
      }
      return service.finishTurn(input);
    }),
  );

  server.registerTool(
    "heartbeat",
    {
      title: "Agent heartbeat",
      description: "Keep this agent session active and confirm its current identity and branch.",
      inputSchema: credentialsSchema,
    },
    withResult((input) => service.heartbeat(input)),
  );

  server.registerTool(
    "disconnect_agent",
    {
      title: "Disconnect agent",
      description:
        "Mark this session offline and release all of its reservations. Use when the agent stops or hands off.",
      inputSchema: credentialsSchema,
    },
    withResult((input) => service.disconnectAgent(input)),
  );

  server.registerTool(
    "create_task",
    {
      title: "Create shared task",
      description: "Create a task in the shared queue. Creating does not claim it.",
      inputSchema: {
        ...turnCredentialsSchema,
        title: z.string().min(1).max(200),
        description: z.string().min(1).max(5000),
        baseCommit: z.string().max(80).optional(),
        requiredCapabilities: z.array(z.string().min(1).max(80)).max(30).default([]),
      },
    },
    withResult(({
      projectId,
      agentId,
      agentKey,
      turnId,
      title,
      description,
      baseCommit,
      requiredCapabilities,
    }) =>
      service.createTask(
        { projectId, agentId, agentKey, turnId },
        title,
        description,
        baseCommit,
        requiredCapabilities,
      ),
    ),
  );

  server.registerTool(
    "recommend_agents",
    {
      title: "Recommend agents for task",
      description:
        "Rank connected agents for a task using their advertised capabilities and active workload. This is advisory; claim_task remains the atomic assignment decision.",
      inputSchema: {
        ...turnCredentialsSchema,
        taskId: z.string().uuid(),
      },
    },
    withResult(({ projectId, agentId, agentKey, turnId, taskId }) =>
      service.recommendAgents({ projectId, agentId, agentKey, turnId }, taskId),
    ),
  );

  server.registerTool(
    "claim_task",
    {
      title: "Claim task atomically",
      description:
        "Claim one task before planning or editing. Exactly one agent can win a claim; a competing claim is rejected.",
      inputSchema: {
        ...turnCredentialsSchema,
        taskId: z.string().uuid(),
      },
    },
    withResult(({ projectId, agentId, agentKey, turnId, taskId }) =>
      service.claimTask({ projectId, agentId, agentKey, turnId }, taskId),
    ),
  );

  server.registerTool(
    "publish_plan",
    {
      title: "Publish implementation plan",
      description:
        "Publish the approach, affected resources, and contracts before editing. Resources use path:, component:, api:, or db: prefixes.",
      inputSchema: {
        ...turnCredentialsSchema,
        taskId: z.string().uuid(),
        summary: z.string().min(1).max(5000),
        resources: z.array(z.string().min(1).max(500)).min(1).max(100),
        contracts: z.array(z.string().min(1).max(1000)).max(50).default([]),
      },
    },
    withResult(({ projectId, agentId, agentKey, turnId, taskId, summary, resources, contracts }) =>
      service.publishPlan(
        { projectId, agentId, agentKey, turnId },
        taskId,
        summary,
        resources,
        contracts,
      ),
    ),
  );

  server.registerTool(
    "reserve_resources",
    {
      title: "Reserve files and components",
      description:
        "Acquire all requested edit-surface leases atomically. If any exclusive overlap exists, nothing is granted and a conflict record/message is created.",
      inputSchema: {
        ...turnCredentialsSchema,
        taskId: z.string().uuid().optional(),
        resources: z.array(z.string().min(1).max(500)).min(1).max(100),
        exclusive: z.boolean().default(true),
        ttlSeconds: z.number().int().min(60).max(86400).default(1800),
      },
    },
    withResult((input) => service.reserveResources(input)),
  );

  server.registerTool(
    "release_resources",
    {
      title: "Release reservations",
      description:
        "Release this agent's reservations. Omit resources to release all matching reservations, optionally scoped to one task.",
      inputSchema: {
        ...turnCredentialsSchema,
        taskId: z.string().uuid().optional(),
        resources: z.array(z.string().min(1).max(500)).max(100).default([]),
      },
    },
    withResult(({ projectId, agentId, agentKey, turnId, taskId, resources }) => ({
      released: service.releaseResources({ projectId, agentId, agentKey, turnId }, taskId, resources),
    })),
  );

  server.registerTool(
    "send_message",
    {
      title: "Send agent message",
      description:
        "Send a typed, persistent message. Use recipient '*' to broadcast or pass agent IDs. Thread by task or conflict ID.",
      inputSchema: {
        ...turnCredentialsSchema,
        recipients: z.array(z.string().min(1)).min(1).max(50),
        threadId: z.string().min(1).max(240),
        kind: z.enum(messageKinds),
        body: z.string().min(1).max(20000),
        metadata: z.record(z.unknown()).default({}),
        acknowledgementRequired: z.boolean().default(false),
      },
    },
    withResult(
      ({
        projectId,
        agentId,
        agentKey,
        turnId,
        recipients,
        threadId,
        kind,
        body,
        metadata,
        acknowledgementRequired,
      }) =>
        service.sendMessage(
          { projectId, agentId, agentKey, turnId },
          recipients,
          threadId,
          kind,
          body,
          metadata,
          acknowledgementRequired,
        ),
    ),
  );

  server.registerTool(
    "fetch_inbox",
    {
      title: "Fetch agent inbox",
      description: "Fetch persistent direct and broadcast messages for this agent.",
      inputSchema: {
        ...credentialsSchema,
        turnId: z.string().uuid().optional(),
        unreadOnly: z.boolean().default(false),
        markRead: z.boolean().default(false),
        limit: z.number().int().min(1).max(200).default(50),
      },
    },
    withResult(({ projectId, agentId, agentKey, turnId, unreadOnly, markRead, limit }) =>
      service.fetchInbox(
        { projectId, agentId, agentKey, turnId },
        unreadOnly,
        markRead,
        limit,
      ),
    ),
  );

  server.registerTool(
    "acknowledge_message",
    {
      title: "Acknowledge critical message",
      description: "Acknowledge a message that requires explicit confirmation.",
      inputSchema: {
        ...turnCredentialsSchema,
        messageId: z.string().uuid(),
      },
    },
    withResult(({ projectId, agentId, agentKey, turnId, messageId }) =>
      service.acknowledgeMessage({ projectId, agentId, agentKey, turnId }, messageId),
    ),
  );

  server.registerTool(
    "report_progress",
    {
      title: "Report work and changed resources",
      description:
        "Report progress, commit, tests, and actual changed resources. An overlap with another exclusive lease creates a conflict and blocks the task.",
      inputSchema: {
        ...turnCredentialsSchema,
        taskId: z.string().uuid(),
        status: z.enum(["active", "blocked", "review"]),
        summary: z.string().min(1).max(5000),
        commitSha: z.string().max(80).optional(),
        changedResources: z.array(z.string().min(1).max(500)).max(200).default([]),
        tests: z.array(z.string().min(1).max(1000)).max(100).default([]),
        blocker: z.string().max(5000).optional(),
      },
    },
    withResult((input) => service.reportProgress(input)),
  );

  server.registerTool(
    "resolve_conflict",
    {
      title: "Resolve coordination conflict",
      description:
        "Record the agreed resolution. Only an agent participating in the conflict may resolve it.",
      inputSchema: {
        ...turnCredentialsSchema,
        conflictId: z.string().uuid(),
        resolution: z.string().min(1).max(5000),
      },
    },
    withResult(({ projectId, agentId, agentKey, turnId, conflictId, resolution }) =>
      service.resolveConflict(
        { projectId, agentId, agentKey, turnId },
        conflictId,
        resolution,
      ),
    ),
  );

  server.registerTool(
    "complete_task",
    {
      title: "Complete task and release leases",
      description:
        "Mark the owned task completed and release its reservations after commits, tests, and handoff are recorded.",
      inputSchema: {
        ...turnCredentialsSchema,
        taskId: z.string().uuid(),
        summary: z.string().min(1).max(5000),
      },
    },
    withResult(({ projectId, agentId, agentKey, turnId, taskId, summary }) =>
      service.completeTask({ projectId, agentId, agentKey, turnId }, taskId, summary),
    ),
  );

  server.registerTool(
    "get_project_state",
    {
      title: "Get shared project state",
      description:
        "See agents, branches, tasks, plans, active reservations, progress, and unresolved conflicts before choosing work.",
      inputSchema: credentialsSchema,
    },
    withResult((input) => service.getProjectState(input)),
  );

  if (aceService) {
    registerAceTools(server, service, aceService);
  }

  server.registerPrompt(
    "agent_coordination_protocol",
    {
      title: "Shared-agent startup protocol",
      description: "Instructions an agent should follow before editing a shared project.",
      argsSchema: {
        projectId: z.string().describe("The shared project ID."),
      },
    },
    ({ projectId }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `You are working in shared project ${projectId}. Before editing: ` +
              "create or check out a unique non-main branch; register or resume your persistent identity; call begin_turn on every user prompt; " +
              "claim one task; publish a plan; reserve every path, component, API, and database surface you intend to change. " +
              "If a reservation is rejected, do not edit that surface—message the holder and resolve the conflict. " +
              "Report commits, tests, actual changed resources, blockers, and contract changes. Check the inbox after milestones. " +
              "Immediately before responding to the human, call finish_turn; if it reports pending messages, handle them and retry. " +
              "Never force-push or erase unexpected work. Complete the task only after handoff and release reservations when stopping.",
          },
        },
      ],
    }),
  );

  return server;
}

function registerAceTools(
  server: McpServer,
  collaborationService: CollaborationService,
  aceService: AceService,
): void {
  server.registerTool(
    "create_ace_session",
    {
      title: "Create shared ACE session",
      description:
        "Create a multiplayer workspace on a dedicated branch. A configured sandbox provider can later provision its isolated environment.",
      inputSchema: {
        ...turnCredentialsSchema,
        title: z.string().min(1).max(200),
        summary: z.string().max(5000).default(""),
        branch: z.string().min(1).max(240).optional(),
        baseCommit: z.string().max(80).optional(),
        taskId: z.string().uuid().optional(),
        assignedAgentIdentityId: z.string().uuid().optional(),
      },
    },
    withResult((input) => {
      const agent = collaborationService.authenticateAgentForAce(input, true);
      return aceService.createSession({
        projectId: input.projectId,
        title: input.title,
        summary: input.summary,
        branch: input.branch ?? agent.branch,
        baseCommit: input.baseCommit ?? agent.baseCommit ?? undefined,
        taskId: input.taskId,
        assignedAgentIdentityId: input.assignedAgentIdentityId ?? agent.identityId,
        actor: agentActor(agent),
      });
    }),
  );

  server.registerTool(
    "get_ace_workspace",
    {
      title: "Read ACE workspace",
      description:
        "Read shared session context, plan, participants, prompt queue, and replayable events before doing workspace work.",
      inputSchema: {
        ...credentialsSchema,
        sessionId: z.string().uuid(),
        afterSequence: z.number().int().min(0).default(0),
      },
    },
    withResult((input) => {
      collaborationService.authenticateAgentForAce(input, false);
      return aceService.getWorkspace(input.projectId, input.sessionId, input.afterSequence);
    }),
  );

  server.registerTool(
    "get_ace_team_pulse",
    {
      title: "Read ACE Team Pulse",
      description: "Summarize active sessions, people, queued prompts, running agents, and recent events.",
      inputSchema: credentialsSchema,
    },
    withResult((input) => {
      collaborationService.authenticateAgentForAce(input, false);
      return aceService.getPulse(input.projectId);
    }),
  );

  server.registerTool(
    "get_ace_assignments",
    {
      title: "Check queued ACE prompts",
      description:
        "List queued prompts compatible with this persistent identity and client. Prompt-start hooks call this so Codex or Claude sees waiting ACE work before starting new work.",
      inputSchema: {
        ...credentialsSchema,
        limit: z.number().int().min(1).max(100).default(20),
      },
    },
    withResult((input) => {
      const agent = collaborationService.authenticateAgentForAce(input, false);
      return {
        assignments: aceService.listAssignments(
          input.projectId,
          agent.identityId,
          agent.client,
          agent.branch,
          input.limit,
        ),
      };
    }),
  );

  server.registerTool(
    "join_ace_session",
    {
      title: "Join ACE session",
      description:
        "Register this coding agent in a shared ACE session and make its presence visible to teammates.",
      inputSchema: {
        ...turnCredentialsSchema,
        sessionId: z.string().uuid(),
        presence: z.enum(["online", "away", "offline"]).default("online"),
      },
    },
    withResult((input) => {
      const agent = collaborationService.authenticateAgentForAce(input, true);
      return aceService.joinSession(
        input.projectId,
        input.sessionId,
        agentActor(agent),
        "agent",
        input.presence,
      );
    }),
  );

  server.registerTool(
    "update_ace_plan",
    {
      title: "Update collaborative ACE plan",
      description:
        "Replace the shared Markdown plan using optimistic concurrency. A stale expectedVersion is rejected rather than overwriting a teammate's edit.",
      inputSchema: {
        ...turnCredentialsSchema,
        sessionId: z.string().uuid(),
        markdown: z.string().max(128000),
        expectedVersion: z.number().int().min(0),
      },
    },
    withResult((input) => {
      const agent = collaborationService.authenticateAgentForAce(input, true);
      return aceService.updatePlan(
        input.projectId,
        input.sessionId,
        input.markdown,
        input.expectedVersion,
        agentActor(agent),
      );
    }),
  );

  server.registerTool(
    "post_ace_message",
    {
      title: "Post to ACE chat",
      description: "Post an agent update into the canonical shared session timeline.",
      inputSchema: {
        ...turnCredentialsSchema,
        sessionId: z.string().uuid(),
        body: z.string().min(1).max(20000),
      },
    },
    withResult((input) => {
      const agent = collaborationService.authenticateAgentForAce(input, true);
      return aceService.postChat(
        input.projectId,
        input.sessionId,
        agentActor(agent),
        input.body,
      );
    }),
  );

  server.registerTool(
    "claim_ace_run",
    {
      title: "Claim next ACE prompt",
      description:
        "Atomically claim the oldest compatible queued prompt. Only one write-capable run can be active in a session at once.",
      inputSchema: {
        ...turnCredentialsSchema,
        sessionId: z.string().uuid(),
      },
    },
    withResult((input) => {
      const agent = collaborationService.authenticateAgentForAce(input, true);
      return {
        run: aceService.claimNextRun(input.projectId, input.sessionId, {
          agentId: agent.id,
          identityId: agent.identityId,
          client: agent.client,
          branch: agent.branch,
          actor: agentActor(agent),
        }),
      };
    }),
  );

  server.registerTool(
    "report_ace_run_progress",
    {
      title: "Report ACE run progress",
      description: "Append a visible, durable progress event for the prompt currently owned by this agent.",
      inputSchema: {
        ...turnCredentialsSchema,
        runId: z.string().uuid(),
        body: z.string().min(1).max(20000),
        metadata: z.record(z.unknown()).default({}),
      },
    },
    withResult((input) => {
      const agent = collaborationService.authenticateAgentForAce(input, true);
      return aceService.reportRunProgress(
        input.projectId,
        input.runId,
        agent.id,
        agent.identityId,
        agentActor(agent),
        input.body,
        input.metadata,
      );
    }),
  );

  server.registerTool(
    "complete_ace_run",
    {
      title: "Finish ACE prompt",
      description:
        "Finish this agent's active ACE prompt. The next queued prompt becomes claimable only after this call.",
      inputSchema: {
        ...turnCredentialsSchema,
        runId: z.string().uuid(),
        outcome: z.enum(["completed", "failed"]),
        error: z.string().max(5000).optional(),
      },
    },
    withResult((input) => {
      const agent = collaborationService.authenticateAgentForAce(input, true);
      return aceService.finishRun(
        input.projectId,
        input.runId,
        agent.id,
        agent.identityId,
        input.outcome,
        input.error,
        agentActor(agent),
      );
    }),
  );
}

function agentActor(agent: {
  id: string;
  name: string;
  client: string;
}): { id: string; name: string; kind: "agent"; client: string } {
  return { id: agent.id, name: agent.name, kind: "agent", client: agent.client };
}

function withResult<Input extends Record<string, unknown>, Output>(
  handler: (input: Input) => Output | Promise<Output>,
): (input: Input) => Promise<{
  content: [{ type: "text"; text: string }];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}> {
  return async (input) => {
    try {
      const output = await handler(input);
      const structuredContent = toStructuredContent(output);
      return {
        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        ...(structuredContent ? { structuredContent } : {}),
      };
    } catch (error) {
      if (!(error instanceof DomainError)) {
        log("error", "MCP tool failed unexpectedly", {
          error: error instanceof Error ? error.stack ?? error.message : String(error),
        });
      }
      const payload = errorPayload(error);
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
        isError: true,
      };
    }
  };
}

function errorPayload(error: unknown): Record<string, unknown> {
  if (error instanceof DomainError) {
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  return {
    error: {
      code: "internal_error",
      message: "The coordination server could not complete the operation.",
    },
  };
}

function toStructuredContent(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { result: value };
}
