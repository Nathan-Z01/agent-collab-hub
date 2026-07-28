export type AgentStatus = "active" | "blocked" | "idle" | "offline";

export type TaskStatus =
  | "queued"
  | "claimed"
  | "planning"
  | "active"
  | "blocked"
  | "review"
  | "completed"
  | "cancelled";

export type ProgressStatus = "active" | "blocked" | "review";

export type MessageKind =
  | "plan"
  | "progress"
  | "contract"
  | "blocker"
  | "conflict"
  | "review_request"
  | "decision"
  | "handoff"
  | "note";

export interface Project {
  id: string;
  name: string;
  repositoryUrl: string | null;
  createdAt: string;
}

export interface AgentIdentity {
  id: string;
  projectId: string;
  name: string;
  owner: string;
  capabilities: string[];
  createdAt: string;
  updatedAt: string;
}

export interface Agent {
  id: string;
  identityId: string;
  projectId: string;
  name: string;
  owner: string;
  client: string;
  model: string | null;
  branch: string;
  baseCommit: string | null;
  capabilities: string[];
  status: AgentStatus;
  lastSeenAt: string;
  createdAt: string;
}

export interface RegisteredAgent extends Agent {
  agentKey: string;
  identityKey: string;
}

export interface CoordinationTurn {
  id: string;
  projectId: string;
  agentId: string;
  status: "active" | "finished" | "superseded";
  lastMessageRowId: number;
  startedAt: string;
  lastInboxCheckAt: string;
  finishedAt: string | null;
}

export interface BeginTurnResult {
  turn: CoordinationTurn;
  inbox: Message[];
  state: ProjectState;
}

export interface FinishTurnResult {
  turn: CoordinationTurn;
  readyToRespond: boolean;
  pendingMessages: Message[];
  reason: string | null;
}

export interface Task {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  claimedBy: string | null;
  baseCommit: string | null;
  requiredCapabilities: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentRecommendation {
  agent: Agent;
  matchedCapabilities: string[];
  missingCapabilities: string[];
  activeTaskCount: number;
  score: number;
  reason: string;
}

export interface Plan {
  taskId: string;
  agentId: string;
  summary: string;
  resources: string[];
  contracts: string[];
  createdAt: string;
  updatedAt: string;
}

export interface Reservation {
  id: string;
  projectId: string;
  agentId: string;
  taskId: string | null;
  resource: string;
  exclusive: boolean;
  expiresAt: string;
  createdAt: string;
}

export interface ReservationConflict {
  reservationId: string;
  agentId: string;
  taskId: string | null;
  requestedResource: string;
  heldResource: string;
  exclusive: boolean;
  expiresAt: string;
}

export interface ConflictRecord {
  id: string;
  projectId: string;
  detectedBy: string;
  agentA: string;
  agentB: string;
  taskA: string | null;
  taskB: string | null;
  resources: string[];
  reason: string;
  status: "open" | "resolved";
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface Message {
  id: string;
  projectId: string;
  threadId: string;
  fromAgent: string;
  recipients: string[];
  kind: MessageKind;
  body: string;
  metadata: Record<string, unknown>;
  acknowledgementRequired: boolean;
  createdAt: string;
  readAt: string | null;
  acknowledgedAt: string | null;
}

export interface ProgressUpdate {
  id: string;
  projectId: string;
  taskId: string;
  agentId: string;
  status: ProgressStatus;
  summary: string;
  commitSha: string | null;
  changedResources: string[];
  tests: string[];
  blocker: string | null;
  createdAt: string;
}

export interface ProjectState {
  project: Project;
  identities: AgentIdentity[];
  agents: Agent[];
  tasks: Task[];
  plans: Plan[];
  reservations: Reservation[];
  openConflicts: ConflictRecord[];
  recentProgress: ProgressUpdate[];
}
