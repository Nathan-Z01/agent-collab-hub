# Agent Collab MCP

A shared coordination server for AI coding agents owned by different people. It lets Codex, Claude Code, Cursor, and other MCP-capable agents use their individual strengths while preserving each agent's work in a separate Git branch.

The server does **not** let multiple agents write into one checkout. It combines:

- one unique branch/worktree per agent session
- atomic task claiming
- capability-aware recommendations that match tasks to each agent's strengths
- expiring locks for files, components, APIs, and database surfaces
- persistent typed messages and acknowledgements
- plans, progress, commits, tests, and blockers
- first-class conflict records
- a durable SQLite audit trail

If agents collide, both branches remain intact. The MCP rejects the conflicting reservation and tells the agents to coordinate instead of choosing a winner.

## Requirements

- Node.js 22.13 or newer
- An MCP client that supports Streamable HTTP or stdio
- A Git repository shared by both collaborators

## Start locally

```bash
npm install
npm run build
npm start
```

The server listens on `http://127.0.0.1:8787/mcp` and stores data in `.data/agent-collab.sqlite`.

For a same-machine client, add the built stdio server instead:

```bash
npm run build
codex mcp add agent-collab -- node /absolute/path/to/dist/stdio.js
```

## Let two people connect

Run one shared instance on a machine both collaborators can reach. A private network such as Tailscale is the simplest early setup; a properly authenticated HTTPS deployment also works.

```bash
export HOST=0.0.0.0
export PORT=8787
export COLLAB_MCP_TOKEN="use-a-long-random-secret-here"
export ALLOWED_HOSTS="your-private-hostname,localhost"
npm start
```

Do not expose an unencrypted HTTP endpoint directly to the public internet. Put HTTPS or a private network in front of it.

### Connect Codex

On each person's computer:

```bash
export COLLAB_MCP_TOKEN="the-same-server-secret"
codex mcp add agent-collab \
  --url https://your-host.example/mcp \
  --bearer-token-env-var COLLAB_MCP_TOKEN
```

For another MCP client, use its remote-server configuration with:

```json
{
  "url": "https://your-host.example/mcp",
  "headers": {
    "Authorization": "Bearer ${COLLAB_MCP_TOKEN}"
  }
}
```

The exact environment-variable syntax varies by client. Keep the token outside prompts and source control.

## First-time workflow

1. One agent calls `create_project` and shares the returned project ID with the other human.
2. Each person creates a different Git branch and starts their preferred agent in that checkout.
3. Each agent calls `register_agent`. Save its one-time `agentId` and `agentKey` for that session.
4. Agents call `get_project_state` and `fetch_inbox` before choosing work.
5. A task declares capabilities such as `frontend`, `backend`, `security-review`, or `testing`; call `recommend_agents` to see which connected agent is the best fit.
6. The selected agent atomically claims the task, publishes its plan, and reserves its edit surfaces.
7. Both agents work in parallel and exchange contracts, blockers, review requests, and handoffs through the MCP.
8. Each agent reports commits, tests, and actual changed resources.
9. Changes still merge through pull requests and CI. The MCP coordinates work; Git remains the source of truth.

## Resource names

Reservations are project-relative and typed:

```text
path:src/auth/**
path:backend/routes/session.ts
component:authentication
api:session-v2
db:users-schema
```

An exclusive reservation on `path:src/auth/**` conflicts with `path:src/auth/login.ts`. Different resource types do not conflict automatically, so agents should declare both physical paths and logical interfaces.

## MCP tools

| Tool | Purpose |
|---|---|
| `create_project` | Create the shared coordination space |
| `register_agent` / `disconnect_agent` | Start or end one accountable agent session |
| `heartbeat` | Keep a session active |
| `create_task` / `recommend_agents` / `claim_task` | Match work to strengths and maintain an atomic shared queue |
| `publish_plan` | Announce approach, edit surfaces, and contracts |
| `reserve_resources` / `release_resources` | Acquire or release expiring edit-surface locks |
| `send_message` / `fetch_inbox` | Persistent typed agent communication |
| `acknowledge_message` | Confirm critical decisions or conflicts |
| `report_progress` | Publish commits, tests, blockers, and actual changes |
| `resolve_conflict` | Record an agreed resolution |
| `complete_task` | Finish work and release task leases |
| `get_project_state` | Inspect agents, branches, tasks, plans, leases, and conflicts |

## Operator endpoint

The same bearer token can read a human-friendly JSON snapshot:

```text
GET /api/v1/projects/{projectId}/state
Authorization: Bearer <COLLAB_MCP_TOKEN>
```

`GET /health` is available without authentication and exposes no project data.

## Security boundary

This MVP has two authentication layers:

- a server bearer token for access to the shared MCP endpoint
- a unique per-agent key returned during registration and stored only as a hash

Remote mode refuses to start without a server token of at least 24 characters. For a larger or untrusted team, the next step is per-human OAuth/OIDC and project roles; a shared bearer token is appropriate only for a small trusted team.

## What this prevents—and what it cannot

It prevents silent live-file overwrites by requiring different branches and rejecting duplicate active branch registration. It prevents coordinated agents from intentionally entering an already-reserved edit surface. It preserves messages, plans, and conflicts for both people to inspect.

It cannot prove that two changes on different files are semantically compatible. Continue using protected branches, pull requests, tests, review, and preferably a merge queue. Agents can also ignore an MCP unless their instructions require it, which is why this repository includes [AGENTS.md](./AGENTS.md).

## Development

```bash
npm run check
npm test
npm run build
```

The test suite covers branch uniqueness, capability matching, atomic claims, all-or-nothing reservations, lease expiry, messaging and acknowledgements, changed-resource conflicts, task completion, and agent authentication.
