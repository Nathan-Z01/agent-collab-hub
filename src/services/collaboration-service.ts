import { DomainError } from "../domain/errors.js";
import { normalizeResource } from "../domain/resources.js";
import type {
  Agent,
  AgentRecommendation,
  BeginTurnResult,
  ConflictRecord,
  FinishTurnResult,
  Message,
  MessageKind,
  Plan,
  ProgressStatus,
  ProgressUpdate,
  Project,
  ProjectState,
  RegisteredAgent,
  Reservation,
  ReservationConflict,
  Task,
} from "../domain/types.js";
import { agentKeysMatch, createAgentKey, hashAgentKey } from "../security.js";
import {
  CollaborationRepository,
  type CreateConflictInput,
} from "../storage/collaboration-repository.js";

export interface CollaborationServiceOptions {
  now?: () => number;
  agentStaleAfterMs?: number;
}

export interface RegisterAgentRequest {
  projectId: string;
  name: string;
  owner: string;
  client: string;
  model?: string | undefined;
  branch: string;
  baseCommit?: string | undefined;
  capabilities?: string[] | undefined;
}

export interface ResumeAgentRequest {
  projectId: string;
  identityId: string;
  identityKey: string;
  client: string;
  model?: string | undefined;
  branch: string;
  baseCommit?: string | undefined;
}

export interface AgentCredentials {
  projectId: string;
  agentId: string;
  agentKey: string;
  turnId?: string | undefined;
}

export interface ReserveResourcesRequest extends AgentCredentials {
  taskId?: string | undefined;
  resources: string[];
  exclusive?: boolean | undefined;
  ttlSeconds?: number | undefined;
}

export interface ReservationAttempt {
  granted: boolean;
  reservations: Reservation[];
  conflicts: ReservationConflict[];
  conflictRecords: ConflictRecord[];
}

export interface ReportProgressRequest extends AgentCredentials {
  taskId: string;
  status: ProgressStatus;
  summary: string;
  commitSha?: string | undefined;
  changedResources?: string[] | undefined;
  tests?: string[] | undefined;
  blocker?: string | undefined;
}

export interface ProgressReport {
  progress: ProgressUpdate;
  conflicts: ConflictRecord[];
}

export class CollaborationService {
  private readonly now: () => number;
  private readonly agentStaleAfterMs: number;

  constructor(
    private readonly repository: CollaborationRepository,
    options: CollaborationServiceOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.agentStaleAfterMs = options.agentStaleAfterMs ?? 10 * 60 * 1000;
  }

  createProject(name: string, repositoryUrl?: string): Project {
    return this.repository.createProject(name.trim(), repositoryUrl?.trim() || null, this.now());
  }

  registerAgent(request: RegisterAgentRequest): RegisteredAgent {
    this.repository.getProject(request.projectId);
    const agentKey = createAgentKey();
    const identityKey = createAgentKey();
    const now = this.now();
    const agent = this.repository.registerAgent({
      projectId: request.projectId,
      name: request.name.trim(),
      owner: request.owner.trim(),
      client: request.client.trim(),
      model: request.model?.trim() || null,
      branch: normalizeBranch(request.branch),
      baseCommit: request.baseCommit?.trim() || null,
      capabilities: normalizedCapabilities(request.capabilities ?? []),
      agentKeyHash: hashAgentKey(agentKey),
      identityKeyHash: hashAgentKey(identityKey),
      now,
      staleBefore: now - this.agentStaleAfterMs,
    });
    return { ...agent, agentKey, identityKey };
  }

  resumeAgent(request: ResumeAgentRequest): RegisteredAgent {
    const expectedIdentityKeyHash = this.repository.getIdentityKeyHash(
      request.projectId,
      request.identityId,
    );
    if (!agentKeysMatch(request.identityKey, expectedIdentityKeyHash)) {
      throw new DomainError("authentication_failed", "The persistent identity key is invalid.");
    }

    const agentKey = createAgentKey();
    const now = this.now();
    const agent = this.repository.resumeAgent({
      projectId: request.projectId,
      identityId: request.identityId,
      client: request.client.trim(),
      model: request.model?.trim() || null,
      branch: normalizeBranch(request.branch),
      baseCommit: request.baseCommit?.trim() || null,
      agentKeyHash: hashAgentKey(agentKey),
      now,
      staleBefore: now - this.agentStaleAfterMs,
    });
    return { ...agent, agentKey, identityKey: request.identityKey };
  }

  beginTurn(credentials: AgentCredentials): BeginTurnResult {
    this.authenticate(credentials);
    const result = this.repository.beginTurn(
      credentials.projectId,
      credentials.agentId,
      this.now(),
    );
    return {
      ...result,
      state: this.repository.getProjectState(credentials.projectId, this.now()),
    };
  }

