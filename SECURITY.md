# Security policy

## Supported versions

Security fixes are provided for the latest released version.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting for this repository. Do not open a public issue containing credentials, exploit details, or private project data.

## Deployment boundary

- Use a long, randomly generated `COLLAB_MCP_TOKEN`.
- Keep `.agent-collab/credentials.json` out of source control.
- Use a private network or TLS reverse proxy for remote traffic.
- Do not expose the SQLite database or its volume publicly.
- Rotate the shared token when a teammate or machine should lose access.
- Treat a shared-token deployment as appropriate for a small trusted team. Larger or untrusted groups should add per-human identity, roles, and OAuth/OIDC before use.
