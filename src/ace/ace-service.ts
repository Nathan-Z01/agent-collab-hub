import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";

import { DomainError } from "../domain/errors.js";
import { AceRepository } from "./ace-repository.js";
import type { SandboxProvider } from "./sandbox-provider.js";
import type {
  AceActor,
  AceAssignment,
  AceEvent,
  AceEventType,
  AceParticipant,
  AceParticipantRole,
  AcePlan,
  AcePresenceStatus,
  AcePulse,
  AceRun,
  AceRunIntent,
  AceSession,
  AceSessionStatus,
  AceWorkspace,
  SandboxCapabilities,
  SandboxCommandResult,
} from "./types.js";

export interface AceServiceOptions {
  now?: () => number;
  presenceWindowMs?: number;
  runLeaseMs?: number;
  sandboxOperationLeaseMs?: number;
  maxEventPayloadBytes?: number;
  maxEventBatchBytes?: number;
  maxCommandOutputBytes?: number;
}

export interface CreateAceSessionRequest {
  projectId: string;
  title: string;
  summary?: string;
  branch?: string;
  baseCommit?: string;
  taskId?: string;
  assignedAgentIdentityId?: string;
  actor: AceActor;
}

export interface QueueAceRunRequest {
  projectId: string;
  sessionId: string;
  prompt: string;
  intent: AceRunIntent;
  requestedAgentIdentityId?: string;
  requestedClient?: string;
  actor: AceActor;
}

export interface AceRunnerIdentity {
  agentId: string;
  identityId: string;
  client: string;
  branch: string;
  actor: AceActor;
}

export class AceService {
  private readonly now: () => number;
  private readonly presenceWindowMs: number;
  private readonly runLeaseMs: number;
  private readonly sandboxOperationLeaseMs: number;
  private readonly maxEventPayloadBytes: number;
  private readonly maxEventBatchBytes: number;
  private readonly maxCommandOutputBytes: number;

  constructor(
    private readonly repository: AceRepository,
    private readonly sandboxProvider: SandboxProvider,
    options: AceServiceOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.presenceWindowMs = options.presenceWindowMs ?? 60_000;
    this.runLeaseMs = options.runLeaseMs ?? 30 * 60_000;
    this.sandboxOperationLeaseMs = options.sandboxOperationLeaseMs ?? 5 * 60_000;
    this.maxEventPayloadBytes = options.maxEventPayloadBytes ?? 128_000;
    this.maxEventBatchBytes = options.maxEventBatchBytes ?? 1_000_000;
    this.maxCommandOutputBytes = Math.min(
      options.maxCommandOutputBytes ?? 96_000,
      Math.max(1_000, this.maxEventPayloadBytes - 8_000),
    );
  }

  createSession(request: CreateAceSessionRequest): AceSession {
    const title = request.title.trim();
    if (!title) {
      throw new DomainError("validation_error", "ACE session title is required.");
    }
    const branch = normalizeBranch(request.branch, title);
    return this.repository.createSession({
      projectId: request.projectId,
      title,
      summary: request.summary?.trim() ?? "",
      branch,
      baseCommit: request.baseCommit?.trim() || null,
      taskId: request.taskId?.trim() || null,
      assignedAgentIdentityId: request.assignedAgentIdentityId?.trim() || null,
      actor: normalizeActor(request.actor),
      now: this.now(),
    });
  }

  listSessions(projectId: string): AceSession[] {
    this.recoverExpiredSandboxProvisions(projectId);
    return this.repository.listSessions(projectId);
  }

  getWorkspace(projectId: string, sessionId: string, afterSequence = 0): AceWorkspace {
    this.recoverExpiredSandboxProvisions(projectId, sessionId);
    const session = this.repository.getSession(projectId, sessionId);
    const plan = this.repository.getPlan(sessionId);
    return {
      session,
      participants: this.repository.listParticipants(
        sessionId,
        this.now(),
        this.presenceWindowMs,
      ),
      plan,
      approvals: this.repository.listApprovals(sessionId, plan.version),
      runs: this.repository.listRuns(projectId, sessionId, 50),
      events: afterSequence > 0
        ? boundEventBatch(
            this.repository.listEvents(projectId, sessionId, afterSequence, 250),
            this.maxEventBatchBytes,
            "oldest",
          )
        : boundEventBatch(
            this.repository.listRecentEvents(projectId, sessionId, 250),
            this.maxEventBatchBytes,
            "newest",
          ),
    };
  }