  finishTurn(credentials: AgentCredentials): FinishTurnResult {
    this.authenticate(credentials);
    const turnId = requireTurnId(credentials);
    return this.repository.finishTurn(
      credentials.projectId,
      credentials.agentId,
      turnId,
      this.now(),
    );
  }

  heartbeat(credentials: AgentCredentials): Agent {
    const agent = this.authenticate(credentials);
    return this.repository.touchAgent(
      credentials.projectId,
      credentials.agentId,
      agent.status,
      this.now(),
    );
  }

  disconnectAgent(credentials: AgentCredentials): Agent {
    this.authenticate(credentials);
    return this.repository.disconnectAgent(
      credentials.projectId,
      credentials.agentId,
      this.now(),
    );
  }

  createTask(
    credentials: AgentCredentials,
    title: string,
    description: string,
    baseCommit?: string,
    requiredCapabilities: string[] = [],
  ): Task {
    this.authenticateForWork(credentials);
    return this.repository.createTask(
      {
        projectId: credentials.projectId,
        title: title.trim(),
        description: description.trim(),
        baseCommit: baseCommit?.trim() || null,
        requiredCapabilities: normalizedCapabilities(requiredCapabilities),
        now: this.now(),
      },
      credentials.agentId,
    );
  }

  claimTask(credentials: AgentCredentials, taskId: string): Task {
    this.authenticateForWork(credentials);
    return this.repository.claimTask(
      credentials.projectId,
      taskId,
      credentials.agentId,
      this.now(),
    );
  }

  publishPlan(
    credentials: AgentCredentials,
    taskId: string,
    summary: string,
    resources: string[],
    contracts: string[],
  ): Plan {
    this.authenticateForWork(credentials);
    return this.repository.savePlan({
      projectId: credentials.projectId,
      taskId,
      agentId: credentials.agentId,
      summary: summary.trim(),
      resources: normalizeResources(resources),
      contracts: uniqueStrings(contracts),
      now: this.now(),
    });
  }

  reserveResources(request: ReserveResourcesRequest): ReservationAttempt {
    this.authenticateForWork(request);
    const now = this.now();
    const resources = normalizeResources(request.resources);
    const result = this.repository.reserveResources({
      projectId: request.projectId,
      agentId: request.agentId,
      taskId: request.taskId ?? null,
      resources,
      exclusive: request.exclusive ?? true,
      expiresAt: now + (request.ttlSeconds ?? 1800) * 1000,
      now,
    });

    if (result.conflicts.length === 0) {
      return { granted: true, reservations: result.reservations, conflicts: [], conflictRecords: [] };
    }

    const conflictRecords = this.recordReservationConflicts(
      request,
      result.conflicts,
      "A requested edit surface overlaps an active reservation.",
      now,
    );
    return {
      granted: false,
      reservations: [],
      conflicts: result.conflicts,
      conflictRecords,
    };
  }

  releaseResources(
    credentials: AgentCredentials,
    taskId?: string,
    resources: string[] = [],
  ): number {
    this.authenticateForWork(credentials);
    return this.repository.releaseReservations(
      credentials.projectId,
      credentials.agentId,
      taskId ?? null,
      normalizeResources(resources),
      this.now(),
    );
  }

  sendMessage(
    credentials: AgentCredentials,
    recipients: string[],
    threadId: string,
    kind: MessageKind,
    body: string,
    metadata: Record<string, unknown> = {},
    acknowledgementRequired = false,
  ): Message {
    this.authenticateForWork(credentials);
    return this.repository.sendMessage({
      projectId: credentials.projectId,
      fromAgent: credentials.agentId,
      recipients: uniqueStrings(recipients),
      threadId: threadId.trim(),
      kind,
      body: body.trim(),
      metadata,
      acknowledgementRequired,
      now: this.now(),
    });
  }

  fetchInbox(
    credentials: AgentCredentials,
    unreadOnly = false,
    markRead = false,
    limit = 50,
  ): Message[] {
    this.authenticate(credentials);
    if (credentials.turnId) {
      this.repository.assertActiveTurn(
        credentials.projectId,
        credentials.agentId,
        credentials.turnId,
      );
    }
    const messages = this.repository.fetchInbox(
      credentials.projectId,
      credentials.agentId,
      unreadOnly,
      limit,
    );
    if (markRead) {
      const markedAt = this.now();
      if (messages.length > 0) {
        this.repository.markMessagesRead(
          credentials.projectId,
          credentials.agentId,
          messages.map((message) => message.id),
          markedAt,
        );
      }
      if (credentials.turnId) {
        this.repository.recordTurnInboxCheck(
          credentials.projectId,
          credentials.agentId,
          credentials.turnId,
          markedAt,
        );
      }
      return messages.map((message) => ({
        ...message,
        readAt: message.readAt ?? new Date(markedAt).toISOString(),
      }));
    }
    return messages;
  }

