import { DomainError } from "../domain/errors.js";
import type {
  SandboxCapabilities,
  SandboxCommandResult,
  SandboxInstance,
} from "./types.js";

export interface ProvisionSandboxRequest {
  projectId: string;
  sessionId: string;
  idempotencyKey: string;
  repositoryUrl: string | null;
  branch: string;
  baseCommit: string | null;
}

export interface ExecuteSandboxCommandRequest {
  sandboxId: string;
  command: string;
  cwd: string;
  timeoutMs: number;
}

export interface SandboxProvider {
  capabilities(): SandboxCapabilities;
  provision(request: ProvisionSandboxRequest): Promise<SandboxInstance>;
  execute(request: ExecuteSandboxCommandRequest): Promise<SandboxCommandResult>;
  stop(sandboxId: string): Promise<SandboxInstance>;
}

export class DisabledSandboxProvider implements SandboxProvider {
  capabilities(): SandboxCapabilities {
    return {
      provider: "disabled",
      configured: false,
      isolation: "unknown",
      terminal: false,
      preview: false,
      lifecycle: [],
    };
  }

  provision(): Promise<SandboxInstance> {
    return Promise.reject(unavailableProviderError());
  }

  execute(): Promise<SandboxCommandResult> {
    return Promise.reject(unavailableProviderError());
  }

  stop(): Promise<SandboxInstance> {
    return Promise.reject(unavailableProviderError());
  }
}

export interface HttpSandboxProviderOptions {
  baseUrl: string;
  token: string;
  providerName?: string;
  isolation?: SandboxCapabilities["isolation"];
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
}

/**
 * Provider-neutral bridge for a Firecracker, Kata, E2B, Daytona, or internal
 * sandbox broker. The broker owns credentials and repository checkout; this
 * server only sends a branch-scoped lifecycle request.
 */
export class HttpSandboxProvider implements SandboxProvider {
  private readonly baseUrl: string;
  private readonly providerName: string;
  private readonly isolation: SandboxCapabilities["isolation"];
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(private readonly options: HttpSandboxProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.providerName = options.providerName?.trim() || "http-sandbox";
    this.isolation = options.isolation ?? "unknown";
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.maxResponseBytes = options.maxResponseBytes ?? 512_000;
  }

  capabilities(): SandboxCapabilities {
    return {
      provider: this.providerName,
      configured: true,
      isolation: this.isolation,
      terminal: true,
      preview: true,
      lifecycle: ["provision", "stop", "execute"],
    };
  }

  async provision(request: ProvisionSandboxRequest): Promise<SandboxInstance> {
    const payload = await this.request("/v1/sandboxes", {
      method: "POST",
      body: JSON.stringify(request),
    });
    const provisioned = parseSandbox(payload);
    if (provisioned.status !== "running") {
      throw new DomainError(
        "invalid_state",
        "Sandbox provider did not confirm that the provisioned sandbox is running.",
        { sandboxId: provisioned.id, returnedStatus: provisioned.status },
      );
    }
    return provisioned;
  }

  async execute(request: ExecuteSandboxCommandRequest): Promise<SandboxCommandResult> {
    const payload = await this.request(
      `/v1/sandboxes/${encodeURIComponent(request.sandboxId)}/commands`,
      {
        method: "POST",
        body: JSON.stringify({
          command: request.command,
          cwd: request.cwd,
          timeoutMs: request.timeoutMs,
        }),
      },
      request.timeoutMs + 5_000,
    );
    return parseCommandResult(payload);
  }

  async stop(sandboxId: string): Promise<SandboxInstance> {
    const payload = await this.request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/stop`, {
      method: "POST",
    });
    const stopped = parseSandbox(payload);
    if (stopped.id !== sandboxId || stopped.status !== "stopped") {
      throw new DomainError(
        "invalid_state",
        "Sandbox provider did not confirm that the requested sandbox stopped.",
        {
          requestedSandboxId: sandboxId,
          returnedSandboxId: stopped.id,
          returnedStatus: stopped.status,
        },
      );
    }
    return stopped;
  }

  private async request(
    path: string,
    init: RequestInit,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${this.options.token}`,
          "content-type": "application/json",
          accept: "application/json",
          ...init.headers,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new DomainError("invalid_state", "The sandbox provider could not be reached.", {
        provider: this.providerName,
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    const text = await readBoundedText(response, this.maxResponseBytes, this.providerName);
    let parsed: unknown = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text.slice(0, 500) };
      }
    }
    if (!response.ok) {
      throw new DomainError("invalid_state", "The sandbox provider rejected the request.", {
        provider: this.providerName,
        status: response.status,
        response: parsed,
      });
    }
    return asObject(parsed);
  }
}

function parseSandbox(payload: Record<string, unknown>): SandboxInstance {
  const data = asObject(payload.data ?? payload);
  const id = requiredString(data.id, "sandbox id");
  if (data.status !== "running" && data.status !== "stopped") {
    throw new DomainError(
      "invalid_state",
      "Sandbox provider response has an invalid sandbox status.",
    );
  }
  if (typeof data.terminalAvailable !== "boolean") {
    throw new DomainError(
      "invalid_state",
      "Sandbox provider response is missing terminalAvailable.",
    );
  }
  return {
    id,
    status: data.status,
    previewUrl: data.status === "running" ? parsePreviewUrl(data.previewUrl) : null,
    terminalAvailable: data.status === "running" && data.terminalAvailable,
    metadata: asObject(data.metadata ?? {}),
  };
}

function parseCommandResult(payload: Record<string, unknown>): SandboxCommandResult {
  const data = asObject(payload.data ?? payload);
  if (typeof data.completed !== "boolean") {
    throw new DomainError(
      "invalid_state",
      "Sandbox provider response is missing command completion state.",
    );
  }
  return {
    commandId: requiredString(data.commandId ?? data.id, "command id"),
    stdout: optionalString(data.stdout) ?? "",
    stderr: optionalString(data.stderr) ?? "",
    exitCode: typeof data.exitCode === "number" ? data.exitCode : null,
    completed: data.completed,
  };
}

function unavailableProviderError(): DomainError {
  return new DomainError(
    "invalid_state",
    "No sandbox provider is configured. Set ACE_SANDBOX_API_URL and ACE_SANDBOX_TOKEN.",
  );
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new DomainError("invalid_state", `Sandbox provider response is missing ${label}.`);
  }
  return value;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function parsePreviewUrl(value: unknown): string | null {
  const text = optionalString(value);
  if (!text) {
    return null;
  }
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("unsupported protocol");
    }
    return url.href;
  } catch {
    throw new DomainError("invalid_state", "Sandbox provider returned an invalid preview URL.");
  }
}

async function readBoundedText(
  response: Response,
  maximumBytes: number,
  provider: string,
): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    await response.body?.cancel();
    throw responseTooLarge(provider, maximumBytes);
  }
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maximumBytes) {
      await reader.cancel();
      throw responseTooLarge(provider, maximumBytes);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function responseTooLarge(provider: string, maximumBytes: number): DomainError {
  return new DomainError("invalid_state", "The sandbox provider response was too large.", {
    provider,
    maximumBytes,
  });
}
