(() => {
  "use strict";

  const state = {
    projectId: localStorage.getItem("ace.projectId") || "",
    actorId: localStorage.getItem("ace.actorId") || randomId(),
    actorName: localStorage.getItem("ace.actorName") || "",
    sessions: [],
    workspace: null,
    pulse: null,
    capabilities: null,
    activeSessionId: null,
    eventAbort: null,
    refreshTimer: null,
    pulseTimer: null,
    heartbeatTimer: null,
    planDirty: false,
    planEditVersion: 0,
    pendingSharedPlan: null,
  };
  localStorage.setItem("ace.actorId", state.actorId);

  const el = (id) => document.getElementById(id);
  const app = el("app");
  const loginScreen = el("login-screen");
  const emptyState = el("empty-state");
  const sessionWorkspace = el("session-workspace");
  const sessionDialog = el("new-session-dialog");

  document.addEventListener("DOMContentLoaded", init);

  async function init() {
    bindEvents();
    el("login-name").value = state.actorName;
    el("login-project").value = state.projectId;
    if (state.projectId && state.actorName) {
      try {
        await enterWorkspace();
        return;
      } catch (error) {
        if (!error.authentication) toast(error.message, true);
      }
    }
    showLogin();
  }

  function bindEvents() {
    el("login-form").addEventListener("submit", login);
    el("logout-button").addEventListener("click", logout);
    el("identity-button").addEventListener("click", openProjectSwitcher);
    el("refresh-button").addEventListener("click", () => refreshAll(true));
    el("new-session-button").addEventListener("click", openNewSession);
    el("empty-new-session").addEventListener("click", openNewSession);
    el("new-session-form").addEventListener("submit", createSession);
    el("chat-form").addEventListener("submit", postChat);
    el("prompt-form").addEventListener("submit", queuePrompt);
    el("cancel-run-button").addEventListener("click", cancelActiveRun);
    el("save-plan-button").addEventListener("click", savePlan);
    el("approve-plan-button").addEventListener("click", approvePlan);
    el("plan-editor").addEventListener("input", () => {
      state.planDirty = true;
      el("save-plan-button").disabled = false;
    });
    el("copy-plan-draft").addEventListener("click", copyPlanDraft);
    el("load-shared-plan").addEventListener("click", loadSharedPlan);
    el("command-form").addEventListener("submit", executeCommand);
    el("provision-button").addEventListener("click", provisionSandbox);
    el("stop-sandbox-button").addEventListener("click", stopSandbox);
    el("new-session-agent").addEventListener("change", selectSessionAgent);
    document.querySelectorAll(".workspace-tabs .tab").forEach((button) => {
      button.addEventListener("click", () => selectTab(button.dataset.tab));
    });
    document.querySelectorAll("[data-execution-tab]").forEach((button) => {
      button.addEventListener("click", () => selectExecutionTab(button.dataset.executionTab));
    });
  }

  async function login(event) {
    event.preventDefault();
    const name = el("login-name").value.trim();
    const projectId = el("login-project").value.trim();
    const token = el("login-token").value;
    const changingProject = Boolean(state.projectId && projectId !== state.projectId);
    if (changingProject && !canDiscardPlanDraft("Discard your unsaved plan draft and switch projects?")) {
      return;
    }
    try {
      const response = await fetch("/api/v1/ace/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const payload = await parseResponse(response);
      if (!response.ok) throw apiError(payload, response.status);
      if (changingProject) discardPlanDraft();
      state.actorName = name;
      state.projectId = projectId;
      localStorage.setItem("ace.actorName", name);
      localStorage.setItem("ace.projectId", projectId);
      el("login-token").value = "";
      await enterWorkspace();
    } catch (error) {
      showLogin();
      toast(error.message || "Could not sign in.", true);
    }
  }

  async function logout() {
    if (!canDiscardPlanDraft("Discard your unsaved plan draft and switch projects?")) return;
    clearPreview();
    try {
      await api("/api/v1/ace/logout", { method: "POST", body: {} }, true);
    } catch (error) {
      if (error.status !== 401) {
        toast("The server could not end this browser session. Try again.", true);
        return;
      }
    }
    discardPlanDraft();
    stopLiveUpdates();
    state.workspace = null;
    state.activeSessionId = null;
    localStorage.removeItem("ace.projectId");
    state.projectId = "";
    showLogin();
  }

  function showLogin() {
    stopLiveUpdates();
    clearPreview();
    app.hidden = true;
    loginScreen.hidden = false;
    el("login-name").value = state.actorName;
    el("login-project").value = state.projectId;
    setTimeout(() => (state.actorName ? el("login-project") : el("login-name")).focus(), 0);
  }

  function openProjectSwitcher() {
    if (!canDiscardPlanDraft("Discard your unsaved plan draft and open the project switcher?")) return;
    discardPlanDraft();
    showLogin();
  }

  async function enterWorkspace() {
    loginScreen.hidden = true;
    app.hidden = false;
    el("identity-name").textContent = state.actorName;
    el("identity-avatar").textContent = initials(state.actorName);
    el("project-short-id").textContent = state.projectId.slice(0, 8);
    await refreshAll();
    state.pulseTimer = setInterval(loadPulse, 5_000);
  }

  async function refreshAll(notify = false) {
    const [sessions, pulse, capabilities] = await Promise.all([
      api(projectPath("/sessions")),
      api(projectPath("/pulse")),
      api(projectPath("/capabilities")),
    ]);
    state.sessions = sessions;
    state.pulse = pulse;
    state.capabilities = capabilities;
    renderSessions();
    renderPulse();
    renderProvider();
    el("project-label").textContent = pulse.coordination?.project?.name || "Shared project";
    if (state.activeSessionId && sessions.some((session) => session.id === state.activeSessionId)) {
      await loadWorkspace(true);
    } else if (sessions.length) {
      await openSession(sessions[0].id);
    } else {
      showEmptyState();
    }
    if (notify) toast("Workspace refreshed.");
  }

  async function loadPulse() {
    try {
      const [pulse, sessions] = await Promise.all([
        api(projectPath("/pulse")),
        api(projectPath("/sessions")),
      ]);
      state.pulse = pulse;
      state.sessions = sessions;
      renderPulse();
      renderSessions();
      const activeSession = sessions.find((session) => session.id === state.activeSessionId);
      if (activeSession && activeSession.updatedAt !== state.workspace?.session.updatedAt) {
        await loadWorkspace(true);
      }
    } catch (error) {
      el("pulse-updated").textContent = "reconnecting";
      if (!error.authentication) console.warn(error);
    }
  }

  function renderSessions() {
    const list = el("session-list");
    if (!state.sessions.length) {
      list.innerHTML = '<div class="muted rail-empty">No shared sessions yet.</div>';
      return;
    }
    list.innerHTML = state.sessions.map((session) => {
      const active = session.id === state.activeSessionId;
      const runs = active && state.workspace ? state.workspace.runs : [];
      const pending = runs.filter((run) => run.status === "queued" || run.status === "running").length;
      const dot = session.sandboxStatus === "error" ? "error" : session.status;
      return `<button class="session-card ${active ? "active" : ""}" data-session-id="${escapeHtml(session.id)}" type="button">
        <span class="status-dot ${escapeHtml(dot)}"></span>
        <span><strong>${escapeHtml(session.title)}</strong><small>${escapeHtml(session.branch)}</small></span>
        ${pending ? `<span class="queue-count">${pending}</span>` : ""}
      </button>`;
    }).join("");
    list.querySelectorAll("[data-session-id]").forEach((button) => {
      button.addEventListener("click", () => openSession(button.dataset.sessionId));
    });
  }

  async function openSession(sessionId) {
    if (!sessionId) return;
    if (
      state.planDirty &&
      state.workspace &&
      state.activeSessionId &&
      state.activeSessionId !== sessionId &&
      !window.confirm("Discard your unsaved plan draft and switch sessions?")
    ) {
      return;
    }
    stopEventStream();
    state.activeSessionId = sessionId;
    state.planDirty = false;
    state.pendingSharedPlan = null;
    renderSessions();
    await loadWorkspace(false);
    emptyState.hidden = true;
    sessionWorkspace.hidden = false;
    await heartbeat();
    startEventStream();
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = setInterval(heartbeat, 30_000);
  }

  async function loadWorkspace(preservePlanEdit = true) {
    if (!state.activeSessionId) return;
    const workspace = await api(projectPath(`/sessions/${state.activeSessionId}`));
    if (workspace.session.id !== state.activeSessionId) return;
    state.workspace = workspace;
    renderWorkspace(preservePlanEdit);
    renderSessions();
  }

  function renderWorkspace(preservePlanEdit) {
    const workspace = state.workspace;
    if (!workspace) return;
    const { session, participants, plan, runs, events } = workspace;
    el("session-title").textContent = session.title;
    el("session-summary").textContent = session.summary || "A shared room for this branch.";
    el("session-branch").textContent = session.branch;
    el("session-status").textContent = session.status;
    el("session-status").className = `status-chip ${session.status}`;
    el("participant-stack").innerHTML = participants.map((participant) =>
      `<span class="participant-avatar ${participant.kind} ${participant.presence}" title="${escapeHtml(participant.displayName)} · ${participant.presence}">${escapeHtml(initials(participant.displayName))}</span>`
    ).join("");
    el("plan-version-badge").textContent = `v${plan.version}`;
    el("plan-state").textContent = plan.status;
    el("plan-state").className = `status-chip ${plan.status}`;
    el("approve-plan-button").disabled = state.planDirty || plan.status === "approved" || !plan.markdown.trim();
    el("save-plan-button").disabled = !state.planDirty;
    if (!preservePlanEdit || !state.planDirty) {
      el("plan-editor").value = plan.markdown;
      state.planEditVersion = plan.version;
      state.planDirty = false;
      state.pendingSharedPlan = null;
    }
    el("plan-conflict").hidden = !state.pendingSharedPlan;
    el("plan-collaborators").textContent = plan.status === "approved"
      ? `Approved version ${plan.approvedVersion} by ${workspace.approvals.map((approval) => approval.displayName).join(", ") || "the team"}.`
      : `${participants.filter((p) => p.presence === "online").length} collaborator(s) currently connected. Stale saves are rejected instead of overwriting another edit.`;
    renderEventFeed(events);
    renderActivity(events);
    renderExecution(session, events);
    const running = runs.filter((run) => run.status === "running").length;
    const queued = runs.filter((run) => run.status === "queued").length;
    const queuedRuns = runs.filter((run) => run.status === "queued");
    const activeRun = runs.find((run) => run.status === "running") || queuedRuns.at(-1);
    el("run-queue-status").textContent = running || queued
      ? `${running} running · ${queued} queued`
      : "serialized safely in this session";
    const cancelButton = el("cancel-run-button");
    cancelButton.hidden = !activeRun;
    cancelButton.dataset.runId = activeRun?.id || "";
    cancelButton.disabled = Boolean(activeRun?.cancellationRequestedAt);
    cancelButton.textContent = activeRun?.cancellationRequestedAt
      ? "Waiting for agent to stop"
      : activeRun?.status === "running" ? "Request stop" : "Cancel queued prompt";
    const assigned = assignedAgentForSession(session);
    const clientSelect = el("prompt-client");
    clientSelect.disabled = Boolean(session.assignedAgentIdentityId);
    if (session.assignedAgentIdentityId) {
      clientSelect.innerHTML = `<option value="">${escapeHtml(assigned ? `${assigned.client} · ${assigned.name}` : "Assigned agent")}</option>`;
    } else if (clientSelect.disabled || clientSelect.options.length === 1) {
      clientSelect.innerHTML = '<option value="">Any connected agent</option><option value="Codex">Codex</option><option value="Claude Code">Claude Code</option>';
      clientSelect.disabled = false;
    }
  }

  function renderEventFeed(events) {
    const visible = events.filter((event) => [
      "chat.message", "run.queued", "run.started", "run.progress", "run.completed", "run.failed",
      "run.cancellation_requested", "plan.approved", "session.created", "sandbox.ready", "sandbox.error",
    ].includes(event.type));
    const feed = el("event-feed");
    const wasNearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    const renderedSequences = [...feed.querySelectorAll("[data-event-sequence]")]
      .map((node) => Number(node.dataset.eventSequence));
    const canAppend = renderedSequences.length > 0 &&
      renderedSequences.length <= visible.length &&
      renderedSequences.every((sequence, index) => visible[index]?.sequence === sequence);
    if (canAppend) {
      feed.insertAdjacentHTML(
        "beforeend",
        visible.slice(renderedSequences.length).map(renderFeedEvent).join(""),
      );
    } else {
      feed.innerHTML = visible.length ? visible.map(renderFeedEvent).join("") :
        '<div class="muted feed-empty">This room is quiet. Share context or ask an agent to make a plan.</div>';
    }
    if (wasNearBottom) feed.scrollTop = feed.scrollHeight;
  }

  function renderFeedEvent(event) {
    const payload = event.payload || {};
    const isRun = event.type.startsWith("run.");
    let body = payload.body || payload.prompt || eventLabel(event);
    if (event.type === "run.queued") {
      body = `${payload.prompt}\n\nQueued for ${payload.requestedClient || "the next compatible agent"}.`;
    }
    if (event.type === "run.failed" && payload.error) body += `\n${payload.error}`;
    return `<article class="feed-event ${isRun ? "run" : ""}" data-event-sequence="${Number(event.sequence)}">
      <span class="feed-avatar ${event.actorKind}">${escapeHtml(event.actorKind === "system" ? "◇" : initials(event.actorName))}</span>
      <div><div class="feed-heading"><strong>${escapeHtml(event.actorName)}</strong><time>${formatTime(event.createdAt)}</time></div>
      <div class="feed-body">${isRun ? `<span class="run-tag">${escapeHtml(event.type.replace("run.", ""))}</span>` : ""}${escapeHtml(String(body || ""))}</div></div>
    </article>`;
  }

  function renderActivity(events) {
    el("activity-timeline").innerHTML = [...events].reverse().map((event) =>
      `<div class="timeline-row"><time>${formatDateTime(event.createdAt)}</time><div><strong>${escapeHtml(eventLabel(event))}</strong><p>${escapeHtml(event.actorName)} · ${escapeHtml(summaryForEvent(event))}</p></div></div>`
    ).join("");
  }

  function renderExecution(session, events) {
    el("execution-card").hidden = false;
    const configured = state.capabilities?.sandbox?.configured;
    const running = session.sandboxStatus === "running";
    const terminalReady = running && session.terminalAvailable;
    const cleanupRequired = session.sandboxStatus === "error" && Boolean(session.sandboxId);
    const provision = el("provision-button");
    provision.disabled = !configured || running || cleanupRequired || session.sandboxStatus === "provisioning";
    provision.textContent = !configured
      ? "Connect a sandbox provider"
      : cleanupRequired ? "Clean up previous sandbox first"
      : running ? "Sandbox running"
      : session.sandboxStatus === "provisioning" ? "Provisioning…"
      : "Provision cloud sandbox";
    const stop = el("stop-sandbox-button");
    stop.hidden = !running && !cleanupRequired;
    stop.disabled = !running && !cleanupRequired;
    stop.textContent = cleanupRequired ? "Clean up sandbox" : "Stop sandbox";
    el("command-input").disabled = !terminalReady;
    el("command-input").placeholder = terminalReady
      ? "bun test"
      : running ? "This sandbox did not expose a terminal"
      : "Start a sandbox to run commands";
    const outputEvents = events.filter((event) => event.type === "terminal.command" || event.type === "terminal.output");
    el("terminal-output").innerHTML = outputEvents.length ? outputEvents.map((event) => {
      if (event.type === "terminal.command") return `<span class="terminal-command">$ ${escapeHtml(event.payload.command || "")}</span>\n`;
      const stdout = escapeHtml(event.payload.stdout || "");
      const stderr = escapeHtml(event.payload.stderr || "");
      return `${stdout}${stderr ? `<span class="terminal-error">${stderr}</span>` : ""}\n`;
    }).join("") : '<span class="terminal-muted">Sandbox output will appear here.</span>';
    const previewUrl = safePreviewUrl(session.previewUrl);
    el("preview-frame").hidden = !previewUrl;
    el("preview-placeholder").hidden = Boolean(previewUrl);
    if (previewUrl && el("preview-frame").src !== previewUrl) {
      el("preview-frame").src = previewUrl;
    } else if (!previewUrl && el("preview-frame").getAttribute("src") !== "about:blank") {
      el("preview-frame").src = "about:blank";
    }
  }

  function renderPulse() {
    const pulse = state.pulse;
    if (!pulse) return;
    el("pulse-updated").textContent = "live";
    el("pulse-stats").innerHTML = [
      [pulse.activeSessionCount, "active sessions"],
      [pulse.onlineParticipantCount, "people online"],
      [pulse.runningRunCount, "agents running"],
      [pulse.queuedRunCount, "prompts queued"],
    ].map(([value, label]) => `<div class="pulse-stat"><strong>${value}</strong><span>${label}</span></div>`).join("");
    const conflicts = pulse.coordination?.openConflicts || [];
    const blockedTasks = (pulse.coordination?.tasks || []).filter((task) => task.status === "blocked");
    el("pulse-alerts").innerHTML = [
      ...conflicts.map((conflict) => `<div class="pulse-alert"><span>!</span><span>Resource overlap: ${escapeHtml((conflict.resources || []).join(", "))}</span></div>`),
      ...blockedTasks.map((task) => `<div class="pulse-alert"><span>!</span><span>${escapeHtml(task.title)} is blocked.</span></div>`),
    ].join("");
    el("pulse-activity").innerHTML = [...(pulse.recentEvents || [])].slice(-7).reverse().map((event) =>
      `<div class="pulse-event"><span></span><span><strong>${escapeHtml(event.actorName)}</strong> ${escapeHtml(eventLabel(event).toLowerCase())}<br><span class="muted">${formatTime(event.createdAt)}</span></span></div>`
    ).join("") || '<div class="muted pulse-empty">Activity appears here as your team works.</div>';
  }

  function renderProvider() {
    const capabilities = state.capabilities?.sandbox;
    const chip = el("sandbox-provider");
    if (capabilities?.configured) {
      chip.className = "provider-chip ready";
      chip.innerHTML = `<span></span>${escapeHtml(capabilities.provider)} · ${escapeHtml(capabilities.isolation)}`;
    } else {
      chip.className = "provider-chip";
      chip.innerHTML = "<span></span> Sandbox provider not configured";
    }
  }

  function showEmptyState() {
    state.activeSessionId = null;
    state.workspace = null;
    stopEventStream();
    clearPreview();
    emptyState.hidden = false;
    sessionWorkspace.hidden = true;
    el("execution-card").hidden = true;
    renderSessions();
  }

  function openNewSession() {
    populateSessionAgents();
    sessionDialog.showModal();
    setTimeout(() => el("new-session-title").focus(), 0);
  }

  function populateSessionAgents() {
    const agents = (state.pulse?.coordination?.agents || []).filter((agent) => agent.status !== "offline");
    const select = el("new-session-agent");
    select.innerHTML = [
      '<option value="">Cloud-only / connect an agent later</option>',
      ...agents.map((agent) =>
        `<option value="${escapeHtml(agent.id)}">${escapeHtml(agent.client)} · ${escapeHtml(agent.name)} · ${escapeHtml(agent.branch)}</option>`
      ),
    ].join("");
    if (agents.length) select.value = agents[0].id;
    selectSessionAgent();
  }

  function selectSessionAgent() {
    const selected = (state.pulse?.coordination?.agents || []).find(
      (agent) => agent.id === el("new-session-agent").value,
    );
    const branch = el("new-session-branch");
    branch.readOnly = Boolean(selected);
    branch.value = selected?.branch || "";
    branch.placeholder = selected ? selected.branch : "ace/checkout-redesign";
  }

  async function createSession(event) {
    event.preventDefault();
    if (event.submitter?.value === "cancel") {
      sessionDialog.close();
      return;
    }
    const title = el("new-session-title").value.trim();
    const summary = el("new-session-summary").value.trim();
    const branch = el("new-session-branch").value.trim();
    const selectedAgent = (state.pulse?.coordination?.agents || []).find(
      (agent) => agent.id === el("new-session-agent").value,
    );
    try {
      const session = await api(projectPath("/sessions"), {
        method: "POST",
        body: {
          title,
          summary,
          ...(branch ? { branch } : {}),
          ...(selectedAgent?.baseCommit ? { baseCommit: selectedAgent.baseCommit } : {}),
          ...(selectedAgent?.identityId
            ? { assignedAgentIdentityId: selectedAgent.identityId }
            : {}),
          actor: actor(),
        },
      });
      sessionDialog.close();
      el("new-session-form").reset();
      state.sessions.unshift(session);
      await openSession(session.id);
      await loadPulse();
      toast("Shared session created.");
    } catch (error) { toast(error.message, true); }
  }

  async function heartbeat() {
    if (!state.activeSessionId) return;
    try {
      await api(projectPath(`/sessions/${state.activeSessionId}/participants`), {
        method: "POST",
        body: { actor: actor(), role: "editor", presence: "online" },
      });
    } catch (error) { if (!error.authentication) console.warn(error); }
  }

  async function postChat(event) {
    event.preventDefault();
    const input = el("chat-input");
    const body = input.value.trim();
    if (!body || !state.activeSessionId) return;
    input.value = "";
    try {
      await api(projectPath(`/sessions/${state.activeSessionId}/messages`), {
        method: "POST", body: { actor: actor(), body },
      });
      scheduleWorkspaceRefresh();
    } catch (error) { input.value = body; toast(error.message, true); }
  }

  async function queuePrompt(event) {
    event.preventDefault();
    const input = el("prompt-input");
    const prompt = input.value.trim();
    if (!prompt || !state.activeSessionId) return;
    const intent = el("prompt-intent").value;
    const requestedClient = el("prompt-client").value;
    try {
      await api(projectPath(`/sessions/${state.activeSessionId}/runs`), {
        method: "POST",
        body: {
          actor: actor(), prompt, intent,
          ...(state.workspace.session.assignedAgentIdentityId
            ? { requestedAgentIdentityId: state.workspace.session.assignedAgentIdentityId }
            : requestedClient ? { requestedClient } : {}),
        },
      });
      input.value = "";
      scheduleWorkspaceRefresh();
      toast("Prompt added to the shared queue.");
    } catch (error) { toast(error.message, true); }
  }

  async function cancelActiveRun() {
    const runId = el("cancel-run-button").dataset.runId;
    if (!runId) return;
    try {
      const run = await api(projectPath(`/runs/${runId}/cancel`), {
        method: "POST",
        body: { actor: actor() },
      });
      await loadPulse();
      toast(run.status === "running"
        ? "Stop requested. The writer slot stays held until the agent acknowledges or its lease expires."
        : "Queued prompt cancelled.");
    } catch (error) { toast(error.message, true); }
  }

  async function savePlan() {
    if (!state.activeSessionId || !state.planDirty) return;
    try {
      const plan = await api(projectPath(`/sessions/${state.activeSessionId}/plan`), {
        method: "PUT",
        body: { actor: actor(), markdown: el("plan-editor").value, expectedVersion: state.planEditVersion },
      });
      state.workspace.plan = plan;
      state.planDirty = false;
      state.planEditVersion = plan.version;
      state.pendingSharedPlan = null;
      renderWorkspace(false);
      toast(`Plan version ${plan.version} saved.`);
    } catch (error) {
      if (error.code === "conflict" && error.details?.current) {
        state.workspace.plan = error.details.current;
        state.pendingSharedPlan = error.details.current;
        state.planDirty = true;
        renderWorkspace(true);
        toast("A teammate saved first. Your unsaved draft is preserved.", true);
      } else toast(error.message, true);
    }
  }

  async function copyPlanDraft() {
    try {
      await navigator.clipboard.writeText(el("plan-editor").value);
      toast("Your draft was copied.");
    } catch {
      el("plan-editor").select();
      toast("Your draft is selected. Copy it before loading the shared version.");
    }
  }

  function loadSharedPlan() {
    const shared = state.pendingSharedPlan;
    if (!shared) return;
    el("plan-editor").value = shared.markdown;
    state.planEditVersion = shared.version;
    state.planDirty = false;
    state.pendingSharedPlan = null;
    renderWorkspace(false);
    toast(`Shared plan version ${shared.version} loaded.`);
  }

  async function approvePlan() {
    if (!state.activeSessionId || state.planDirty) return;
    try {
      const result = await api(projectPath(`/sessions/${state.activeSessionId}/plan/approve`), {
        method: "POST", body: { actor: actor(), expectedVersion: state.workspace.plan.version },
      });
      state.workspace.plan = result.plan;
      state.workspace.approvals = [...state.workspace.approvals, result.approval];
      renderWorkspace(false);
      toast("Plan approved. Implementation prompts are now enabled.");
    } catch (error) { toast(error.message, true); }
  }

  async function provisionSandbox() {
    if (!state.activeSessionId) return;
    const button = el("provision-button");
    button.disabled = true;
    button.textContent = "Provisioning…";
    try {
      await api(projectPath(`/sessions/${state.activeSessionId}/sandbox/provision`), {
        method: "POST", body: { actor: actor() },
      });
      await loadWorkspace(true);
      toast("Cloud sandbox is ready.");
    } catch (error) { toast(error.message, true); renderWorkspace(true); }
  }

  async function stopSandbox() {
    if (!state.activeSessionId) return;
    const button = el("stop-sandbox-button");
    button.disabled = true;
    button.textContent = "Stopping…";
    try {
      await api(projectPath(`/sessions/${state.activeSessionId}/sandbox/stop`), {
        method: "POST", body: { actor: actor() },
      });
      await loadWorkspace(true);
      toast("Cloud sandbox stopped.");
    } catch (error) {
      toast(error.message, true);
      await loadWorkspace(true).catch(() => undefined);
    } finally {
      const current = state.workspace?.session;
      button.textContent = current?.sandboxStatus === "error" && current?.sandboxId
        ? "Clean up sandbox"
        : "Stop sandbox";
    }
  }

  async function executeCommand(event) {
    event.preventDefault();
    const input = el("command-input");
    const command = input.value.trim();
    if (!command || !state.activeSessionId) return;
    input.value = "";
    try {
      await api(projectPath(`/sessions/${state.activeSessionId}/commands`), {
        method: "POST", body: { actor: actor(), command, cwd: ".", timeoutMs: 120000 },
      });
      await loadWorkspace(true);
    } catch (error) { input.value = command; toast(error.message, true); }
  }

  function startEventStream() {
    stopEventStream();
    if (!state.activeSessionId) return;
    const controller = new AbortController();
    state.eventAbort = controller;
    const sessionId = state.activeSessionId;
    const lastSequence = Math.max(0, ...(state.workspace?.events || []).map((event) => event.sequence));
    void consumeEventStream(projectPath(`/sessions/${sessionId}/events?after=${lastSequence}`), controller.signal)
      .then(() => {
        if (!controller.signal.aborted && state.activeSessionId === sessionId) {
          setTimeout(() => {
            if (state.activeSessionId === sessionId) startEventStream();
          }, 1500);
        }
      })
      .catch((error) => {
        if (error.name !== "AbortError" && state.activeSessionId === sessionId) {
          el("pulse-updated").textContent = "reconnecting";
          setTimeout(() => {
            if (state.activeSessionId === sessionId) startEventStream();
          }, 1500);
        }
      });
  }

  async function consumeEventStream(path, signal) {
    const response = await fetch(path, { credentials: "same-origin", signal, headers: { accept: "text/event-stream" } });
    if (!response.ok || !response.body) {
      const payload = await parseResponse(response);
      throw apiError(payload, response.status);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const data = block.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
        if (!data) continue;
        try { JSON.parse(data); scheduleWorkspaceRefresh(); } catch {}
      }
    }
  }

  function scheduleWorkspaceRefresh() {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(async () => {
      try { await loadPulse(); } catch (error) { console.warn(error); }
    }, 180);
  }

  function stopEventStream() {
    if (state.eventAbort) state.eventAbort.abort();
    state.eventAbort = null;
  }

  function stopLiveUpdates() {
    stopEventStream();
    clearInterval(state.pulseTimer);
    clearInterval(state.heartbeatTimer);
    clearTimeout(state.refreshTimer);
  }

  function clearPreview() {
    const frame = el("preview-frame");
    if (frame) {
      frame.src = "about:blank";
      frame.hidden = true;
    }
    const placeholder = el("preview-placeholder");
    if (placeholder) placeholder.hidden = false;
  }

  function canDiscardPlanDraft(message) {
    return !state.planDirty || window.confirm(message);
  }

  function discardPlanDraft() {
    state.planDirty = false;
    state.planEditVersion = 0;
    state.pendingSharedPlan = null;
    const editor = el("plan-editor");
    if (editor) editor.value = "";
  }

  function selectTab(name) {
    document.querySelectorAll(".workspace-tabs .tab").forEach((button) => button.classList.toggle("active", button.dataset.tab === name));
    ["conversation", "plan", "activity"].forEach((tab) => { el(`${tab}-panel`).hidden = tab !== name; });
  }

  function selectExecutionTab(name) {
    document.querySelectorAll("[data-execution-tab]").forEach((button) => button.classList.toggle("active", button.dataset.executionTab === name));
    el("terminal-view").hidden = name !== "terminal";
    el("preview-view").hidden = name !== "preview";
  }

  async function api(path, options = {}, ignoreAuthentication = false) {
    const method = options.method || "GET";
    const headers = { accept: "application/json", ...(options.headers || {}) };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      const csrf = cookie("ace_csrf");
      if (csrf) headers["x-ace-csrf"] = csrf;
    }
    const response = await fetch(path, {
      method, headers, credentials: "same-origin",
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const payload = await parseResponse(response);
    if (!response.ok) {
      const error = apiError(payload, response.status);
      if (response.status === 401 && !ignoreAuthentication) {
        error.authentication = true;
        showLogin();
      }
      throw error;
    }
    return payload.data;
  }

  function projectPath(suffix) {
    return `/api/v1/projects/${encodeURIComponent(state.projectId)}/ace${suffix}`;
  }

  function actor() { return { id: state.actorId, name: state.actorName, kind: "human" }; }

  async function parseResponse(response) {
    const text = await response.text();
    if (!text) return {};
    try { return JSON.parse(text); } catch { return { error: { message: text } }; }
  }

  function apiError(payload, status) {
    const error = new Error(payload?.error?.message || `Request failed (${status}).`);
    error.code = payload?.error?.code;
    error.details = payload?.error?.details;
    error.status = status;
    return error;
  }

  function cookie(name) {
    const prefix = `${name}=`;
    const part = document.cookie.split(";").map((value) => value.trim()).find((value) => value.startsWith(prefix));
    return part ? part.slice(prefix.length) : "";
  }

  function eventLabel(event) {
    return ({
      "session.created": "Session created", "session.status": "Session status changed",
      "participant.joined": "Participant joined", "participant.presence": "Presence updated",
      "chat.message": "Shared a team note", "plan.updated": "Plan version saved",
      "plan.approved": "Plan approved", "run.queued": "Agent prompt queued",
      "run.started": "Agent started", "run.progress": "Agent progress",
      "run.completed": "Agent finished", "run.failed": "Agent run failed",
      "run.cancellation_requested": "Agent stop requested",
      "run.cancelled": "Queued prompt cancelled", "sandbox.provisioning": "Sandbox provisioning",
      "sandbox.ready": "Sandbox ready", "sandbox.stopped": "Sandbox stopped",
      "sandbox.error": "Sandbox error", "terminal.command": "Terminal command",
      "terminal.output": "Terminal output", "system.note": "System note",
    })[event.type] || event.type;
  }

  function summaryForEvent(event) {
    const payload = event.payload || {};
    return String(payload.body || payload.prompt || payload.command || payload.status || payload.error || "Shared state updated.").slice(0, 180);
  }

  function safePreviewUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && url.origin !== location.origin
        ? url.href
        : null;
    } catch { return null; }
  }

  function assignedAgentForSession(session) {
    return (state.pulse?.coordination?.agents || []).find(
      (agent) => agent.identityId === session.assignedAgentIdentityId && agent.branch === session.branch,
    );
  }

  function randomId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
    else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function initials(value) { return String(value || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase(); }
  function formatTime(value) { return new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" }).format(new Date(value)); }
  function formatDateTime(value) { return new Intl.DateTimeFormat([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value)); }
  function escapeHtml(value) { return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]); }

  let toastTimer;
  function toast(message, isError = false) {
    const node = el("toast");
    node.textContent = message;
    node.className = `toast show${isError ? " error" : ""}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.className = "toast"; }, 4_500);
  }
})();