  acknowledgeMessage(credentials: AgentCredentials, messageId: string): Message {
    this.authenticateForWork(credentials);
    return this.repository.acknowledgeMessage(
      credentials.projectId,
      credentials.agentId,
      messageId,
      this.now(),
    );
  }

  reportProgress(request: ReportProgressRequest): ProgressReport {
    this.authenticateForWork(request);
    const now = this.now();
    const changedResources = normalizeResources(request.changedResources ?? []);
    const reservationConflicts = this.repository.findResourceConflicts(
      request.projectId,
      request.agentId,
      changedResources,
      false,
      now,
    );
    const conflicts = this.recordReservationConflicts(
      { ...request, resources: changedResources },
      reservationConflicts,
      "Reported changes overlap another agent's exclusive reservation.",
      now,
    );

    const status = conflicts.length > 0 ? "blocked" : request.status;
    const blocker = conflicts.length > 0
      ? `Coordination conflict detected: ${conflicts.map((conflict) => conflict.id).join(", ")}`
      : request.blocker?.trim() || null;

    const progress = this.repository.saveProgress({
      projectId: request.projectId,
      taskId: request.taskId,
      agentId: request.agentId,
      status,
      summary: request.summary.trim(),
      commitSha: request.commitSha?.trim() || null,
      changedResources,
      tests: uniqueStrings(request.tests ?? []),
      blocker,
      now,
    });
    return { progress, conflicts };
  }

  resolveConflict(
    credentials: AgentCredentials,
    conflictId: string,
    resolution: string,
  ): ConflictRecord {
    this.authenticateForWork(credentials);
    return this.repository.resolveConflict(
      credentials.projectId,
      conflictId,
      credentials.agentId,
      resolution.trim(),
      this.now(),
    );
  }

  completeTask(credentials: AgentCredentials, taskId: string, summary: string): Task {
    this.authenticateForWork(credentials);
    return this.repository.completeTask(
      credentials.projectId,
      taskId,
      credentials.agentId,
      summary.trim(),
      this.now(),
    );
  }

  getProjectState(credentials: AgentCredentials): ProjectState {
    this.authenticate(credentials);
    return this.repository.getProjectState(credentials.projectId, this.now());
  }

  recommendAgents(credentials: AgentCredentials, taskId: string): AgentRecommendation[] {
    this.authenticateForWork(credentials);
    const state = this.repository.getProjectState(credentials.projectId, this.now());
    const task = state.tasks.find((candidate) => candidate.id === taskId);
    if (!task) {
      throw new DomainError("not_found", `Task '${taskId}' was not found in this project.`);
    }

    const activeTaskCounts = new Map<string, number>();
    for (const candidate of state.tasks) {
      if (
        candidate.claimedBy &&
        candidate.status !== "completed" &&
        candidate.status !== "cancelled"
      ) {
        activeTaskCounts.set(
          candidate.claimedBy,
          (activeTaskCounts.get(candidate.claimedBy) ?? 0) + 1,
        );
      }
    }

    return state.agents
      .filter((agent) => agent.status !== "offline")
      .map((agent) => {
        const capabilities = new Set(normalizedCapabilities(agent.capabilities));
        const matchedCapabilities = task.requiredCapabilities.filter((capability) =>
          capabilities.has(capability),
        );
        const missingCapabilities = task.requiredCapabilities.filter(
          (capability) => !capabilities.has(capability),
        );
        const activeTaskCount = activeTaskCounts.get(agent.id) ?? 0;
        const matchRatio = task.requiredCapabilities.length === 0
          ? 1
          : matchedCapabilities.length / task.requiredCapabilities.length;
        const availabilityBonus = agent.status === "idle" ? 10 : agent.status === "active" ? 5 : 0;
        const score = Math.round(matchRatio * 100 + availabilityBonus - activeTaskCount * 8);
        const skillSummary = task.requiredCapabilities.length === 0
          ? "No special capability was required."
          : `${matchedCapabilities.length}/${task.requiredCapabilities.length} required capabilities matched.`;

        return {
          agent,
          matchedCapabilities,
          missingCapabilities,
          activeTaskCount,
          score,
          reason: `${skillSummary} Current workload: ${activeTaskCount} active task(s).`,
        };
      })
      .sort((left, right) => right.score - left.score || left.agent.name.localeCompare(right.agent.name));
  }