  updateSessionStatus(
    projectId: string,
    sessionId: string,
    status: AceSessionStatus,
    actor: AceActor,
  ): AceSession {
    return this.repository.updateSessionStatus(
      projectId,
      sessionId,
      status,
      normalizeActor(actor),
      this.now(),
    );
  }

  joinSession(
    projectId: string,
    sessionId: string,
    actor: AceActor,
    role: AceParticipantRole,
    presence: AcePresenceStatus = "online",
  ): AceParticipant {
    return this.repository.upsertParticipant(
      projectId,
      sessionId,
      normalizeActor(actor),
      role,
      presence,
      this.now(),
    );
  }

  postChat(projectId: string, sessionId: string, actor: AceActor, body: string): AceEvent {
    const message = body.trim();
    if (!message) {
      throw new DomainError("validation_error", "Chat message cannot be empty.");
    }
    return this.repository.appendEvent(
      projectId,
      sessionId,
      "chat.message",
      normalizeActor(actor),
      { body: message },
      this.now(),
    );
  }

  updatePlan(
    projectId: string,
    sessionId: string,
    markdown: string,
    expectedVersion: number,
    actor: AceActor,
  ): AcePlan {
    if (Buffer.byteLength(markdown, "utf8") > this.maxEventPayloadBytes) {
      throw new DomainError("validation_error", "ACE plan is too large.");
    }
    return this.repository.updatePlan(
      projectId,
      sessionId,
      markdown,
      expectedVersion,
      normalizeActor(actor),
      this.now(),
    );
  }

  approvePlan(
    projectId: string,
    sessionId: string,
    expectedVersion: number,
    actor: AceActor,
  ): ReturnType<AceRepository["approvePlan"]> {
    return this.repository.approvePlan(
      projectId,
      sessionId,
      expectedVersion,
      normalizeActor(actor),
      this.now(),
    );
  }

  queueRun(request: QueueAceRunRequest): AceRun {
    const prompt = request.prompt.trim();
    if (!prompt) {
      throw new DomainError("validation_error", "Agent prompt cannot be empty.");
    }
    this.repository.getSession(request.projectId, request.sessionId);
    if (request.intent === "implement") {
      const plan = this.repository.getPlan(request.sessionId);
      if (plan.status !== "approved" || plan.approvedVersion !== plan.version) {
        throw new DomainError(
          "invalid_state",
          "Approve the current ACE plan before queueing implementation.",
          { plan },
        );
      }
    }
    const actor = normalizeActor(request.actor);
    return this.repository.queueRun({
      projectId: request.projectId,
      sessionId: request.sessionId,
      prompt,
      intent: request.intent,
      requestedBy: actor.id,
      requestedByName: actor.name,
      requestedAgentIdentityId: request.requestedAgentIdentityId?.trim() || null,
      requestedClient: request.requestedClient?.trim() || null,
      now: this.now(),
    });
  }

  claimNextRun(projectId: string, sessionId: string, runner: AceRunnerIdentity): AceRun | null {
    const now = this.now();
    return this.repository.claimNextRun(
      projectId,
      sessionId,
      runner.agentId,
      runner.identityId,
      runner.client,
      runner.branch,
      normalizeActor(runner.actor),
      now,
      now + this.runLeaseMs,
    );
  }

  listAssignments(
    projectId: string,
    identityId: string,
    client: string,
    branch: string,
    limit = 20,
  ): AceAssignment[] {
    return this.repository.listClaimableRuns(
      projectId,
      identityId,
      client,
      branch,
      Math.min(limit, 100),
    );
  }

  listRunningRunsForAgent(projectId: string, agentId: string, identityId: string): AceRun[] {
    return this.repository.listRunningRunsForAgent(projectId, agentId, identityId);
  }

