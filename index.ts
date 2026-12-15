import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { classifyPane, type ClaudePaneStatus, type PaneClassification } from "./classifier";
import {
  automaticCloseBlockReason,
  explicitCloseBlockReason,
  legacyCleanupBlockReason,
  settledAtFromSignal,
  type SessionLifecycleInput,
} from "./lifecycle";
import {
  globalMaxSessionsFromSettings,
  globalSpawnLimitReason,
  MANAGED_SESSIONS_FORMAT,
  managedSessionsFromList,
  maxSessionsFromSettings,
  spawnLimitReason,
} from "./limits";
import { trustKeys } from "./trust";

const TRUST_WINDOW_MS = 30_000;

const POLL_MS = 5_000;
const STABLE_POLLS = 2;
const AUTO_CLOSE_MS = 30 * 60_000;
const LEGACY_MIN_IDLE_MS = 10 * 60_000;
const ENTRY_TYPE = "claude-supervisor-state";
const CLOSE_ENTRY_TYPE = "claude-supervisor-closed";
const STATUS_KEY = "claude-supervisor";
const WIDGET_KEY = "claude-supervisor";
const SETTLED_OPTION = "@claude_agent_settled";
const MANAGED_OPTION = "@claude_supervisor_managed";
const OWNER_OPTION = "@claude_supervisor_owner";
const CREATED_OPTION = "@claude_supervisor_created_at";

type WatchedSession = {
  name: string;
  status: ClaudePaneStatus;
  classification?: PaneClassification;
  lastNotified?: string;
  stableFingerprint?: string;
  stableCount: number;
  pendingWake: boolean;
  lastSettledSignal?: string;
  latestSettledSignal?: string;
  settledAt?: number;
  attached: boolean;
  managed: boolean;
  owner?: string;
  autoCloseAt?: number;
  lastAutoCloseAttempt?: number;
  updatedAt?: number;
};

type SessionMetadata = {
  attached: boolean;
  managed: boolean;
  owner?: string;
  createdAt?: number;
  activityAt?: number;
};

type InspectedSession = SessionLifecycleInput & {
  text: string;
};

type CloseResult = {
  session: string;
  message: string;
  excerpt: string;
};

const createWatched = (name: string): WatchedSession => ({
  name,
  status: "missing",
  stableCount: 0,
  pendingWake: false,
  attached: false,
  managed: false,
});

