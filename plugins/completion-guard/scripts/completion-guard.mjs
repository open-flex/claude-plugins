#!/usr/bin/env node
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PLUGIN_NAME = "completion-guard";
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const VALID_TASK_STATUSES = new Set([
  "pending",
  "in_progress",
  "completed",
  "deleted",
]);
const INCOMPLETE_TASK_STATUSES = new Set(["pending", "in_progress"]);
const CONTEXT_USAGE_THRESHOLD = 0.95;
const TRANSCRIPT_TAIL_BYTES = 4096;
const UNKNOWN_SESSION_LOG_NAME = "unknown-session";
let currentLogSessionId = UNKNOWN_SESSION_LOG_NAME;

function getClaudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

function getPluginDataDir() {
  return (
    process.env.CLAUDE_PLUGIN_DATA ||
    join(getClaudeConfigDir(), "plugins", "data", PLUGIN_NAME)
  );
}

function getLogSessionId(details = {}) {
  const sessionId = details.sessionId ?? details.session_id;
  return typeof sessionId === "string" && isValidSessionId(sessionId)
    ? sessionId
    : currentLogSessionId;
}

function getLogFilePath(details = {}) {
  return join(getPluginDataDir(), "logs", `${getLogSessionId(details)}.log`);
}

function logEvent(stage, details = {}) {
  try {
    const logFile = getLogFilePath(details);
    mkdirSync(join(getPluginDataDir(), "logs"), { recursive: true });
    appendFileSync(
      logFile,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        plugin: PLUGIN_NAME,
        stage,
        ...details,
      })}\n`,
    );
  } catch {}
}

function allowStop(stage = "allow_stop", details = {}) {
  logEvent(stage, { decision: "allow", ...details });
  process.stdout.write(
    JSON.stringify({ continue: true, suppressOutput: true }),
  );
}

function blockStop(reason, stage = "block_stop", details = {}) {
  logEvent(stage, { decision: "block", reason, ...details });
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
}

function readStdin(timeoutMs = 250) {
  return new Promise((resolve) => {
    let data = "";
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(data);
    };

    const timer = setTimeout(finish, timeoutMs);

    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

function getSessionId(input) {
  const sessionId = input?.session_id ?? input?.sessionId ?? input?.sessionid;
  return typeof sessionId === "string" ? sessionId : "";
}

function getSessionIdFromRawInput(rawInput) {
  try {
    return getSessionId(rawInput ? JSON.parse(rawInput) : {});
  } catch {
    return "";
  }
}

function isValidSessionId(sessionId) {
  return SESSION_ID_PATTERN.test(sessionId);
}

function setCurrentLogSessionId(sessionId) {
  currentLogSessionId = isValidSessionId(sessionId)
    ? sessionId
    : UNKNOWN_SESSION_LOG_NAME;
}

function collectContextStrings(input) {
  const values = [];
  const keys = [
    "stop_reason",
    "stopReason",
    "end_turn_reason",
    "endTurnReason",
    "reason",
    "message",
    "output",
    "response",
    "text",
  ];

  for (const key of keys) {
    const value = input?.[key];
    if (typeof value === "string") values.push(value);
  }

  if (typeof input?.content === "string") {
    values.push(input.content);
  } else if (input?.content && typeof input.content === "object") {
    try {
      values.push(JSON.stringify(input.content).slice(0, 4000));
    } catch {}
  }

  return values;
}

function matchesAny(text, patterns) {
  const lower = text.toLowerCase();
  const normalized = lower.replace(/[\s-]+/g, "_");
  const compact = lower.replace(/[^a-z0-9]/g, "");

  return patterns.some((pattern) => {
    const patternLower = pattern.toLowerCase();
    const patternCompact = patternLower.replace(/[^a-z0-9]/g, "");
    return (
      lower.includes(patternLower) ||
      normalized.includes(patternLower) ||
      (patternCompact.length > 0 && compact.includes(patternCompact))
    );
  });
}

function isContextLimitStop(strings) {
  return strings.some((text) =>
    matchesAny(text, [
      "context_limit",
      "context_window",
      "context_exceeded",
      "context_full",
      "max_context",
      "token_limit",
      "max_tokens",
      "conversation_too_long",
      "input_too_long",
    ]),
  );
}

function isUserCancel(input, strings) {
  if (input?.user_requested === true || input?.userRequested === true)
    return true;

  return strings.some((text) => {
    const normalized = text
      .toLowerCase()
      .trim()
      .replace(/[\s-]+/g, "_");
    if (
      ["aborted", "abort", "cancel", "cancelled", "canceled"].includes(
        normalized,
      )
    )
      return true;
    return matchesAny(text, [
      "user_cancel",
      "user_interrupt",
      "ctrl_c",
      "manual_stop",
    ]);
  });
}

function isAuthError(strings) {
  return strings.some((text) =>
    matchesAny(text, [
      "authentication_error",
      "authentication_failed",
      "auth_error",
      "unauthorized",
      "unauthorised",
      "401",
      "403",
      "forbidden",
      "invalid_token",
      "token_invalid",
      "token_expired",
      "expired_token",
      "oauth_expired",
      "oauth_token_expired",
      "invalid_grant",
      "insufficient_scope",
    ]),
  );
}

function isRateLimitStop(strings) {
  return strings.some((text) =>
    matchesAny(text, [
      "rate_limit",
      "rate_limited",
      "ratelimit",
      "too_many_requests",
      "429",
      "quota_exceeded",
      "quota_limit",
      "quota_exhausted",
      "request_limit",
      "api_limit",
      "overloaded",
      "capacity",
      "529",
    ]),
  );
}

function isScheduledWakeupStop(input, strings) {
  const toolName = input?.tool_name ?? input?.toolName;
  const values = [...strings];
  if (typeof toolName === "string") values.push(toolName);

  return values.some((text) =>
    matchesAny(text, [
      "schedulewakeup",
      "schedule_wakeup",
      "scheduled_wakeup",
      "scheduled_task",
      "scheduled_resume",
      "loop_resume",
      "loop_wakeup",
    ]),
  );
}

function isModelOrApiFatalStop(strings) {
  return strings.some((text) =>
    matchesAny(text, [
      "api_error",
      "api_failure",
      "api_exception",
      "server_error",
      "internal_server_error",
      "service_unavailable",
      "gateway_timeout",
      "bad_gateway",
      "timeout",
      "network_error",
      "connection_error",
      "model_error",
      "model_unavailable",
      "model_not_found",
      "invalid_request_error",
      "permission_error",
    ]),
  );
}

function latestNumberForKey(text, key) {
  const pattern = new RegExp(`"${key}"\\s*:\\s*(\\d+(?:\\.\\d+)?)`, "g");
  let latest = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) latest = value;
  }
  return latest;
}

function getCriticalTranscriptUsage(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return 0;

  try {
    if (!existsSync(transcriptPath)) return 0;
    const stat = statSync(transcriptPath);
    if (!stat.isFile()) return 0;

    const fd = openSync(transcriptPath, "r");
    try {
      const bytesToRead = Math.min(TRANSCRIPT_TAIL_BYTES, stat.size);
      const buffer = Buffer.alloc(bytesToRead);
      readSync(
        fd,
        buffer,
        0,
        bytesToRead,
        Math.max(0, stat.size - bytesToRead),
      );
      const tail = buffer.toString("utf8");
      const contextWindow = latestNumberForKey(tail, "context_window");
      const inputTokens = latestNumberForKey(tail, "input_tokens");

      if (!contextWindow || !inputTokens) {
        logEvent("transcript_usage_missing", {
          transcriptPath,
          contextWindow,
          inputTokens,
        });
        return 0;
      }

      const usage = inputTokens / contextWindow;
      logEvent("transcript_usage", {
        transcriptPath,
        contextWindow,
        inputTokens,
        usage,
      });
      return usage;
    } finally {
      closeSync(fd);
    }
  } catch {
    logEvent("transcript_usage_error", { transcriptPath });
    return 0;
  }
}

function shouldBypassForSafety(input) {
  const strings = collectContextStrings(input);
  const transcriptPath = input?.transcript_path ?? input?.transcriptPath;
  const transcriptUsage = getCriticalTranscriptUsage(transcriptPath);
  const checks = {
    contextLimit: isContextLimitStop(strings),
    criticalTranscriptUsage: transcriptUsage >= CONTEXT_USAGE_THRESHOLD,
    userCancel: isUserCancel(input, strings),
    authError: isAuthError(strings),
    rateLimit: isRateLimitStop(strings),
    scheduledWakeup: isScheduledWakeupStop(input, strings),
    modelOrApiFatal: isModelOrApiFatalStop(strings),
  };
  const shouldBypass = Object.values(checks).some(Boolean);

  logEvent("safety_bypass_check", {
    transcriptPath,
    transcriptUsage,
    threshold: CONTEXT_USAGE_THRESHOLD,
    checks,
    shouldBypass,
  });

  return shouldBypass;
}

function getIncompleteTasks(sessionId) {
  const taskDir = join(getClaudeConfigDir(), "tasks", sessionId);
  const tasks = [];
  let filesRead = 0;
  let invalidFiles = 0;

  try {
    if (!existsSync(taskDir)) {
      logEvent("task_dir_missing", { sessionId, taskDir });
      return tasks;
    }

    if (!statSync(taskDir).isDirectory()) {
      logEvent("task_dir_not_directory", { sessionId, taskDir });
      return tasks;
    }

    for (const file of readdirSync(taskDir)) {
      if (file === ".lock" || !file.endsWith(".json")) continue;
      filesRead += 1;

      try {
        const task = JSON.parse(readFileSync(join(taskDir, file), "utf8"));
        if (!task || typeof task !== "object") {
          invalidFiles += 1;
          continue;
        }
        if (
          typeof task.id !== "string" ||
          typeof task.subject !== "string" ||
          typeof task.status !== "string"
        ) {
          invalidFiles += 1;
          continue;
        }
        if (!VALID_TASK_STATUSES.has(task.status)) {
          invalidFiles += 1;
          continue;
        }
        if (INCOMPLETE_TASK_STATUSES.has(task.status)) tasks.push(task);
      } catch {
        invalidFiles += 1;
      }
    }
  } catch {
    logEvent("task_scan_error", {
      sessionId,
      taskDir,
      filesRead,
      invalidFiles,
    });
    return [];
  }

  logEvent("task_scan_result", {
    sessionId,
    taskDir,
    filesRead,
    invalidFiles,
    incompleteCount: tasks.length,
    incompleteTasks: tasks.map((task) => ({
      id: task.id,
      subject: truncateSubject(task.subject),
      status: task.status,
    })),
  });

  return tasks;
}

function truncateSubject(subject) {
  if (typeof subject !== "string" || subject.trim().length === 0) return "";
  const normalized = subject.trim().replace(/\s+/g, " ");
  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function buildBlockReason(tasks) {
  const count = tasks.length;
  const noun = count === 1 ? "Task is" : "Tasks are";
  const subjects = tasks
    .map((task) => truncateSubject(task.subject))
    .filter(Boolean)
    .slice(0, 3);
  const suffix =
    subjects.length > 0 ? ` Incomplete: ${subjects.join("; ")}.` : "";

  return `[COMPLETION GUARD] ${count} native Claude Code ${noun} still incomplete in this session.${suffix} Continue working through TaskList/TaskUpdate and mark each Task completed or deleted before stopping.`;
}

async function main() {
  const rawInput = await readStdin();
  const rawSessionId = getSessionIdFromRawInput(rawInput);
  setCurrentLogSessionId(rawSessionId);
  let input;

  logEvent("stdin_read", { rawInput, sessionId: rawSessionId });

  try {
    input = rawInput ? JSON.parse(rawInput) : {};
  } catch {
    allowStop("invalid_json_allow", {
      rawInputLength: rawInput.length,
      sessionId: rawSessionId,
    });
    return;
  }

  logEvent("input_parsed", { input, sessionId: rawSessionId });

  const sessionId = getSessionId(input);
  logEvent("session_id_resolved", {
    sessionId,
    valid: Boolean(sessionId && isValidSessionId(sessionId)),
  });

  if (!sessionId || !isValidSessionId(sessionId)) {
    allowStop("invalid_session_allow", { sessionId });
    return;
  }

  if (shouldBypassForSafety(input)) {
    allowStop("safety_bypass_allow", { sessionId });
    return;
  }

  const incompleteTasks = getIncompleteTasks(sessionId);
  if (incompleteTasks.length > 0) {
    blockStop(buildBlockReason(incompleteTasks), "incomplete_tasks_block", {
      sessionId,
      incompleteCount: incompleteTasks.length,
    });
    return;
  }

  allowStop("no_incomplete_tasks_allow", { sessionId });
}

main().catch(() => {
  allowStop("unhandled_error_allow");
});