  reportRunProgress(
    projectId: string,
    runId: string,
    runnerAgentId: string,
    runnerIdentityId: string,
    actor: AceActor,
    body: string,
    metadata: Record<string, unknown> = {},
  ): AceEvent {
    const message = body.trim();
    if (!message) {
      throw new DomainError("validation_error", "ACE progress cannot be empty.");
    }
    const payload = { runId, body: message, metadata };
    this.assertPayloadSize(payload);
    const now = this.now();
    return this.repository.reportRunProgress(
      projectId,
      runId,
      runnerAgentId,
      runnerIdentityId,
      normalizeActor(actor),
      payload,
      now,
      now + this.runLeaseMs,
    );
  }

  finishRun(
    projectId: string,
    runId: string,
    runnerAgentId: string,
    runnerIdentityId: string,
    outcome: "completed" | "failed",
    error: string | undefined,
    actor: AceActor,
  ): AceRun {
    return this.repository.finishRun(
      projectId,
      runId,
      runnerAgentId,
      runnerIdentityId,
      outcome,
      error?.trim() || null,
      normalizeActor(actor),
      this.now(),
    );
  }

  cancelRun(projectId: string, runId: string, actor: AceActor): AceRun {
    return this.repository.cancelRun(projectId, runId, normalizeActor(actor), this.now());
  }

  listEvents(projectId: string, sessionId: string, afterSequence: number, limit = 250): AceEvent[] {
    return boundEventBatch(
      this.repository.listEvents(projectId, sessionId, afterSequence, Math.min(limit, 500)),
      this.maxEventBatchBytes,
      "oldest",
    );
  }

  getPulse(projectId: string): AcePulse {
    this.recoverExpiredSandboxProvisions(projectId);
    return this.repository.getPulse(projectId, this.now(), this.presenceWindowMs);
  }

  sandboxCapabilities(): SandboxCapabilities {
    return this.sandboxProvider.capabilities();
  }

  async provisionSandbox(
    projectId: string,
    sessionId: string,
    actor: AceActor,
  ): Promise<AceSession> {
    const normalizedActor = normalizeActor(actor);
    this.repository.recoverExpiredSandboxProvision(
      projectId,
      sessionId,
      normalizedActor,
      this.now(),
    );
    const session = this.repository.getSession(projectId, sessionId);
    const capabilities = this.sandboxProvider.capabilities();
    if (!capabilities.configured) {
      throw new DomainError(
        "invalid_state",
        "No cloud sandbox provider is configured for this ACE server.",
        { capabilities },
      );
    }
    if (["provisioning", "running"].includes(session.sandboxStatus)) {
      throw new DomainError("invalid_state", "This ACE session already has an active sandbox.");
    }
    if (session.sandboxStatus === "error" && session.sandboxId) {
      throw new DomainError(
        "invalid_state",
        "Clean up the previous sandbox before provisioning a replacement.",
        { sandboxId: session.sandboxId },
      );
    }
    const operationId = randomUUID();
    const startedAt = this.now();
    this.repository.acquireSandboxOperation(
      projectId,
      sessionId,
      operationId,
      "provision",
      normalizedActor,
      startedAt,
      startedAt + this.sandboxOperationLeaseMs,
    );
    try {
      const provisioning = this.repository.beginSandboxProvision(
        projectId,
        sessionId,
        capabilities.provider,
        operationId,
        normalizedActor,
        this.now(),
      );
      const instance = await this.sandboxProvider.provision({
        projectId,
        sessionId,
        idempotencyKey: provisioning.idempotencyKey,
        repositoryUrl: this.repository.getProjectRepositoryUrl(projectId),
        branch: provisioning.session.branch,
        baseCommit: provisioning.session.baseCommit,
      });
      if (instance.status !== "running") {
        throw new DomainError(
          "invalid_state",
          "The sandbox provider did not confirm that the provisioned sandbox is running.",
          { sandboxId: instance.id, returnedStatus: instance.status },
        );
      }
      return this.repository.updateSandbox({
        projectId,
        sessionId,
        provider: capabilities.provider,
        sandboxId: instance.id,
        status: "running",
        previewUrl: instance.previewUrl,
        terminalAvailable: instance.terminalAvailable,
        eventType: "sandbox.ready",
        actor: normalizedActor,
        eventPayload: {
          sandboxId: instance.id,
          provider: capabilities.provider,
          isolation: capabilities.isolation,
          previewUrl: instance.previewUrl,
        },
        expectedStatuses: ["provisioning"],
        expectedOperationToken: operationId,
        now: this.now(),
      });
    } catch (error) {
      const current = this.repository.getSession(projectId, sessionId);
      if (current.sandboxStatus === "provisioning") {
        this.repository.updateSandbox({
          projectId,
          sessionId,
          provider: capabilities.provider,
          sandboxId: null,
          status: "error",
          previewUrl: null,
          terminalAvailable: false,
          eventType: "sandbox.error",
          actor: normalizedActor,
          eventPayload: { error: errorMessage(error) },
          expectedStatuses: ["provisioning"],
          expectedOperationToken: operationId,
          now: this.now(),
        });
      }
      throw error;
    } finally {
      this.repository.releaseSandboxOperation(sessionId, operationId);
    }
  }

