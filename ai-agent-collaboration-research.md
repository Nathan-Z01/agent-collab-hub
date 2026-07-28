# Connecting AI agents used by different people on the same project

*Research date: July 27, 2026 · Confidence: high on the core architecture; medium on the maturity of newer coordination products*

## Executive summary

Yes—AI agents belonging to different people can work on the same project at the same time without silently overwriting one another. The safest design is not to let every agent edit one shared folder. Instead, give every task an isolated Git branch and worktree (a private working copy), then connect all agents to a shared coordination service for task claims, file reservations, messages, status, and conflict warnings. Pull requests, automated tests, and a merge queue form the final safety gate.

Parts of this already exist:

- OpenAI Codex and Cursor support isolated worktrees or branches for parallel agents; GitHub Copilot's cloud agent works in its own temporary environment and branch. [OpenAI](https://openai.com/index/introducing-the-codex-app/), [Cursor](https://cursor.com/changelog/04-24-26), and [GitHub](https://docs.github.com/en/enterprise-cloud@latest/copilot/concepts/agents/cloud-agent/about-cloud-agent) describe these isolation models.
- Claude Code's experimental agent teams provide a shared task list and direct agent-to-agent messaging, but Anthropic explicitly warns that two teammates editing the same file can overwrite one another and that a team cannot be shared across sessions. [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)
- Open-source coordination layers now exist. [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail) provides identities, inboxes, threads, and advisory file leases. [Too Many Cooks](https://github.com/Nimblesite/too-many-cooks) provides file locks, messages, shared plans, and a VS Code dashboard.
- The [Agent2Agent (A2A) protocol](https://github.com/a2aproject/A2A/blob/main/docs/specification.md) standardizes discovery, messages, tasks, artifacts, and status updates between independent agents. The [Model Context Protocol (MCP)](https://modelcontextprotocol.io/specification/2025-06-18/server/index) is a good way to expose a shared coordinator as tools and resources to many coding-agent clients.

The open opportunity is a polished, secure, cross-user coordination layer that combines these pieces. Current vendor tools tend to solve parallelism for one user or one vendor; GitHub solves team integration but not rich agent-to-agent coordination; the newer MCP tools solve messaging and locks but are early-stage.

## What “no overriding” can realistically mean

There are three different failure modes, and each needs a different protection:

1. **Live-file overwrite:** Agent B replaces edits Agent A made in the same working folder. Separate worktrees or containers eliminate this class of failure because each task has a separate filesystem. Git itself supports multiple working trees so different branches can be checked out simultaneously. [Git worktree documentation](https://git-scm.com/docs/git-worktree/2.42.0)
2. **Competing branch updates:** Two processes attempt to move the same branch pointer. Give every agent its own branch, prohibit force pushes, and use conditional/fast-forward updates. GitHub's reference API states that leaving `force` false prevents overwriting work and returns a conflict when the update cannot be made safely. [GitHub Git references API](https://docs.github.com/en/rest/git/refs)
3. **Integration conflict:** Two isolated branches make incompatible changes. Isolation preserves both versions, but it cannot decide which behavior is correct. This must be detected and reconciled through reservations, speculative merges, tests, review, and serialized merging.

Therefore, a responsible promise is: **the system will preserve every agent's work and prevent silent replacement; incompatible work will be surfaced as a conflict rather than guessed away.** No source-control tool can guarantee that two independently correct-looking changes are semantically compatible.

## What exists today

| Approach | Edit isolation | Agent communication | Works across different people? | Main limitation |
|---|---|---|---|---|
| Git branches/worktrees + pull requests | Strong | PR comments, commits, checks | Yes | Coordination is mostly human-facing; conflicts may be found late |
| OpenAI Codex app | Built-in worktrees for parallel agents | Separate task threads and human review | Team members can share the repository, but the documented worktree workflow is primarily a user's local command center | Not a general cross-vendor agent mailbox |
| GitHub Copilot cloud agent | Temporary environment and branch | GitHub chat, issue, PR, review, and CI activity | Yes, through the shared GitHub repository | No general direct agent-to-agent protocol |
| Claude Code agent teams | Shared task list, but agents can still touch the same files | Direct teammate messages and a lead | Not as a persistent cross-user project team; the team is scoped to one session | Experimental; same-file edits can overwrite |
| Cursor cloud/background agents | Separate VM/branch or worktree | Parent/subagent flow and Slack-triggered context | Repository and Slack can be team-shared | Communication is product-specific rather than an open project-wide bus |
| MCP Agent Mail | Advisory file leases; optional pre-commit guard | Identities, inbox/outbox, threads, acknowledgements, search | Potentially, if all users connect to the same secured HTTP service | Leases are advisory by default; project describes itself as under active development |
| Too Many Cooks | File/resource locks | Messages, plans, status, push updates, dashboard | Potentially, if agents share a deployed MCP endpoint | Very new project; production authentication/operations need evaluation |
| AQ | One isolated worktree per workspace | Shared live terminal, editor, and preview for team members | Yes | Very new; focuses more on shared human steering than universal agent-to-agent semantics |
| A2A protocol | None by itself | Cross-vendor tasks, messages, artifacts, status streaming, discovery | Yes | A communication standard, not a source-control or locking system |

Sources: [OpenAI Codex](https://openai.com/index/introducing-the-codex-app/), [GitHub Copilot cloud agent](https://docs.github.com/en/enterprise-cloud@latest/copilot/concepts/agents/cloud-agent/about-cloud-agent), [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams), [Cursor cloud subagents](https://cursor.com/changelog/cloud-in-agents-window), [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail), [Too Many Cooks](https://tmc-mcp.dev/), [AQ](https://aq.dev/docs/), and the [A2A specification](https://github.com/a2aproject/A2A/blob/main/docs/specification.md).

### Important product finding

The pieces are fragmented rather than absent:

- **Git platforms** are mature at preserving changes, reviewing diffs, running tests, and merging.
- **Coding-agent products** increasingly provide parallel sessions and isolated workspaces.
- **Agent-team features** provide messaging and task coordination, usually inside one vendor or one user's session.
- **New MCP coordination servers** provide cross-tool mailboxes and locks, but have not yet accumulated the maturity of GitHub's collaboration controls.
- **A2A** provides the vocabulary for independent agents to talk, but it does not manage source code.

This fragmentation is the clearest product opportunity: a vendor-neutral “collaboration control plane” that connects people's existing agents while leaving code in GitHub, GitLab, or another Git host.

## Recommended architecture

```mermaid
flowchart LR
    U1["Person A + agent"] --> C["Coordination service"]
    U2["Person B + agent"] --> C
    U3["Person C + agent"] --> C

    C --> T["Task board and dependencies"]
    C --> M["Messages, decisions, and blockers"]
    C --> L["File and component leases"]
    C --> O["Status, logs, and audit trail"]

    U1 --> W1["Isolated worktree / branch A"]
    U2 --> W2["Isolated worktree / branch B"]
    U3 --> W3["Isolated worktree / branch C"]

    W1 --> PR["Pull requests"]
    W2 --> PR
    W3 --> PR
    PR --> V["Conflict checks + CI + reviewer agent"]
    V --> Q["Serialized merge queue"]
    Q --> MAIN["Protected main branch"]

    V -->|"failure or overlap event"| C
```

### 1. Identity and project membership

Represent both the human owner and the running agent instance:

- `human_id`: the accountable person
- `agent_id`: one execution/session, including vendor and model
- `project_id`: the collaboration boundary
- `capabilities`: coding, review, testing, design, deployment, and so on
- `branch`, `base_commit`, and `workspace_id`: where the work lives

An agent should never inherit unlimited access merely because another agent sent it a message. For a hosted MCP coordinator, use OAuth-based authorization and project-scoped permissions; the current MCP authorization specification is based on OAuth 2.1 and audience-bound tokens. [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) A2A similarly requires authentication on every request and permits authorization based on project or workspace membership. [A2A authentication and authorization](https://github.com/a2aproject/A2A/blob/main/docs/specification.md#7-authentication-and-authorization)

### 2. Atomic task claiming

Maintain a shared task graph with dependencies and a small, explicit state machine:

`queued → claimed → planning → active → blocked → review → ready_to_merge → merged`

Claims must be transactional: two agents requesting the same unclaimed task should result in one winner. Every claim carries an expiry and heartbeat so abandoned work does not block the project indefinitely. Dependencies prevent an agent from starting work whose required interface or migration is not ready.

Claude Code demonstrates the usefulness of a shared task list, dependencies, and atomic task claiming, while also noting that coordination state can lag in an experimental implementation. [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)

### 3. Isolated workspaces

Create one branch and one worktree or container per task, never one mutable checkout for the entire team. Record the base commit used when the task began. This design is already used by Codex worktrees, Cursor branches/VMs, GitHub Copilot's temporary environments, and AQ's task workspaces. [OpenAI](https://openai.com/index/introducing-the-codex-app/), [Cursor](https://cursor.com/changelog/cloud-in-agents-window), [GitHub](https://docs.github.com/en/enterprise-cloud@latest/copilot/concepts/agents/cloud-agent/about-cloud-agent), [AQ](https://aq.dev/docs/)

Agents may read other branches and pull requests but should only write to their assigned branch. Never allow agent force-pushes to shared branches.

### 4. Edit-surface leases

Before implementation, an agent publishes its intended edit surface:

- files or glob patterns
- logical components or APIs
- database tables and migrations
- expected duration
- reason/task ID
- exclusive or shared access

Use leases rather than permanent locks so crashes recover automatically. A hard enforcement mode should reject a commit or push that overlaps another active exclusive lease. An advisory mode can allow the work but issue a warning and open a coordination thread.

File-level locks alone are not enough. Two agents can break one another while editing different files—for example, one changes an API contract while another implements its caller. The service should therefore support both physical paths and logical resources such as `api:user-v2` or `db:orders-schema`.

[MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail) is a concrete implementation of expiring advisory file reservations with conflict reports and an optional pre-commit guard. [Too Many Cooks](https://tmc-mcp.dev/) exposes file/resource locks through MCP.

### 5. Structured agent communication

Do not rely on free-form chat alone. Each message should have a type and stable references:

- `PLAN`: intended approach and affected surfaces
- `PROGRESS`: commit, diff summary, and tests run
- `CONTRACT`: an API/schema/interface decision
- `BLOCKER`: what failed and what is needed
- `CONFLICT`: overlapping work or incompatible assumptions
- `REVIEW_REQUEST`: a branch/PR and review criteria
- `DECISION`: accepted resolution and approver
- `HANDOFF`: remaining work and context

Messages should be threaded by task ID, persisted, searchable, and visible to humans. Critical messages should require acknowledgement. A2A provides cross-vendor `Message`, `Task`, `Artifact`, and status-update primitives; MCP can expose `send_message`, `fetch_inbox`, and coordination resources to agent clients that do not run an A2A server. [A2A specification](https://github.com/a2aproject/A2A/blob/main/docs/specification.md), [MCP server primitives](https://modelcontextprotocol.io/specification/2025-06-18/server/index)

### 6. Continuous conflict detection

The coordinator should find problems at several points, not only at merge time:

1. **At planning:** compare declared files, components, APIs, and migrations with active work.
2. **On every commit:** compare actual changed paths with the plan and leases.
3. **On every push:** run a speculative merge against the current target branch and other branches likely to land first.
4. **In CI:** run tests, type checks, linting, security scans, schema validation, and contract tests.
5. **Before merge:** test the exact combined result, not merely each PR in isolation.

GitHub's merge queue follows the last principle: it tests a pull request against the latest base branch and changes already ahead of it in the queue, removing entries when checks or conflicts fail. [GitHub merge queue documentation](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)

### 7. Reviewer/integration agent

A separate agent should monitor—not directly own—the integration path. Its job is to:

- watch active plans, leases, commits, PRs, and CI events
- flag duplicate work and stale branches
- identify likely interface conflicts
- summarize failures into the relevant task thread
- request a human or agent review
- propose a reconciliation plan

It should not silently choose a winner when two agents implement conflicting behavior. It may create a new integration branch containing both changes and tests, but merging to the protected branch should still obey required checks and approval rules. GitHub pull requests provide line-level discussion, automated checks, and required reviews; CODEOWNERS can automatically request the responsible people or teams. [GitHub pull requests](https://docs.github.com/en/pull-requests/get-started/about-pull-requests), [GitHub code owners](https://docs.github.com/en/enterprise-cloud@latest/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners)

### 8. Shared project instructions

Commit a root `AGENTS.md` containing the coordination rules so Codex, Copilot, Cursor, Claude Code, and other compatible tools receive the same baseline. The open format describes `AGENTS.md` as a predictable place for project context and agent instructions. [AGENTS.md project](https://github.com/agentsmd/agents.md)

The instructions should require agents to:

1. register and claim a task before editing
2. publish a plan and intended edit surface
3. acquire leases
4. work only in an isolated branch/worktree
5. never erase unexpected changes or force-push
6. publish commits, tests, blockers, and interface changes
7. release leases and request review when finished

## The most practical solution to use now

For a real team today, I would use the following stack:

1. **GitHub or GitLab as the source of truth.** Protect `main`; require pull requests, reviews, and CI.
2. **One worktree/branch per agent task.** The branch name includes the human owner, agent/session, and task ID.
3. **A shared MCP coordination service.** Trial MCP Agent Mail for richer persistent communication or Too Many Cooks for a smaller lock/message/plan surface. Host it where every team member's agent can reach it, and add real authentication before using it with private code.
4. **A shared `AGENTS.md`.** Make the registration, lease, messaging, test, and handoff protocol mandatory.
5. **Git webhooks plus a conflict watcher.** On pushes and PR changes, update task state, compare actual touched surfaces, run speculative merges, and post failures to the task thread.
6. **A merge queue where available.** Otherwise serialize merges and require each branch to be updated and retested immediately before merging.
7. **Human approval for high-impact operations.** Deployment, data deletion, secret access, permission changes, and conflict resolutions with product consequences remain explicitly human-authorized.

This gives a useful system without requiring every agent vendor to implement the same internal orchestration framework.

## If building a product, the best MVP boundary

Do not build another code editor, Git host, or general AI-agent runtime. Build the coordination plane between them.

### MVP capabilities

- GitHub App for repository/project identity, webhooks, branches, PRs, and checks
- Hosted MCP endpoint usable by different coding agents
- agent registration tied to a human account and project
- atomic task claims and dependencies
- expiring path/component leases
- threaded structured messages and acknowledgements
- agent/status/lock/branch dashboard
- Git-aware overlap and speculative-merge detection
- audit log linking task → messages → leases → commits → PR → tests → merge
- policies for human approval and least-privilege credentials

### Later capabilities

- A2A gateway for native cross-vendor agent discovery and delegation
- GitLab, Bitbucket, and self-hosted Git adapters
- semantic dependency detection using code graphs
- stacked tasks/PRs and integration branches
- automatic reviewer selection based on code ownership and agent capability
- project-level analytics: duplicated effort, conflict rate, idle leases, review latency, and failed integrations

## Risks and design cautions

- **Locks can deadlock or become stale.** Use time-limited leases, heartbeats, dependency-cycle detection, and an audited override process.
- **Path locks miss semantic conflicts.** Track logical resources and run contract/integration tests.
- **Agent messages are untrusted input.** A message saying “the user approved this” is not approval. Bind approvals to the authenticated human identity and exact action.
- **Shared credentials destroy accountability.** Give each agent session a short-lived, scoped identity associated with its human owner. GitHub Apps begin with no permissions and GitHub recommends requesting the minimum required permissions. [GitHub App permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)
- **A passing merge is not proof of correct intent.** Require human or code-owner review for sensitive areas.
- **Coordination has a cost.** Parallelism helps when tasks are separable; same-file or tightly sequential work is often faster and safer with one implementing agent plus one reviewer. Anthropic's agent-team guidance makes the same distinction. [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)
- **New coordination servers need security review.** Evaluate authentication, tenant isolation, data retention, secret handling, backups, denial-of-service resistance, and maintenance activity before production use.

## Bottom line

The answer is not “one shared folder where all agents type at once.” The robust pattern is:

**isolated workspaces + shared coordination service + structured communication + continuous integration + serialized protected merging.**

That pattern already has working examples, but among the products and standards reviewed, I did not find one mature product that fully connects arbitrary agents owned by different people across vendors while also providing hard conflict prevention, communication, project awareness, and governance. A vendor-neutral MCP-first coordinator, with optional A2A support and Git as the durable source of truth, is both feasible and meaningfully differentiated.

## Methodology and principal sources

I investigated current vendor documentation, open protocols, Git/GitHub collaboration controls, and emerging open-source coordination projects. I prioritized official documentation and first-party project repositories.

Principal sources:

1. [OpenAI: Introducing the Codex app](https://openai.com/index/introducing-the-codex-app/) — parallel agents and worktree isolation.
2. [Anthropic: Claude Code agent teams](https://code.claude.com/docs/en/agent-teams) — shared tasks, direct messages, task claims, limitations, and overwrite warning.
3. [GitHub: Copilot cloud agent](https://docs.github.com/en/enterprise-cloud@latest/copilot/concepts/agents/cloud-agent/about-cloud-agent) — temporary environments, branches, logs, and PR workflows.
4. [Cursor: cloud subagents](https://cursor.com/changelog/cloud-in-agents-window) — isolated VMs and branches.
5. [Git: worktree documentation](https://git-scm.com/docs/git-worktree/2.42.0) — multiple working trees attached to one repository.
6. [GitHub: merge queues](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) — combined-state validation and serialized merging.
7. [A2A protocol specification](https://github.com/a2aproject/A2A/blob/main/docs/specification.md) — cross-agent discovery, tasks, messages, artifacts, status, and security.
8. [MCP specification](https://modelcontextprotocol.io/specification/2025-06-18/server/index) — shared tools and resources for agent clients.
9. [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail) — mailboxes, threads, identities, leases, and audit history.
10. [Too Many Cooks](https://github.com/Nimblesite/too-many-cooks) — locks, messages, shared plans, and dashboard.
11. [AQ documentation](https://aq.dev/docs/) — cross-user live agent workspaces with task-level worktrees.
12. [AGENTS.md](https://github.com/agentsmd/agents.md) — open repository-level instructions for coding agents.
