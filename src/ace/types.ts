export type AceSessionStatus = "planning" | "active" | "paused" | "review" | "completed";

export type AceSandboxStatus =
  | "unconfigured"
  | "provisioning"
  | "running"
  | "stopped"
  | "error";

export type AceActorKind = "human" | "agent" | "system";

export type AceParticipantRole = "owner" | "editor" | "viewer" | "agent";

export type AcePresenceStatus = "online" | "away" | "offline";

export type AcePlanStatus = "draft" | "approved";

export type AceRunIntent = "plan" | "implement" | "review";

export type AceRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export type AceEventType =
  | "session.created"
  | "session.status"
  | "participant.joined"
  | "participant.presence"
  | "chat.message"
  | "plan.updated"
  | "plan.approved"
  | "run.queued"
  | "run.started"
  | "run.progress"
  | "run.completed"
  | "run.failed"
  | "run.cancellation_requested"
  | "run.cancelled"
  | "sandbox.provisioning"
  | "sandbox.ready"
  | "sandbox.stopped"
  | "sandbox.error"
  | "terminal.command"
  | "terminal.output"
  | "system.note";

export interface AceActor {
  id: string;
  name: string;
  kind: AceActorKind;
  client?: string | null;
}

export interface AceSession {
  id: string;
  projectId: string;
  title: string;
  summary: string;
  branch: string;
  baseCommit: string | null;
  taskId: string | null;
  assignedAgentIdentityId: string | null;
  status: AceSessionStatus;
  sandboxProvider: string | null;
  sandboxId: string | null;
  sandboxStatus: AceSandboxStatus;
  previewUrl: string | null;
  terminalAvailable: boolean;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AceParticipant {
  id: string;
  sessionId: string;
  actorId: string;
  displayName: string;
  kind: AceActorKind;
  role: AceParticipantRole;
  client: string | null;
  presence: AcePresenceStatus;
  lastSeenAt: string;
  joinedAt: string;
}

export interface AcePlan {
  sessionId: string;
  markdown: string;
  version: number;
  status: AcePlanStatus;
  approvedVersion: number | null;
  updatedBy: string;
  updatedAt: string;
}

export interface AcePlanApproval {
  sessionId: string;
  actorId: string;
  displayName: string;
  planVersion: number;
  approvedAt: string;
}

export interface AceEvent {
  sequence: number;
  id: string;
  projectId: string;
  sessionId: string;
  type: AceEventType;
  actorId: string;
  actorName: string;
  actorKind: AceActorKind;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface AceRun {
  id: string;
  projectId: string;
  sessionId: string;
  prompt: string;
  intent: AceRunIntent;
  requestedBy: string;
  requestedByName: string;
  requestedAgentIdentityId: string | null;
  requestedClient: string | null;
  planVersion: number | null;
  status: AceRunStatus;
  runnerAgentId: string | null;
  runnerIdentityId: string | null;
  leaseExpiresAt: string | null;
  cancellationRequestedAt: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AceWorkspace {
  session: AceSession;
  participants: AceParticipant[];
  plan: AcePlan;
  approvals: AcePlanApproval[];
  runs: AceRun[];
  events: AceEvent[];
}

export interface AceAssignment {
  session: AceSession;
  run: AceRun;
}

export interface AcePulse {
  sessions: AceSession[];
  activeSessionCount: number;
  onlineParticipantCount: number;
  queuedRunCount: number;
  runningRunCount: number;
  blockedSessionCount: number;
  recentEvents: AceEvent[];
}

export interface SandboxCapabilities {
  provider: string;
  configured: boolean;
  isolation: "microvm" | "container" | "unknown";
  terminal: boolean;
  preview: boolean;
  lifecycle: Array<"provision" | "stop" | "execute">;
}

export interface SandboxInstance {
  id: string;
  status: "running" | "stopped";
  previewUrl: string | null;
  terminalAvailable: boolean;
  metadata: Record<string, unknown>;
}

export interface SandboxCommandResult {
  commandId: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  completed: boolean;
}