  async executeCommand(
    projectId: string,
    sessionId: string,
    actor: AceActor,
    command: string,
    cwd = ".",
    timeoutMs = 120_000,
  ): Promise<SandboxCommandResult> {
    const initialSession = this.repository.getSession(projectId, sessionId);
    if (
      initialSession.sandboxStatus !== "running" ||
      !initialSession.sandboxId ||
      !initialSession.terminalAvailable
    ) {
      throw new DomainError("invalid_state", "Start the ACE sandbox before running commands.");
    }
    const normalizedCommand = command.trim();
    if (!normalizedCommand || normalizedCommand.length > 5_000) {
      throw new DomainError("validation_error", "Command must contain 1 to 5,000 characters.");
    }
    const normalizedCwd = normalizeWorkspacePath(cwd);
    const normalizedActor = normalizeActor(actor);
    const boundedTimeout = Math.min(Math.max(timeoutMs, 1_000), 600_000);
    const operationId = randomUUID();
    const startedAt = this.now();
    this.repository.acquireSandboxOperation(
      projectId,
      sessionId,
      operationId,
      "command",
      normalizedActor,
      startedAt,
      startedAt + boundedTimeout + 30_000,
    );
    let commandJournaled = false;
    try {
      const session = this.repository.getSession(projectId, sessionId);
      if (
        session.sandboxStatus !== "running" ||
        !session.sandboxId ||
        !session.terminalAvailable
      ) {
        throw new DomainError("invalid_state", "The ACE sandbox stopped before the command began.");
      }
      this.repository.appendEvent(
        projectId,
        sessionId,
        "terminal.command",
        normalizedActor,
        { commandId: operationId, command: normalizedCommand, cwd: normalizedCwd },
        this.now(),
      );
      commandJournaled = true;
      const result = await this.sandboxProvider.execute({
        sandboxId: session.sandboxId,
        command: normalizedCommand,
        cwd: normalizedCwd,
        timeoutMs: boundedTimeout,
      });
      const streams = truncateCommandOutput(
        result.stdout,
        result.stderr,
        this.maxCommandOutputBytes,
      );
      const output = {
        commandId: result.commandId,
        stdout: streams.stdout,
        stderr: streams.stderr,
        exitCode: result.exitCode,
        completed: result.completed,
      };
      this.assertPayloadSize(output);
      this.repository.appendEvent(
        projectId,
        sessionId,
        "terminal.output",
        { id: "sandbox", name: this.sandboxProvider.capabilities().provider, kind: "system" },
        output,
        this.now(),
      );
      return output;
    } catch (error) {
      if (commandJournaled) {
        this.repository.appendEvent(
          projectId,
          sessionId,
          "terminal.output",
          { id: "sandbox", name: this.sandboxProvider.capabilities().provider, kind: "system" },
          {
            commandId: operationId,
            stdout: "",
            stderr: truncateUtf8(errorMessage(error), this.maxCommandOutputBytes),
            exitCode: null,
            completed: true,
          },
          this.now(),
        );
        const current = this.repository.getSession(projectId, sessionId);
        if (current.sandboxStatus === "running") {
          try {
            this.repository.updateSandbox({
              projectId,
              sessionId,
              provider: current.sandboxProvider,
              sandboxId: current.sandboxId,
              status: "error",
              previewUrl: null,
              terminalAvailable: false,
              eventType: "sandbox.error",
              actor: normalizedActor,
              eventPayload: { error: errorMessage(error), recoverable: true },
              expectedStatuses: ["running"],
              now: this.now(),
            });
          } catch {
            // A concurrent state change already made the stale sandbox unavailable.
          }
        }
      }
      throw error;
    } finally {
      this.repository.releaseSandboxOperation(sessionId, operationId);
    }
  }