export default function claudeSupervisor(pi: ExtensionAPI) {
  const watched = new Map<string, WatchedSession>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let context: ExtensionContext | undefined;
  let supervisorTmuxSession: string | undefined;

  const tmux = (args: string[], timeout = 8_000) => pi.exec("tmux", args, { timeout });

  async function listSessions(): Promise<string[]> {
    const result = await tmux(["list-sessions", "-F", "#{session_name}"], 5_000);
    if (result.code !== 0) return [];
    return result.stdout.split("\n").map((value) => value.trim()).filter(Boolean);
  }

  function defaultSession(requested?: string): string {
    if (requested) requested = requested.trim();
    if (requested) return requested;
    if (watched.size === 1) return [...watched.keys()][0]!;
    if (watched.size === 0) throw new Error("No Claude tmux session is supervised");
    throw new Error(`Multiple sessions are supervised; specify one of: ${[...watched.keys()].join(", ")}`);
  }

  function renderStatus(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (watched.size === 0) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }

    const values = [...watched.values()];
    const attention = values.filter((item) => item.status === "permission" || item.status === "idle" || item.status === "missing").length;
    const active = values.filter((item) => item.status === "active").length;
    const color = attention > 0 ? "warning" : "accent";
    ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg(color, `● Claude ${active} active · ${attention} waiting · ${values.length} total`));
    ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => {
      const lines = [theme.fg("accent", theme.bold("Claude supervisors")) + theme.fg("dim", ` · ${values.length} tmux sessions`)];
      for (const item of values.sort((a, b) => a.name.localeCompare(b.name))) {
        const failure = item.classification?.unresolvedFailure;
        const itemColor = failure ? "error" : item.status === "active" ? "accent" : item.status === "permission" ? "warning" : item.status === "idle" ? "success" : "error";
        const symbol = failure ? "!" : item.status === "active" ? "●" : item.status === "permission" ? "!" : item.status === "idle" ? "◆" : "×";
        const age = item.updatedAt ? `${Math.max(0, Math.floor((Date.now() - item.updatedAt) / 1000))}s` : "waiting";
        const lifecycle = failure
          ? " · preserved: failure"
          : item.autoCloseAt
            ? ` · closes in ${Math.max(0, Math.ceil((item.autoCloseAt - Date.now()) / 60_000))}m`
            : "";
        lines.push(theme.fg(itemColor, `${symbol} ${item.name}`) + theme.fg("dim", ` · ${item.status} · ${age}${lifecycle}`));
      }
      lines.push(theme.fg("dim", "Autonomous supervision enabled · /claude-supervise status"));
      return new Text(lines.join("\n"), 0, 0);
    });
  }

  function persist() {
    pi.appendEntry(ENTRY_TYPE, { sessions: [...watched.keys()] });
  }

  function wakeSupervisor(
    ctx: ExtensionContext,
    item: WatchedSession,
    classification: PaneClassification,
    notificationKey = classification.fingerprint,
    stateLabel: string = classification.status,
  ): boolean {
    if (item.pendingWake || notificationKey === item.lastNotified) return false;
    item.pendingWake = true;
    item.lastNotified = notificationKey;
    const safety = classification.dangerous
      ? "STOP: this appears to be an explicit destructive/deployment/security permission request. Obtain explicit user approval before sending anything to the supervised Claude."
      : "Supervise autonomously: inspect the relevant repository and the supervised Claude pane as needed, answer routine questions, send the appropriate response or next checkpoint through claude_supervisor, and continue managing until validated completion.";
    const message = `[Claude Supervisor event]\nSession: ${item.name}\nState: ${stateLabel}${classification.question ? " (question or decision likely)" : ""}\n\n${safety}\n\nRecent Claude pane:\n---\n${classification.excerpt}\n---`;
    if (ctx.isIdle()) pi.sendUserMessage(message);
    else pi.sendUserMessage(message, { deliverAs: "followUp" });
    return true;
  }

  async function readSessionMetadata(session: string): Promise<SessionMetadata> {
    const result = await tmux([
      "display-message",
      "-p",
      "-t",
      session,
      `#{session_attached}\t#{${MANAGED_OPTION}}\t#{${OWNER_OPTION}}\t#{${CREATED_OPTION}}\t#{session_activity}`,
    ], 4_000);
    if (result.code !== 0) return { attached: false, managed: false };
    const [attached = "0", managed = "", owner = "", createdAt = "", activityAt = ""] = result.stdout.trim().split("\t");
    const created = Number(createdAt);
    const activity = Number(activityAt);
    return {
      attached: Number(attached) > 0,
      managed: managed === "1",
      owner: owner || undefined,
      createdAt: Number.isFinite(created) && created > 0 ? created : undefined,
      activityAt: Number.isFinite(activity) && activity > 0 ? activity * 1000 : undefined,
    };
  }

  async function currentTmuxSession(): Promise<string | undefined> {
    const pane = process.env.TMUX_PANE;
    if (!pane) return undefined;
    const result = await tmux(["display-message", "-p", "-t", pane, "#{session_name}"], 4_000);
    const name = result.code === 0 ? result.stdout.trim() : "";
    return name || undefined;
  }

  async function readSettledSignal(session: string): Promise<string | undefined> {
    const panes = await tmux(["list-panes", "-t", session, "-F", "#{pane_id}\t#{pane_active}"], 4_000);
    if (panes.code !== 0) return undefined;
    const rows = panes.stdout.split("\n").map((row) => row.trim()).filter(Boolean);
    const active = rows.find((row) => row.endsWith("\t1")) ?? rows[0];
    const pane = active?.split("\t")[0];
    if (!pane) return undefined;
    const result = await tmux(["show-options", "-p", "-t", pane, "-v", SETTLED_OPTION], 4_000);
    const value = result.code === 0 ? result.stdout.trim() : "";
    return value || undefined;
  }

  async function inspectSession(session: string): Promise<InspectedSession> {
    const exists = await tmux(["has-session", "-t", session], 4_000);
    if (exists.code !== 0) {
      return {
        name: session,
        attached: false,
        managed: false,
        classification: classifyPane("", false),
        text: "tmux session does not exist",
      };
    }
    const [capture, metadata, settledSignal] = await Promise.all([
      tmux(["capture-pane", "-p", "-t", session, "-S", "-220"], 7_000),
      readSessionMetadata(session),
      readSettledSignal(session),
    ]);
    const text = capture.stdout.slice(-20_000);
    return {
      name: session,
      ...metadata,
      // Managed sessions publish a precise Claude Stop hook signal. For legacy
      // sessions, tmux's last-activity time is a conservative idle-age fallback.
      settledSignal: settledSignal ?? (!metadata.managed && metadata.activityAt ? `${metadata.activityAt}:tmux-activity` : undefined),
      classification: classifyPane(capture.stdout),
      text,
    };
  }

  function watchedLifecycle(item: WatchedSession): SessionLifecycleInput {
    return {
      name: item.name,
      attached: item.attached,
      managed: item.managed,
      owner: item.owner,
      settledSignal: item.latestSettledSignal,
      classification: item.classification ?? classifyPane("", item.status !== "missing"),
    };
  }

  async function terminateSession(session: string, classification: PaneClassification, reason: "validated" | "automatic" | "legacy cleanup"): Promise<CloseResult> {
    const killed = await tmux(["kill-session", "-t", session], 7_000);
    if (killed.code !== 0) throw new Error(killed.stderr || `tmux kill-session failed for ${session}`);
    const verification = await tmux(["has-session", "-t", session], 4_000);
    if (verification.code === 0) throw new Error(`tmux session still exists after close: ${session}`);
    watched.delete(session);
    persist();
    if (watched.size === 0) stopTimer();
    const excerpt = classification.excerpt.slice(-4_000);
    pi.appendEntry(CLOSE_ENTRY_TYPE, { session, reason, closedAt: Date.now(), excerpt });
    return { session, message: `Closed completed Claude tmux session '${session}' (${reason}).`, excerpt };
  }

  async function closeManagedSession(session: string, ctx: ExtensionContext, reason: "validated" | "automatic"): Promise<CloseResult> {
    const inspected = await inspectSession(session);
    if (inspected.classification.status === "missing") throw new Error(`tmux session does not exist: ${session}`);
    const blocked = explicitCloseBlockReason(inspected, ctx.sessionManager.getSessionId(), await currentTmuxSession());
    if (blocked) throw new Error(`Refusing to close ${session}: ${blocked}.`);
    return terminateSession(session, inspected.classification, reason);
  }

  async function closeLegacySession(session: string, currentSession: string | undefined): Promise<CloseResult> {
    const inspected = await inspectSession(session);
    const blocked = legacyCleanupBlockReason(inspected, Date.now(), LEGACY_MIN_IDLE_MS, currentSession);
    if (blocked) throw new Error(`Refusing to close legacy session ${session}: ${blocked}.`);
    return terminateSession(session, inspected.classification, "legacy cleanup");
  }

  async function mapWithConcurrency<T, R>(values: T[], concurrency: number, mapper: (value: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(values.length);
    let index = 0;
    const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (index < values.length) {
        const current = index++;
        results[current] = await mapper(values[current]!);
      }
    });
    await Promise.all(workers);
    return results;
  }

  async function inspectLegacyCleanup(): Promise<{ candidates: InspectedSession[]; protectedSessions: Array<{ session: InspectedSession; reason: string }> }> {
    const sessions = await listSessions();
    const currentSession = await currentTmuxSession();
    const inspected = await mapWithConcurrency(sessions, 8, inspectSession);
    const candidates: InspectedSession[] = [];
    const protectedSessions: Array<{ session: InspectedSession; reason: string }> = [];
    const now = Date.now();
    for (const session of inspected) {
      const reason = legacyCleanupBlockReason(session, now, LEGACY_MIN_IDLE_MS, currentSession);
      if (reason) protectedSessions.push({ session, reason });
      else candidates.push(session);
    }
    return { candidates, protectedSessions };
  }

  function formatCleanupPreview(preview: { candidates: InspectedSession[]; protectedSessions: Array<{ session: InspectedSession; reason: string }> }): string {
    const eligible = preview.candidates.map((item) => item.name).sort();
    const reasonCounts = new Map<string, number>();
    for (const item of preview.protectedSessions) reasonCounts.set(item.reason, (reasonCounts.get(item.reason) ?? 0) + 1);
    const protectedSummary = [...reasonCounts.entries()].sort((a, b) => b[1] - a[1]).map(([reason, count]) => `${count} · ${reason}`);
    return [
      `Eligible legacy sessions (${eligible.length}):`,
      eligible.length ? eligible.join("\n") : "none",
      "",
      `Preserved sessions (${preview.protectedSessions.length}):`,
      protectedSummary.length ? protectedSummary.join("\n") : "none",
    ].join("\n");
  }

  async function cleanupLegacySessions(ctx: ExtensionContext): Promise<string> {
    const preview = await inspectLegacyCleanup();
    const text = formatCleanupPreview(preview);
    if (preview.candidates.length === 0) return text;
    if (!ctx.hasUI) return `${text}\n\nCleanup was not run because interactive confirmation is unavailable.`;
    const names = preview.candidates.map((item) => item.name).sort();
    const reviewed = await ctx.ui.editor(
      "Legacy cleanup preview — submit to continue or Esc to cancel",
      `${text}\n\nReview only. Editing this text does not change the candidate set.`,
    );
    if (reviewed === undefined) return `Cleanup cancelled during preview; no sessions were closed (${names.length} eligible, ${preview.protectedSessions.length} preserved).`;
    const approved = await ctx.ui.confirm(
      `Close ${names.length} completed legacy Claude sessions?`,
      "The exact candidate list was shown in the preview. Every session will be rechecked before closing. This cannot be undone.",
    );
    if (!approved) return `Cleanup cancelled; no sessions were closed (${names.length} eligible, ${preview.protectedSessions.length} preserved).`;

    const currentSession = await currentTmuxSession();
    const results: CloseResult[] = [];
    const errors: string[] = [];
    for (const name of names) {
      try {
        results.push(await closeLegacySession(name, currentSession));
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return `Closed ${results.length} legacy Claude sessions.${errors.length ? `\nPreserved or failed during recheck (${errors.length}):\n${errors.join("\n")}` : ""}`;
  }

  async function pollOne(item: WatchedSession, ctx: ExtensionContext) {
    const exists = await tmux(["has-session", "-t", item.name], 4_000);
    let raw = "";
    let metadata: SessionMetadata = { attached: false, managed: false };
    let settledSignal: string | undefined;
    if (exists.code === 0) {
      const [capture, sessionMetadata, signal] = await Promise.all([
        tmux(["capture-pane", "-p", "-t", item.name, "-S", "-220"], 7_000),
        readSessionMetadata(item.name),
        readSettledSignal(item.name),
      ]);
      raw = capture.stdout;
      metadata = sessionMetadata;
      settledSignal = signal;
    }
    const classification = classifyPane(raw, exists.code === 0);
    item.status = classification.status;
    item.classification = classification;
    item.attached = metadata.attached;
    item.managed = metadata.managed;
    item.owner = metadata.owner;
    item.latestSettledSignal = settledSignal;
    item.settledAt = settledAtFromSignal(settledSignal);
    item.updatedAt = Date.now();

    if (classification.status === "active") {
      item.stableCount = 0;
      item.stableFingerprint = undefined;
    } else if (classification.fingerprint === item.stableFingerprint) {
      item.stableCount++;
    } else {
      item.stableFingerprint = classification.fingerprint;
      item.stableCount = 1;
    }

    item.autoCloseAt = undefined;
    if (item.settledAt) {
      const closeAt = item.settledAt + AUTO_CLOSE_MS;
      const eligibleAtDeadline = automaticCloseBlockReason(
        watchedLifecycle(item),
        ctx.sessionManager.getSessionId(),
        closeAt,
        AUTO_CLOSE_MS,
        supervisorTmuxSession,
      );
      if (!eligibleAtDeadline) item.autoCloseAt = closeAt;
    }

    const now = Date.now();
    if (item.autoCloseAt && now >= item.autoCloseAt && (!item.lastAutoCloseAttempt || now - item.lastAutoCloseAttempt >= 5 * 60_000)) {
      item.lastAutoCloseAttempt = now;
      try {
        const result = await closeManagedSession(item.name, ctx, "automatic");
        if (ctx.hasUI) ctx.ui.notify(result.message, "info");
        return;
      } catch (error) {
        if (ctx.hasUI) ctx.ui.notify(`Claude supervisor preserved ${item.name}: ${error instanceof Error ? error.message : String(error)}`, "warning");
      }
    }

    // Managed Claude sessions publish a durable pane option from a Stop hook,
    // so completion is not dependent solely on terminal spinner detection.
    if (settledSignal && settledSignal !== item.lastSettledSignal) {
      const queued = wakeSupervisor(ctx, item, classification, `settled:${settledSignal}`, "Claude stopped");
      if (queued) item.lastSettledSignal = settledSignal;
    }

    if ((classification.status === "idle" || classification.status === "permission" || classification.status === "missing") && item.stableCount >= STABLE_POLLS) {
      wakeSupervisor(ctx, item, classification);
    }
  }

  async function poll() {
    if (polling || watched.size === 0 || !context) return;
    polling = true;
    try {
      await Promise.all([...watched.values()].map((item) => pollOne(item, context!)));
      renderStatus(context);
    } catch (error) {
      if (context.hasUI) context.ui.notify(`Claude supervisor poll failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      polling = false;
    }
  }

  function stopTimer() {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  function startTimer() {
    stopTimer();
    if (watched.size === 0) return;
    timer = setInterval(() => void poll(), POLL_MS);
    timer.unref?.();
    void poll();
  }

  async function start(session: string, ctx: ExtensionContext): Promise<string> {
    const sessions = await listSessions();
    if (!sessions.includes(session)) throw new Error(`tmux session not found: ${session}. Available: ${sessions.join(", ") || "none"}`);
    if (!watched.has(session)) watched.set(session, createWatched(session));
    context = ctx;
    persist();
    startTimer();
    renderStatus(ctx);
    return `Supervising ${session}; ${watched.size} session${watched.size === 1 ? "" : "s"} monitored every ${POLL_MS / 1000}s.`;
  }

  function stop(session: string | undefined, ctx: ExtensionContext): string {
    if (session) watched.delete(session);
    else watched.clear();
    persist();
    startTimer();
    renderStatus(ctx);
    return session ? `Stopped supervision of ${session}.` : "Stopped all Claude supervision.";
  }

  async function capture(session?: string): Promise<{ session: string; classification: PaneClassification; text: string }> {
    const target = defaultSession(session);
    const exists = await tmux(["has-session", "-t", target], 4_000);
    if (exists.code !== 0) return { session: target, classification: classifyPane("", false), text: "tmux session does not exist" };
    const result = await tmux(["capture-pane", "-p", "-t", target, "-S", "-220"], 7_000);
    return { session: target, classification: classifyPane(result.stdout), text: result.stdout.slice(-20_000) };
  }

  async function send(
    session: string | undefined,
    text: string,
    confirmSensitive?: (session: string, excerpt: string, message: string) => Promise<boolean>,
  ): Promise<string> {
    const target = defaultSession(session);
    const message = text.trim();
    if (!message) throw new Error("Cannot send an empty message");
    const inspected = await inspectSession(target);
    if (inspected.classification.status === "missing") throw new Error(`tmux session does not exist: ${target}`);
    if (inspected.classification.dangerous) {
      if (!confirmSensitive || !(await confirmSensitive(target, inspected.classification.excerpt, message))) {
        throw new Error(`Refusing to send to ${target}: explicit user approval is required for this sensitive permission prompt.`);
      }
    }

    const dir = await mkdtemp(join(tmpdir(), "claude-supervisor-"));
    const file = join(dir, "message.txt");
    try {
      // A previous Stop marker must not make newly queued work eligible for
      // automatic close before Claude renders its active indicator.
      await tmux(["set-option", "-p", "-u", "-t", target, SETTLED_OPTION], 4_000);
      await writeFile(file, message, { mode: 0o600 });
      const loaded = await tmux(["load-buffer", file]);
      if (loaded.code !== 0) throw new Error(loaded.stderr || "tmux load-buffer failed");
      const pasted = await tmux(["paste-buffer", "-d", "-t", target]);
      if (pasted.code !== 0) throw new Error(pasted.stderr || "tmux paste-buffer failed");
      await new Promise((resolve) => setTimeout(resolve, 150));
      const submitted = await tmux(["send-keys", "-t", target, "Enter"]);
      if (submitted.code !== 0) throw new Error(submitted.stderr || "tmux send-keys failed");
      const item = watched.get(target);
      if (item) {
        item.pendingWake = false;
        item.stableCount = 0;
        item.latestSettledSignal = undefined;
        item.settledAt = undefined;
        item.autoCloseAt = undefined;
      }
      return `Sent and submitted ${message.length} characters to ${target}.`;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  function sensitiveSendConfirmation(ctx: ExtensionContext) {
    return async (session: string, excerpt: string, message: string): Promise<boolean> => {
      if (!ctx.hasUI) return false;
      return ctx.ui.confirm(
        `Approve sensitive response to ${session}?`,
        `Claude is waiting at a destructive, deployment, production, credential, or security-sensitive prompt.\n\nResponse to send:\n${message.slice(0, 2_000)}\n\nRecent pane:\n${excerpt.slice(-4_000)}`,
      );
    };
  }

  async function markManagedSession(session: string, owner: string) {
    const options: Array<[string, string]> = [
      [MANAGED_OPTION, "1"],
      [OWNER_OPTION, owner],
      [CREATED_OPTION, String(Date.now())],
    ];
    for (const [option, value] of options) {
      const result = await tmux(["set-option", "-t", session, option, value], 4_000);
      if (result.code !== 0) throw new Error(result.stderr || `Could not set ${option} on ${session}`);
    }
  }

  function shellQuote(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
  }

  // A managed session spawned in a linked git worktree (the kind /swarm and
  // /workon create) gets its folder-trust dialog accepted automatically, so a
  // first prompt passed at spawn starts without a manual step. Only a trust
  // dialog is answered; every other prompt is left for the supervisor.
  async function isLinkedWorktree(cwd: string): Promise<boolean> {
    const result = await pi.exec("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { timeout: 4_000 });
    if (result.code !== 0) return false;
    const [gitDir, commonDir] = result.stdout.trim().split("\n");
    return Boolean(gitDir && commonDir && gitDir !== commonDir);
  }

  async function acceptWorktreeTrust(session: string, cwd: string): Promise<void> {
    if (!(await isLinkedWorktree(cwd))) return;
    const deadline = Date.now() + TRUST_WINDOW_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const probe = await tmux(["capture-pane", "-p", "-t", session], 5_000);
      if (probe.code !== 0) return;
      const keys = trustKeys(probe.stdout);
      if (keys) {
        for (const key of keys) {
          await tmux(["send-keys", "-t", session, key], 4_000);
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return;
      }
      const classification = classifyPane(probe.stdout);
      // Stop only once the agent is working. An idle-looking frame can come
      // before the dialog (Codex draws its banner first), so idle is not proof
      // that no trust dialog is coming.
      if (classification.status === "active") return;
    }
  }

  async function spawn(model: string | undefined, ctx: ExtensionContext, name?: string, dir?: string, effort?: string, prompt?: string): Promise<string> {
    const selectedModel = model?.trim();
    const sessions = await listSessions();
    const suffix = (selectedModel || "agent").replace(/[^a-zA-Z0-9._-]/g, "-");
    const session = name?.trim() || `claude-${suffix}`;
    if (sessions.includes(session)) throw new Error(`tmux session already exists: ${session}`);
    // Only this supervisor's live spawned sessions count; closed ones free a slot.
    const owner = ctx.sessionManager.getSessionId();
    const mine: string[] = [];
    for (const existing of sessions) {
      const metadata = await readSessionMetadata(existing);
      if (metadata.managed && metadata.owner === owner) mine.push(existing);
    }
    const limitReason = spawnLimitReason(maxSessionsFromSettings(pi.getSettings()), mine);
    if (limitReason) throw new Error(limitReason);
    // The global cap counts every supervisor's spawned sessions on this machine.
    const globalLimit = globalMaxSessionsFromSettings(pi.getSettings());
    if (globalLimit !== undefined) {
      const listed = await tmux(["list-sessions", "-F", MANAGED_SESSIONS_FORMAT], 5_000);
      const running = listed.code === 0 ? managedSessionsFromList(listed.stdout) : [];
      const globalReason = globalSpawnLimitReason(globalLimit, running);
      if (globalReason) throw new Error(globalReason);
    }
    const cwd = dir?.trim() || ctx.cwd;
    const stopHook = 'if [ -n "$TMUX_PANE" ]; then tmux set-option -p -t "$TMUX_PANE" @claude_agent_settled "$(($(date +%s) * 1000)):stop"; fi';
    const settings = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: stopHook }] }] } });
    const flags = ["--settings", settings];
    if (selectedModel) flags.push("--model", selectedModel);
    if (effort?.trim()) flags.push("--effort", effort.trim());
    // The first prompt goes after --, so text starting with - is not read as a flag.
    if (prompt?.trim()) flags.push("--", prompt.trim());
    const shell = `claude ${flags.map(shellQuote).join(" ")}`;
    const created = await tmux(["new-session", "-d", "-s", session, "-c", cwd, shell], 10_000);
    if (created.code !== 0) throw new Error(created.stderr || "tmux new-session failed");
    await markManagedSession(session, ctx.sessionManager.getSessionId());
    if (!watched.has(session)) watched.set(session, createWatched(session));
    const item = watched.get(session)!;
    item.managed = true;
    item.owner = ctx.sessionManager.getSessionId();
    context = ctx;
    persist();
    startTimer();
    renderStatus(ctx);
    void acceptWorktreeTrust(session, cwd).catch(() => undefined);
    return `Spawned managed Claude tmux session '${session}'${selectedModel ? ` (model ${selectedModel}` : " (default model"}${effort ? `, effort ${effort}` : ""}, cwd ${cwd}) and started supervising it. Completed clean-idle sessions auto-close after ${AUTO_CLOSE_MS / 60_000} minutes.`;
  }

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    supervisorTmuxSession = await currentTmuxSession();
    let restored: string[] = [];
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
      const data = entry.data as { sessions?: string[]; enabled?: boolean; session?: string };
      restored = Array.isArray(data.sessions) ? data.sessions : data.enabled && data.session ? [data.session] : [];
    }
    watched.clear();
    for (const name of restored) watched.set(name, createWatched(name));
    startTimer();
    renderStatus(ctx);
  });

  pi.on("agent_settled", (_event, ctx) => {
    context = ctx;
    for (const item of watched.values()) item.pendingWake = false;
  });

  pi.on("session_shutdown", () => {
    stopTimer();
    context = undefined;
    supervisorTmuxSession = undefined;
  });

  pi.registerCommand("claude-supervise", {
    description: "Start/status/close/cleanup/stop autonomous supervision of Claude tmux sessions",
    handler: async (args, ctx) => {
      const values = args.trim().split(/\s+/).filter(Boolean);
      try {
        if (values[0] === "stop") {
          ctx.ui.notify(stop(values[1], ctx), "info");
          return;
        }
        if (values[0] === "close") {
          const session = defaultSession(values[1]);
          const result = await closeManagedSession(session, ctx, "validated");
          renderStatus(ctx);
          ctx.ui.notify(result.message, "info");
          return;
        }
        if (values[0] === "cleanup") {
          const result = await cleanupLegacySessions(ctx);
          renderStatus(ctx);
          ctx.ui.notify(result, "info");
          return;
        }
        if (values[0] === "status") {
          const summary = [...watched.values()].map((item) => {
            const lifecycle = item.classification?.unresolvedFailure
              ? "preserved: failure"
              : item.autoCloseAt
                ? `auto-close ${Math.max(0, Math.ceil((item.autoCloseAt - Date.now()) / 60_000))}m`
                : item.managed
                  ? "managed"
                  : "unmanaged";
            return `${item.name}: ${item.status} (${lifecycle})`;
          }).join(" · ") || "No supervised sessions";
          ctx.ui.notify(summary, "info");
          return;
        }
        let session = values[0];
        if (!session) {
          const sessions = (await listSessions()).filter((name) => !watched.has(name));
          if (sessions.length === 0) {
            ctx.ui.notify("No unsupervised tmux sessions found", "warning");
            return;
          }
          session = sessions.length === 1 ? sessions[0]! : (await ctx.ui.select("Add Claude tmux session", sessions)) ?? "";
          if (!session) return;
        }
        ctx.ui.notify(await start(session, ctx), "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("claude-send", {
    description: "Send text to a supervised Claude tmux session; use '<session> :: <message>' when supervising multiple",
    handler: async (args, ctx) => {
      try {
        const raw = args.trim() || (await ctx.ui.editor("Message to Claude", ""))?.trim();
        if (!raw) return;
        const separator = raw.indexOf(" :: ");
        const session = separator >= 0 ? raw.slice(0, separator).trim() : undefined;
        const text = separator >= 0 ? raw.slice(separator + 4).trim() : raw;
        ctx.ui.notify(await send(session, text, sensitiveSendConfirmation(ctx)), "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("claude-spawn", {
    description: "Spawn and supervise Claude Code; usage: /claude-spawn [-m <model>] [-n <name>] [-d <dir>] [-e <effort>]",
    handler: async (args, ctx) => {
      try {
        const argv = args.trim().split(/\s+/).filter(Boolean);
        const read = (flag: string) => {
          const index = argv.indexOf(flag);
          return index >= 0 ? argv[index + 1] : undefined;
        };
        const model = read("-m") || read("--model");
        const name = read("-n") || read("--name");
        const dir = read("-d") || read("--dir");
        const effort = read("-e") || read("--effort");
        ctx.ui.notify(await spawn(model, ctx, name, dir, effort), "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerTool({
    name: "claude_supervisor",
    label: "Claude Supervisor",
    description:
      "Manage and inspect multiple interactive Claude Code tmux sessions. Start autonomous monitoring, spawn agents, capture panes, send responses, close validated managed sessions, preview legacy cleanup, list statuses, or stop monitors. Output is capped at 20KB.",
    promptSnippet: "Supervise multiple interactive Claude Code sessions running in tmux",
    promptGuidelines: [
      "Use claude_supervisor to inspect and respond whenever a Claude Supervisor event appears; continue routine supervision autonomously across all monitored sessions.",
      "After validating that a managed supervised Claude completed successfully and no follow-up is needed, use claude_supervisor close so its tmux session does not leak.",
      "Never close sessions that are active, attached, waiting at a permission prompt, or showing an unresolved failure; claude_supervisor also enforces these checks.",
      "Never use claude_supervisor send to approve destructive, deployment, production, credential, or security-sensitive actions without explicit user approval; claude_supervisor requires an interactive confirmation when it detects such a prompt.",
    ],
    parameters: Type.Object({
      action: StringEnum(["list", "start", "status", "capture", "send", "close", "cleanup", "stop", "spawn"] as const),
      session: Type.Optional(Type.String({ description: "tmux session name; required for capture/send/close when multiple sessions are watched; stop without it stops all" })),
      text: Type.Optional(Type.String({ description: "Text to send when action is send. With spawn, the first prompt the new session starts on, passed on its command line, so there is no idle wait and no separate send; it runs after any folder-trust prompt is accepted" })),
      model: Type.Optional(Type.String({ description: "Claude model alias or full model id for spawn; omit for the configured default" })),
      name: Type.Optional(Type.String({ description: "tmux session name for spawn (defaults to claude-<model>)" })),
      dir: Type.Optional(Type.String({ description: "Working directory for spawn (defaults to the current directory)" })),
      effort: Type.Optional(Type.String({ description: "Claude effort level for spawn: low, medium, high, xhigh, max" })),
    }),
    async execute(_toolCallId, params, _signal, onUpdate, ctx) {
      onUpdate?.({ content: [{ type: "text", text: `${params.action}…` }], details: { action: params.action } });
      switch (params.action) {
        case "list": {
          const sessions = await listSessions();
          const rows: string[] = [];
          for (const name of sessions) {
            const item = watched.get(name);
            const prefix = item ? "●" : "○";
            let marker = item ? ` (${item.status})` : "";
            if (!item) {
              const probe = await tmux(["capture-pane", "-p", "-t", name, "-S", "-40"], 5_000);
              if (probe.code === 0 && classifyPane(probe.stdout).claudeLike) marker = " (claude?)";
            }
            rows.push(`${prefix} ${name}${marker}`);
          }
          return { content: [{ type: "text", text: rows.length ? rows.join("\n") : "No tmux sessions found" }], details: { sessions, watched: [...watched.keys()] } };
        }
        case "start": {
          let session = params.session;
          if (!session) {
            const candidates = (await listSessions()).filter((name) => !watched.has(name));
            if (candidates.length !== 1) throw new Error("Specify a tmux session name");
            session = candidates[0];
          }
          const message = await start(session, ctx);
          return { content: [{ type: "text", text: message }], details: { session, watched: [...watched.keys()] } };
        }
        case "status": {
          const rows = [...watched.values()].map((item) => {
            const flags = [
              item.managed ? "managed" : "unmanaged",
              item.attached ? "attached" : undefined,
              item.classification?.question ? "question likely" : undefined,
              item.classification?.unresolvedFailure ? "failure preserved" : undefined,
              item.autoCloseAt ? `auto-close in ${Math.max(0, Math.ceil((item.autoCloseAt - Date.now()) / 60_000))}m` : undefined,
            ].filter(Boolean);
            return `${item.name}: ${item.status}${flags.length ? ` (${flags.join(", ")})` : ""}`;
          });
          return { content: [{ type: "text", text: rows.length ? rows.join("\n") : "No supervised sessions" }], details: { sessions: [...watched.values()].map((item) => ({ name: item.name, status: item.status, managed: item.managed, attached: item.attached, autoCloseAt: item.autoCloseAt })) } };
        }
        case "capture": {
          const result = await capture(params.session);
          return { content: [{ type: "text", text: `${result.session}: ${result.classification.status}\n\n${result.text}` }], details: result.classification };
        }
        case "send": {
          if (!params.text) throw new Error("text is required for send");
          const message = await send(params.session, params.text, sensitiveSendConfirmation(ctx));
          return { content: [{ type: "text", text: message }], details: { session: params.session, length: params.text.length } };
        }
        case "close": {
          const session = defaultSession(params.session);
          const result = await closeManagedSession(session, ctx, "validated");
          renderStatus(ctx);
          return { content: [{ type: "text", text: result.message }], details: { session, excerpt: result.excerpt, watched: [...watched.keys()] } };
        }
        case "cleanup": {
          const preview = await inspectLegacyCleanup();
          const text = `${formatCleanupPreview(preview)}\n\nPreview only. Run /claude-supervise cleanup for interactive confirmation.`;
          return { content: [{ type: "text", text: text.slice(0, 20_000) }], details: { candidates: preview.candidates.map((item) => item.name), protected: preview.protectedSessions.length, dryRun: true } };
        }
        case "spawn": {
          const message = await spawn(params.model, ctx, params.name, params.dir, params.effort, params.text);
          return { content: [{ type: "text", text: message }], details: { model: params.model ?? "default", session: params.name ?? `claude-${params.model ?? "agent"}`, watched: [...watched.keys()] } };
        }
        case "stop": {
          const message = stop(params.session, ctx);
          return { content: [{ type: "text", text: message }], details: { stopped: params.session ?? "all", watched: [...watched.keys()] } };
        }
        default:
          throw new Error(`Unknown action: ${params.action}`);
      }
    },
    renderCall(args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("claude_supervisor ")) + theme.fg("muted", args.action) + (args.session ? ` ${theme.fg("accent", args.session)}` : ""), 0, 0);
    },
    renderResult(result, _options, theme) {
      const text = result.content.find((item) => item.type === "text");
      const value = text?.type === "text" ? text.text : "";
      return new Text(theme.fg("success", "✓ ") + theme.fg("dim", value.split("\n")[0] ?? "done"), 0, 0);
    },
  });
}
