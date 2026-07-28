# ACE architecture

Agent Collab ACE is a multiplayer application plane on top of the existing agent coordination control plane. It lets people share context, approve a plan, queue work for Codex or Claude Code, observe execution, and use a branch-scoped cloud sandbox without allowing two autonomous writers to silently mutate the same workspace.

## Research basis

GitHub Next describes Ace as a research prototype that brings teammates and coding agents into a shared multiplayer workspace. Its public demonstration shows a Slack-like session backed by a cloud microVM and dedicated Git branch, shared prompt history and terminal output, live browser preview, collaborative plan editing, and a Team Pulse dashboard. See the [GitHub Next talk page](https://githubnext.com/talks/one-developer-two-dozen-agents-zero-alignment/) and [Maggie Appleton's full demonstration transcript](https://maggieappleton.com/zero-alignment).

The public demonstration selects one model for a run. It does not document two autonomous model processes writing one session concurrently or define a collision policy for simultaneous prompts. Supporting a mixed Codex and Claude Code team is therefore an Agent Collab extension, not a claim about GitHub Next's implementation.

## The central invariant

```text
One ACE session
  = one shared conversation
  + one dedicated Git branch
  + zero or one active cloud sandbox
  + many human participants
  + one assigned identity or compatible agents registered on that exact branch
  + at most one write-capable agent run at a time
```

Chat, presence, plan review, and read-only analysis can happen concurrently. Agent writer runs and sandbox lifecycle/terminal operations are mutually serialized inside a session. Separate sessions can execute in parallel because they use separate branches and, when configured, separate sandboxes.

## Complete connection chart

```mermaid
flowchart LR
  subgraph People["People and shared browser UI"]
    PM["PM"]
    Designer["Designer"]
    Developer["Developer"]
    UI["ACE workspace\nchat · plan · terminal · preview · pulse"]
    PM --> UI
    Designer --> UI
    Developer --> UI
  end

  subgraph Hub["Agent Collab Hub"]
    Auth["HttpOnly browser session\nCSRF protected"]
    API["Authenticated REST mutations"]
    SSE["SSE event replay\nmonotonic cursor"]
    ACE["AceService"]
    Queue["Per-session writer queue"]
    Coordination["CollaborationService\ntasks · inboxes · leases · contracts"]
    DB[("SQLite\nACE journal + coordination state")]

    Auth --> API
    API --> ACE
    ACE --> Queue
    ACE <--> DB
    Coordination <--> DB
    DB --> SSE
  end

  subgraph Agents["Agent clients on isolated branches"]
    Codex["Codex\nprompt-start hook"]
    Claude["Claude Code\nprompt-start hook"]
    Worktrees["Matching local worktrees\none exact branch per session"]
    MCP["MCP tools\nbegin turn · read ACE · claim run · report"]
    Codex <--> MCP
    Claude <--> MCP
    Codex --> Worktrees
    Claude --> Worktrees
  end

  subgraph Cloud["Pluggable sandbox broker"]
    Provider["SandboxProvider HTTP contract"]
    VM1["Session A microVM\nbranch ace/frontend"]
    VM2["Session B microVM\nbranch ace/backend"]
    Provider --> VM1
    Provider --> VM2
  end

  UI --> Auth
  UI <--> SSE
  MCP --> Coordination
  MCP --> ACE
  Queue --> MCP
  ACE --> Provider
  Worktrees --> Git["Git commits · pull requests · CI"]
  VM1 --> Git["Git commits · pull requests · CI"]
  VM2 --> Git
```

### Why there are two planes

| Plane | Owns | Why it is separate |
|---|---|---|
| Coordination control plane | Persistent agent identities, prompt turns, inboxes, tasks, capability matching, resource reservations, contracts, conflicts, progress | Protects work across every branch and agent, whether or not ACE is open |
| ACE application plane | Sessions, human chat, participants, Markdown plan versions, approvals, model-targeted prompt queue, sandbox state, terminal events, Team Pulse | Represents the canonical multiplayer room and human-facing product workflow |

The ACE chat journal does not reuse agent inbox messages. Inbox messages have delivery, receipt, and acknowledgement semantics. A multiplayer room instead needs one canonical ordered event stream with many readers.

## Codex and Claude Code

### Parallel work in different sessions

```mermaid
flowchart TB
  Goal["One product goal"] --> Frontend["ACE session: frontend\nbranch ace/checkout-ui\nClaude Code writer"]
  Goal --> Backend["ACE session: backend\nbranch ace/checkout-api\nCodex writer"]
  Frontend --> Contract["Shared contract message\nPOST /api/checkout + response shape"]
  Contract --> Backend
  Frontend --> UICommit["Frontend commit + tests"]
  Backend --> APICommit["Backend commit + tests"]
  UICommit --> Review["PRs · CI · integration review"]
  APICommit --> Review
```

Codex and Claude Code can run at the same time here. Each session has a different branch and optional sandbox. Every ACE session automatically links a coordination task; the claiming runner atomically claims that task, while existing `path:`, `component:`, `api:`, and `db:` reservations detect logical overlap across sessions.

### Two prompts in the same session

```mermaid
sequenceDiagram
  participant Alice
  participant Bob
  participant Hub as ACE queue
  participant Agent as Connected agent runner
  participant Worktree as Matching branch worktree

  par People prompt together
    Alice->>Hub: Queue prompt A
    Bob->>Hub: Queue prompt B
  end
  Hub-->>Alice: A is queued first
  Hub-->>Bob: B is queued second
  Agent->>Hub: claim_ace_run
  Hub-->>Agent: Prompt A + writer ownership
  Agent->>Worktree: Make attributed changes
  Agent->>Hub: Progress events
  Agent->>Hub: complete_ace_run A
  Agent->>Hub: claim_ace_run
  Hub-->>Agent: Prompt B + writer ownership
  Agent->>Worktree: Continue from A's committed state
```

Both prompts are accepted immediately and remain visible. The first compatible agent on the session's exact branch to claim the oldest prompt becomes the only writer. A second claim returns no work while a run or sandbox operation is active. Progress renews a 30-minute writer lease. A human stop request keeps the slot fenced until the runner acknowledges it by finishing/failing the run; a silent crashed runner is recovered when the lease expires. This removes last-writer-wins behavior from the agent boundary.

## What happens at the next Codex or Claude prompt

The installed prompt-start hook performs this sequence before the model begins project work:

```mermaid
sequenceDiagram
  participant Human
  participant Hook as Prompt-start hook
  participant Hub
  participant Agent as Codex or Claude Code

  Human->>Hook: Submit prompt
  Hook->>Hub: Resume persistent identity if needed
  Hook->>Hub: begin_turn
  Hub-->>Hook: Inbox + shared project state + turnId
  Hook->>Hub: get_ace_assignments
  Hub-->>Hook: Compatible queued ACE prompts
  Hook-->>Agent: Inbox, queue, session IDs, run IDs, turn credentials
  Agent->>Hub: get_ace_workspace
  Agent->>Hub: claim_ace_run (also claims linked task)
  Agent->>Hub: publish control-plane plan + reserve resources
```

So yes: when the agent receives its next normal prompt, the first gate checks both its durable coordination inbox and compatible ACE assignments. A hook cannot interrupt a model in the middle of an already-running tool call. Continuous unattended execution requires a separate runner process that polls the same `get_ace_assignments` and `claim_ace_run` tools.

## Plan concurrency

The MVP uses document-level optimistic concurrency rather than silently overwriting Markdown:

1. Alice opens plan version 4.
2. Bob opens plan version 4.
3. Alice saves and creates version 5.
4. Bob submits `expectedVersion: 4`.
5. The server returns HTTP `409 conflict` with version 5.
6. The browser keeps Bob's draft in the editor, shows that version 5 exists, and offers copy/load controls so he can merge deliberately.

Editing a plan invalidates its previous approval. An `implement` run is rejected until the current version is explicitly approved. Character-level shared cursors and CRDT merging are a future layer; version checks provide the important no-silent-overwrite guarantee now.

## Durable event flow

```mermaid
flowchart LR
  Mutation["REST or MCP mutation"] --> Tx["SQLite BEGIN IMMEDIATE"]
  Tx --> State["Update session, plan, run, or participant"]
  Tx --> Journal["Append ace_events row"]
  State --> Commit["Commit transaction"]
  Journal --> Commit
  Commit --> Poll["SSE poller reads sequence greater than cursor"]
  Poll --> BrowserA["Alice projection"]
  Poll --> BrowserB["Bob projection"]
  Poll --> Reconnect["Reconnect replays missed events"]
```

The database is authoritative. The SSE stream polls the journal, so events written by the HTTP process or a separate stdio MCP process are both observed. Clients reconnect with a sequence cursor and replay anything they missed. Each workspace or replay batch is capped at roughly 1 MB in addition to the per-event cap; replay continues from the last delivered sequence instead of returning an unbounded terminal transcript. Team Pulse projects only event identity, type, actor, and time, so command output is never copied into the five-second dashboard poll. The browser reloads an open workspace on that fallback poll only when its session changed; SSE still triggers near-real-time refreshes.

## Data model

| Table | Important fields and constraints |
|---|---|
| `ace_sessions` | Project, dedicated branch, optional linked coordination task/agent identity, status, sandbox state, preview URL, version; unique project + branch |
| `ace_participants` | Human/agent actor, role, presence heartbeat, client; unique session + actor |
| `ace_plans` | Current Markdown, version, draft/approved state, approved version, editor |
| `ace_plan_approvals` | Actor approval tied to one exact plan version |
| `ace_events` | Auto-incrementing sequence, actor, typed payload, timestamp; canonical replay journal |
| `ace_runs` | Prompt, intent, exact approved plan version, requested model/identity, queued/running/final state, runner lease, error, timestamps |
| `ace_sandbox_operation_leases` | Per-session terminal/provision/stop lock with crash expiry; mutually excludes agent writers |

## Human API

| Route | Purpose |
|---|---|
| `POST /api/v1/ace/login` | Exchange the shared server token for an HttpOnly browser session |
| `GET/POST /api/v1/projects/:projectId/ace/sessions` | List or create branch-backed sessions |
| `GET /.../sessions/:sessionId` | Read the full workspace projection |
| `POST /.../participants` | Join or heartbeat presence |
| `POST /.../messages` | Append shared human chat |
| `PUT /.../plan` | Save Markdown with `expectedVersion` |
| `POST /.../plan/approve` | Approve one exact version |
| `POST /.../runs` | Queue a planning, implementation, or review prompt for any/Codex/Claude |
| `POST /.../runs/:runId/cancel` | Cancel queued work or request an active runner to stop while retaining its fence |
| `POST /.../sandbox/provision` | Ask the configured broker for an isolated workspace |
| `POST /.../sandbox/stop` | Stop or recover a configured sandbox |
| `POST /.../commands` | Run an audited command inside that sandbox only |
| `GET /.../events` | Replay and follow events over SSE |
| `GET /.../pulse` | Combine ACE activity with tasks, agents, reservations, conflicts, and progress |

## Agent MCP tools

| Tool | Agent behavior |
|---|---|
| `get_ace_assignments` | Prompt-start hook lists compatible waiting work |
| `get_ace_workspace` | Read chat, plan, approvals, participants, runs, and events |
| `create_ace_session` | Create a session from an agent turn |
| `join_ace_session` | Expose agent presence in the room |
| `update_ace_plan` | Save through the same version check humans use |
| `post_ace_message` | Add visible context/progress to shared chat |
| `claim_ace_run` | Atomically obtain the one session writer slot |
| `report_ace_run_progress` | Stream normalized progress into the event journal |
| `complete_ace_run` | Release the writer slot by completing or failing the run |

All agent mutations still require the active `turnId` returned by `begin_turn`. Claiming an ACE run checks exact branch equality and atomically claims the session's linked coordination task. The installed rules still require the agent to publish its control-plane plan, reserve resources, communicate contracts, and pass the response-end inbox/active-run gate.

## Cloud sandbox boundary

The package ships with a disabled provider and a provider-neutral HTTP adapter. It never falls back to executing commands on the hub host.

Configure a sandbox broker with:

```text
ACE_SANDBOX_API_URL=https://sandbox-broker.example.com
ACE_SANDBOX_TOKEN=broker-secret
ACE_SANDBOX_PROVIDER_NAME=internal-firecracker
ACE_SANDBOX_ISOLATION=microvm
ACE_SANDBOX_REQUEST_TIMEOUT_MS=30000
```

Broker contract:

```text
POST /v1/sandboxes
POST /v1/sandboxes/:sandboxId/commands
POST /v1/sandboxes/:sandboxId/stop
```

The broker is responsible for creating the declared isolation type, checking out only the session branch, injecting short-lived Git credentials, applying network policy, limiting compute, proxying preview ports on an origin different from the ACE hub, and destroying expired environments. Every provision request includes a generation-scoped idempotency key (`sessionId:generation`). The key is stable across crashes and uncertain retries within that sandbox lifecycle, then rotates after a confirmed stop. The broker must ensure one key cannot create two live sandboxes. A provision response is accepted only with `status: running`; a stop response must return the exact requested ID with `status: stopped`, and stopped preview URLs are discarded. Responses are strictly validated and capped at 512 KB. `ACE_SANDBOX_ISOLATION=microvm` is a deployment assertion, not something the hub can independently prove.

If a command or stop request loses contact with the broker, the hub retains the sandbox ID and enters a recoverable error state. A replacement cannot be provisioned until that ID is successfully stopped, preventing a direct REST caller from orphaning billable compute. A broker may return a running sandbox with `terminalAvailable: false`; both the API and browser then keep command execution disabled.

The provider contract is request/response. Commands should finish within the supplied timeout; a broker may return `completed: false` after starting detached work, but continuous output polling is not part of this MVP. The browser therefore suggests finite commands such as `bun test`.

### Local agent versus sandbox checkout

The standard Codex/Claude integration runs in the local worktree where its hook was installed. The optional broker owns a separate checkout of the same branch. The hub does not transfer uncommitted files or automatically push/pull between them. Teams can either:

1. use the local worktree as the agent writer and synchronize commits to the sandbox through normal Git operations; or
2. deploy a custom runner inside the broker that registers on the session branch and uses the same MCP queue.

The architecture never implies that a local model process directly edits the microVM filesystem.

## Security boundaries

- Remote mode still requires a server token of at least 24 characters.
- The ACE UI exchanges that token for an in-memory, HttpOnly, SameSite browser session and uses a double-submit CSRF token for mutations.
- Agent keys, persistent identity keys, Git credentials, and sandbox-provider tokens are never returned to browser APIs.
- Command working directories must be project-relative, command length/time and provider response size are bounded, and stdout/stderr share one total journal budget.
- Preview URLs accept only HTTP(S) schemes, same-origin previews are rejected by the client, and the iframe omits `allow-same-origin`.
- HTTPS reverse proxies should set `TRUST_PROXY=true`; only then does Express trust the proxy scheme and issue `Secure` browser cookies.
- Static assets use a restrictive Content Security Policy.
- For a larger or untrusted organization, replace the trusted-team token with OIDC/SSO, per-project memberships, role enforcement, rate limiting, managed secrets, and audited provider callbacks.

## Implemented versus deferred

| Implemented in this MVP | Deliberately deferred |
|---|---|
| Shared sessions and presence heartbeat | Character-level CRDT and live cursors |
| Durable chat and SSE replay | Raw multiplayer PTY keystroke multiplexing |
| Versioned Markdown plan and approval gate | Browser IDE and realtime code cursors |
| Codex/Claude-targeted FIFO run queue | Automatically launching vendor CLIs without an installed runner |
| Prompt-start ACE assignment check | Mid-tool-call interruption of an already-running agent |
| Provider-neutral sandbox lifecycle and commands | Bundled production microVM infrastructure |
| Live preview URL and Team Pulse | Automatic merging or force-pushing |
| Exact branch/task binding and expiring writer leases | Automatic local-worktree ↔ sandbox file synchronization |

Git remains the integration source of truth. Protected branches, pull requests, CI, code review, and a merge queue remain necessary even when ACE prevents live workspace collisions.