  getProjectStateForOperator(projectId: string): ProjectState {
    return this.repository.getProjectState(projectId, this.now());
  }

  authenticateAgentForAce(credentials: AgentCredentials, requireActiveTurn: boolean): Agent {
    return requireActiveTurn
      ? this.authenticateForWork(credentials)
      : this.authenticate(credentials);
  }

  private authenticate(credentials: AgentCredentials): Agent {
    const agent = this.repository.getAgent(credentials.projectId, credentials.agentId);
    const expectedHash = this.repository.getAgentKeyHash(
      credentials.projectId,
      credentials.agentId,
    );
    if (!agentKeysMatch(credentials.agentKey, expectedHash)) {
      throw new DomainError("authentication_failed", "The agent key is invalid.");
    }
    if (agent.status === "offline") {
      throw new DomainError(
        "authentication_failed",
        "This agent session is offline. Register a new session before continuing.",
      );
    }
    this.repository.touchAgent(credentials.projectId, credentials.agentId, agent.status, this.now());
    return agent;
  }

  private authenticateForWork(credentials: AgentCredentials): Agent {
    const agent = this.authenticate(credentials);
    this.repository.assertActiveTurn(
      credentials.projectId,
      credentials.agentId,
      requireTurnId(credentials),
    );
    return agent;
  }

  private recordReservationConflicts(
    request: AgentCredentials & { taskId?: string | undefined; resources: string[] },
    reservationConflicts: ReservationConflict[],
    reason: string,
    now: number,
  ): ConflictRecord[] {
    const byAgent = new Map<string, ReservationConflict[]>();
    for (const conflict of reservationConflicts) {
      byAgent.set(conflict.agentId, [...(byAgent.get(conflict.agentId) ?? []), conflict]);
    }

    const records: ConflictRecord[] = [];
    for (const [otherAgentId, conflicts] of byAgent) {
      const resources = uniqueStrings(
        conflicts.flatMap((conflict) => [conflict.requestedResource, conflict.heldResource]),
      ).sort();
      const taskB = conflicts.find((conflict) => conflict.taskId)?.taskId ?? null;
      const input: CreateConflictInput = {
        projectId: request.projectId,
        detectedBy: request.agentId,
        agentA: request.agentId,
        agentB: otherAgentId,
        taskA: request.taskId ?? null,
        taskB,
        resources,
        reason,
        now,
      };
      const record = this.repository.createConflict(input);
      records.push(record);

      if (request.taskId) {
        this.repository.markTaskBlocked(request.projectId, request.taskId, now);
      }

      this.repository.sendMessage({
        projectId: request.projectId,
        fromAgent: request.agentId,
        recipients: [otherAgentId],
        threadId: `conflict:${record.id}`,
        kind: "conflict",
        body: `${reason} Conflicting resources: ${resources.join(", ")}. Coordinate before editing or merging.`,
        metadata: { conflictId: record.id, taskA: record.taskA, taskB: record.taskB },
        acknowledgementRequired: true,
        now,
      });
    }
    return records;
  }
}

function normalizeResources(resources: string[]): string[] {
  return uniqueStrings(resources.map(normalizeResource));
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function normalizedCapabilities(values: string[]): string[] {
  return uniqueStrings(values.map((value) => value.toLowerCase()));
}

function requireTurnId(credentials: AgentCredentials): string {
  if (!credentials.turnId) {
    throw new DomainError(
      "turn_required",
      "Call begin_turn at the start of this prompt and include its turnId in project work.",
    );
  }
  return credentials.turnId;
}

function normalizeBranch(branch: string): string {
  const normalized = branch.trim();
  const lowercase = normalized.toLowerCase();
  if (!normalized || lowercase === "main" || lowercase === "master") {
    throw new DomainError(
      "validation_error",
      "Agents must use a non-default, task-specific branch rather than main or master.",
    );
  }
  const segments = normalized.split("/");
  const hasInvalidSegment = segments.some(
    (segment) => !segment || segment.startsWith(".") || segment.endsWith(".lock"),
  );
  if (
    normalized === "@" ||
    normalized.startsWith("-") ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    normalized.endsWith(".") ||
    normalized.includes("..") ||
    normalized.includes("//") ||
    hasInvalidSegment ||
    /[\u0000-\u001f\u007f~^:?*[\]\\\s]/.test(normalized)
  ) {
    throw new DomainError("validation_error", `Branch '${branch}' is not safe for agent work.`);
  }
  return normalized;
}