  async stopSandbox(projectId: string, sessionId: string, actor: AceActor): Promise<AceSession> {
    const session = this.repository.getSession(projectId, sessionId);
    if (!session.sandboxId || !["running", "error"].includes(session.sandboxStatus)) {
      throw new DomainError("invalid_state", "This ACE session has no sandbox to stop.");
    }
    const normalizedActor = normalizeActor(actor);
    const operationId = randomUUID();
    const startedAt = this.now();
    this.repository.acquireSandboxOperation(
      projectId,
      sessionId,
      operationId,
      "stop",
      normalizedActor,
      startedAt,
      startedAt + this.sandboxOperationLeaseMs,
    );
    try {
      const stopped = await this.sandboxProvider.stop(session.sandboxId);
      if (stopped.id !== session.sandboxId || stopped.status !== "stopped") {
        throw new DomainError(
          "invalid_state",
          "The sandbox provider did not confirm that the requested sandbox stopped.",
          {
            requestedSandboxId: session.sandboxId,
            returnedSandboxId: stopped.id,
            returnedStatus: stopped.status,
          },
        );
      }
      return this.repository.updateSandbox({
        projectId,
        sessionId,
        provider: session.sandboxProvider,
        sandboxId: stopped.id,
        status: "stopped",
        previewUrl: null,
        terminalAvailable: false,
        eventType: "sandbox.stopped",
        actor: normalizedActor,
        eventPayload: { sandboxId: stopped.id },
        expectedStatuses: ["running", "error"],
        now: this.now(),
      });
    } catch (error) {
      const current = this.repository.getSession(projectId, sessionId);
      if (["running", "error"].includes(current.sandboxStatus)) {
        this.repository.updateSandbox({
          projectId,
          sessionId,
          provider: current.sandboxProvider,
          sandboxId: current.sandboxId,
          status: "error",
          previewUrl: null,
          terminalAvailable: false,
          eventType: "sandbox.error",
          actor: normalizedActor,
          eventPayload: { error: errorMessage(error), recoverable: true },
          expectedStatuses: ["running", "error"],
          now: this.now(),
        });
      }
      throw error;
    } finally {
      this.repository.releaseSandboxOperation(sessionId, operationId);
    }
  }

  postSystemEvent(
    projectId: string,
    sessionId: string,
    type: AceEventType,
    actor: AceActor,
    payload: Record<string, unknown>,
  ): AceEvent {
    this.assertPayloadSize(payload);
    return this.repository.appendEvent(
      projectId,
      sessionId,
      type,
      normalizeActor(actor),
      payload,
      this.now(),
    );
  }

  private recoverExpiredSandboxProvisions(projectId: string, sessionId?: string): void {
    const now = this.now();
    const sessions = sessionId
      ? [this.repository.getSession(projectId, sessionId)]
      : this.repository.listSessions(projectId);
    for (const session of sessions) {
      if (session.sandboxStatus !== "provisioning") {
        continue;
      }
      this.repository.recoverExpiredSandboxProvision(
        projectId,
        session.id,
        { id: "ace-sandbox-lease", name: "ACE sandbox monitor", kind: "system" },
        now,
      );
    }
  }

  private assertPayloadSize(payload: Record<string, unknown>): void {
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > this.maxEventPayloadBytes) {
      throw new DomainError("validation_error", "ACE event payload is too large.");
    }
  }
}

function boundEventBatch(
  events: AceEvent[],
  maximumBytes: number,
  keep: "oldest" | "newest",
): AceEvent[] {
  const ordered = keep === "newest" ? [...events].reverse() : events;
  const selected: AceEvent[] = [];
  let bytes = 0;
  for (const event of ordered) {
    const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8");
    if (selected.length > 0 && bytes + eventBytes > maximumBytes) break;
    selected.push(event);
    bytes += eventBytes;
  }
  return keep === "newest" ? selected.reverse() : selected;
}

function normalizeActor(actor: AceActor): AceActor {
  const id = actor.id.trim();
  const name = actor.name.trim();
  if (!id || !name) {
    throw new DomainError("validation_error", "ACE actor id and name are required.");
  }
  if (!(["human", "agent", "system"] as const).includes(actor.kind)) {
    throw new DomainError("validation_error", "ACE actor kind is invalid.");
  }
  return {
    id,
    name,
    kind: actor.kind,
    client: actor.client?.trim() || null,
  };
}

function normalizeBranch(branch: string | undefined, title: string): string {
  const candidate = branch?.trim() || `ace/${slug(title)}-${randomUUID().slice(0, 8)}`;
  const segments = candidate.split("/");
  const hasInvalidSegment = segments.some(
    (segment) => !segment || segment.startsWith(".") || segment.endsWith(".") || segment.endsWith(".lock"),
  );
  const lowerCandidate = candidate.toLowerCase();
  if (
    !candidate ||
    candidate.length > 240 ||
    lowerCandidate === "main" ||
    lowerCandidate === "master"
  ) {
    throw new DomainError("validation_error", "ACE sessions require a dedicated non-main branch.");
  }
  if (
    candidate === "@" ||
    candidate.startsWith("-") ||
    candidate.startsWith("/") ||
    candidate.endsWith("/") ||
    candidate.endsWith(".") ||
    candidate.includes("..") ||
    candidate.includes("//") ||
    candidate.includes("@{") ||
    candidate.includes("\\") ||
    hasInvalidSegment ||
    /[\u0000-\u001f\u007f\s~^:?*[\]]/.test(candidate)
  ) {
    throw new DomainError("validation_error", "ACE branch name is not safe for Git.");
  }
  return candidate;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "session";
}

function normalizeWorkspacePath(value: string): string {
  const trimmed = value.trim() || ".";
  if (
    posix.isAbsolute(trimmed) ||
    win32.isAbsolute(trimmed) ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new DomainError("validation_error", "Command cwd must stay inside the sandbox workspace.");
  }
  const normalized = posix.normalize(trimmed);
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new DomainError("validation_error", "Command cwd must stay inside the sandbox workspace.");
  }
  return normalized;
}

function truncateUtf8(value: string, maximumBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maximumBytes) {
    return value;
  }
  if (maximumBytes <= 0) {
    return "";
  }
  const marker = Buffer.from("\n… output truncated …", "utf8");
  if (marker.byteLength >= maximumBytes) {
    return buffer.subarray(0, maximumBytes).toString("utf8");
  }
  return `${buffer.subarray(0, maximumBytes - marker.byteLength).toString("utf8")}${marker.toString("utf8")}`;
}

function truncateCommandOutput(
  stdout: string,
  stderr: string,
  maximumBytes: number,
): { stdout: string; stderr: string } {
  const stderrBudget = Math.min(
    Buffer.byteLength(stderr, "utf8"),
    Math.floor(maximumBytes / 2),
  );
  const stdoutBudget = Math.max(0, maximumBytes - stderrBudget);
  const truncatedStdout = truncateUtf8(stdout, stdoutBudget);
  const remaining = Math.max(
    0,
    maximumBytes - Buffer.byteLength(truncatedStdout, "utf8"),
  );
  return {
    stdout: truncatedStdout,
    stderr: truncateUtf8(stderr, remaining),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
