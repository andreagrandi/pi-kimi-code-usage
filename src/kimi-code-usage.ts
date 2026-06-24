import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "kimi-code-usage";
const PROVIDERS = new Set(["kimi-coding", "kimi-coder"]);
const REFRESH_INTERVAL_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_BASE_URL = "https://api.kimi.com/coding";
const USER_AGENT = "kimi-code-cli/0.18.0";
const WIERD_STATUS_CHANNEL = "notify:status";
const WIERD_STATUS_SOURCE = "kimi-code-usage";

type Timer = ReturnType<typeof setTimeout>;

type UsageWindow = {
  label: string;
  used: number;
  limit: number;
  remaining: number;
  resetAt?: Date;
};

type UsageSnapshot = {
  membership?: string;
  primary?: UsageWindow;
  weekly?: UsageWindow;
  windows: UsageWindow[];
  fetchedAt: Date;
};

type UsageResult =
  | { ok: true; snapshot: UsageSnapshot }
  | { ok: false; message: string };

const MEMBERSHIP_LEVEL_NAMES: Record<string, string> = {
  LEVEL_FREE: "Free",
  LEVEL_BASIC: "Adagio",
  LEVEL_STANDARD: "Moderato",
  LEVEL_INTERMEDIATE: "Allegretto",
  LEVEL_ADVANCED: "Allegro",
  LEVEL_PREMIUM: "Vivace",
};

const RESET_TIME_KEYS = [
  "resetTime",
  "reset_time",
  "resetAt",
  "reset_at",
  "resetsAt",
  "resets_at",
  "nextResetTime",
  "next_reset_time",
];

export default function (pi: ExtensionAPI) {
  let refreshTimer: Timer | undefined;
  let cached: UsageSnapshot | undefined;

  function clearTimer(): void {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }

  function isKimiModel(ctx: ExtensionContext): boolean {
    return PROVIDERS.has(ctx.model?.provider ?? "");
  }

  function clearStatus(ctx: ExtensionContext): void {
    clearTimer();
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
    clearKimiUsageChips();
  }

  function scheduleRefresh(ctx: ExtensionContext): void {
    clearTimer();
    if (ctx.mode !== "tui" || !isKimiModel(ctx)) return;
    refreshTimer = setTimeout(() => {
      void refreshStatus(ctx);
    }, REFRESH_INTERVAL_MS);
    refreshTimer.unref?.();
  }

  async function refreshStatus(ctx: ExtensionContext, notify = false): Promise<UsageResult> {
    if (!isKimiModel(ctx)) {
      clearStatus(ctx);
      return { ok: false, message: "Kimi usage: inactive model" };
    }

    if (!cached && ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, "kimi …");
    const result = await fetchKimiUsage(ctx);

    if (result.ok) {
      cached = result.snapshot;
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, formatCompactStatus(result.snapshot));
      emitKimiUsageChips(result.snapshot);
      if (notify && ctx.hasUI) ctx.ui.notify(formatDetailedStatus(result.snapshot), "info");
    } else {
      if (ctx.hasUI) {
        ctx.ui.setStatus(STATUS_KEY, cached ? `${formatCompactStatus(cached)} stale` : `kimi ${result.message}`);
      }
      emitKimiUsageErrorChip(result.message);
      if (notify && ctx.hasUI) ctx.ui.notify(`Kimi usage: ${result.message}`, "warning");
    }

    scheduleRefresh(ctx);
    return result;
  }

  function emitKimiUsageChips(snapshot: UsageSnapshot): void {
    const detail = formatCompactStatus(snapshot);
    const parts: string[] = [];
    if (snapshot.primary) parts.push(`${percentLeft(snapshot.primary)}% (5h)`);
    if (snapshot.weekly) parts.push(`${percentLeft(snapshot.weekly)}% (7d)`);
    if (parts.length === 0) {
      emitKimiUsageErrorChip("unknown");
      return;
    }
    emitKimiUsageChip("usage", parts.join(" / "), "📊", detail);
    emitKimiUsageChip("5h", "", "⏱", undefined, "cleared");
    emitKimiUsageChip("7d", "", "📅", undefined, "cleared");
  }

  function emitKimiUsageErrorChip(message: string): void {
    emitKimiUsageChip("usage", "usage error", "⚠️", message, "error");
  }

  function clearKimiUsageChips(): void {
    emitKimiUsageChip("5h", "", "⏱", undefined, "cleared");
    emitKimiUsageChip("7d", "", "📅", undefined, "cleared");
    emitKimiUsageChip("usage", "", "⚠️", undefined, "cleared");
  }

  function emitKimiUsageChip(
    id: string,
    label: string,
    icon: string,
    detail?: string,
    state: "active" | "error" | "cleared" = "active",
  ): void {
    pi.events.emit(WIERD_STATUS_CHANNEL, {
      source: WIERD_STATUS_SOURCE,
      id,
      state,
      label,
      icon,
      detail,
      level: state === "error" ? "error" : "info",
      timestamp: Date.now(),
    });
  }

  pi.registerCommand("kimi-usage", {
    description: "Show Kimi Code subscription usage and refresh the footer status",
    handler: async (args, ctx) => {
      const json = args.split(/\s+/).includes("--json");
      const result = await refreshStatus(ctx, false);
      const text = json ? JSON.stringify(serializeResult(result), null, 2) : formatCommandResult(result);

      if (ctx.mode === "tui") {
        pi.sendMessage({
          customType: "kimi-code-usage",
          content: text,
          display: true,
          details: serializeResult(result),
        });
      } else {
        console.log(text);
      }
    },
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (isKimiModel(ctx)) void refreshStatus(ctx);
    else clearStatus(ctx);
  });

  pi.on("model_select", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (PROVIDERS.has(event.model.provider)) void refreshStatus(ctx);
    else clearStatus(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (isKimiModel(ctx)) void refreshStatus(ctx);
    else clearStatus(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    clearStatus(ctx);
  });
}

async function fetchKimiUsage(ctx: ExtensionContext): Promise<UsageResult> {
  const token = await getKimiToken(ctx);
  if (!token) return { ok: false, message: "n/a" };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  timeout.unref?.();

  try {
    const response = await fetch(buildUsageUrl(ctx), {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "User-Agent": USER_AGENT,
        "X-Msh-Platform": "kimi_code_cli",
        "X-Msh-Version": "0.18.0",
      },
      signal: controller.signal,
    });

    if (!response.ok) return { ok: false, message: `error ${response.status}` };
    const payload = await response.json();
    const snapshot = parseUsageSnapshot(payload);
    if (snapshot.windows.length === 0) return { ok: false, message: "unknown" };
    return { ok: true, snapshot };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: message === "This operation was aborted" ? "timeout" : "error" };
  } finally {
    clearTimeout(timeout);
  }
}

async function getKimiToken(ctx: ExtensionContext): Promise<string | undefined> {
  const providers = [ctx.model?.provider, ...PROVIDERS].filter(
    (provider, index, list): provider is string => !!provider && list.indexOf(provider) === index,
  );
  for (const provider of providers) {
    const token = await ctx.modelRegistry.getApiKeyForProvider(provider);
    if (token?.trim()) return token.trim();
  }
  return undefined;
}

function buildUsageUrl(ctx: ExtensionContext): string {
  const baseUrl = ctx.model?.baseUrl || process.env.KIMI_CODE_BASE_URL || process.env.KIMI_BASE_URL || DEFAULT_BASE_URL;
  const normalized = baseUrl.replace(/\/+$/, "");
  return normalized.endsWith("/v1") ? `${normalized}/usages` : `${normalized}/v1/usages`;
}

function parseUsageSnapshot(payload: unknown): UsageSnapshot {
  const record = isRecord(payload) ? payload : {};
  const windows: UsageWindow[] = [];
  const membership = parseMembership(record);

  const weekly = parseUsageWindow(record.usage, "wk");
  if (weekly) windows.push(weekly);

  if (Array.isArray(record.limits)) {
    for (const [index, item] of record.limits.entries()) {
      const itemRecord = isRecord(item) ? item : undefined;
      const detail = itemRecord && itemRecord.detail !== undefined ? itemRecord.detail : item;
      const fallback = itemRecord
        ? formatWindowLabel(itemRecord.window, index === 0 ? "5h" : `limit${index + 1}`)
        : index === 0
          ? "5h"
          : `limit${index + 1}`;
      const row = parseUsageWindow(detail, fallback);
      if (row) windows.push(row);
    }
  }

  const primary = windows.find((window) => /5h|hour|window/i.test(window.label)) ?? windows.find((window) => window !== weekly);
  return { membership, primary, weekly, windows, fetchedAt: new Date() };
}

function parseUsageWindow(value: unknown, fallbackLabel: string): UsageWindow | undefined {
  if (!isRecord(value)) return undefined;

  const limit = toNumber(value.limit);
  const used = toNumber(value.used);
  const remaining = toNumber(value.remaining);
  const usedPercent = toNumber(value.used_percent);

  let resolvedLimit = limit;
  let resolvedUsed = used;
  let resolvedRemaining = remaining;

  if (resolvedLimit === undefined && resolvedUsed !== undefined && resolvedRemaining !== undefined) {
    resolvedLimit = resolvedUsed + resolvedRemaining;
  }
  if (resolvedUsed === undefined && resolvedLimit !== undefined && resolvedRemaining !== undefined) {
    resolvedUsed = resolvedLimit - resolvedRemaining;
  }
  if (resolvedUsed === undefined && resolvedLimit !== undefined && usedPercent !== undefined) {
    resolvedUsed = (resolvedLimit * usedPercent) / 100;
  }
  if (resolvedRemaining === undefined && resolvedLimit !== undefined && resolvedUsed !== undefined) {
    resolvedRemaining = resolvedLimit - resolvedUsed;
  }

  if (resolvedLimit === undefined || resolvedLimit <= 0) return undefined;

  return {
    label: normalizeLabel(String(value.name || value.title || fallbackLabel), fallbackLabel),
    used: clampNumber(resolvedUsed ?? 0, 0, resolvedLimit),
    limit: resolvedLimit,
    remaining: clampNumber(resolvedRemaining ?? resolvedLimit, 0, resolvedLimit),
    resetAt: parseResetDate(value),
  };
}

function parseMembership(record: Record<string, unknown>): string | undefined {
  const user = record.user;
  if (!isRecord(user) || !isRecord(user.membership)) return undefined;
  const level = user.membership.level;
  if (typeof level !== "string" || !level) return undefined;
  return MEMBERSHIP_LEVEL_NAMES[level] ?? level;
}

function normalizeLabel(label: string, fallback: string): string {
  if (/weekly|week/i.test(label)) return "wk";
  if (/5\s*h|5\s*hour|window/i.test(label) || fallback === "5h") return "5h";
  return label;
}

function formatWindowLabel(value: unknown, fallbackLabel: string): string {
  if (!isRecord(value)) return fallbackLabel;
  const duration = toNumber(value.duration);
  const unit = String(value.timeUnit ?? value.time_unit ?? "").toUpperCase();
  if (!duration || !unit) return fallbackLabel;
  if (unit.includes("HOUR")) return `${duration}h`;
  if (unit.includes("MINUTE")) return duration % 60 === 0 ? `${duration / 60}h` : `${duration}m`;
  return fallbackLabel;
}

function parseResetDate(record: Record<string, unknown>): Date | undefined {
  for (const key of RESET_TIME_KEYS) {
    const date = parseDate(record[key]);
    if (date) return date;
  }
  return undefined;
}

function parseDate(value: unknown): Date | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const raw = String(value).trim();
  if (!raw) return undefined;
  const timestamp = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  const date = Number.isFinite(timestamp)
    ? new Date(timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp)
    : new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function formatCompactStatus(snapshot: UsageSnapshot): string {
  const parts = ["kimi"];
  if (snapshot.primary) parts.push(`${snapshot.primary.label} ${percentLeft(snapshot.primary)}%`);
  if (snapshot.weekly) parts.push(`wk ${percentLeft(snapshot.weekly)}%`);
  const reset = snapshot.primary?.resetAt ?? snapshot.weekly?.resetAt;
  if (reset) parts.push(formatCountdown(reset));
  return parts.join(" ");
}

function formatDetailedStatus(snapshot: UsageSnapshot): string {
  const lines = ["Kimi usage"];
  if (snapshot.membership) lines.push(`Plan: ${snapshot.membership}`);
  for (const window of snapshot.windows) {
    const reset = window.resetAt ? `, resets ${formatCountdown(window.resetAt)}` : "";
    lines.push(`${window.label}: ${percentLeft(window)}% left (${formatInteger(window.remaining)}/${formatInteger(window.limit)}${reset})`);
  }
  return lines.join("\n");
}

function formatCommandResult(result: UsageResult): string {
  return result.ok ? formatDetailedStatus(result.snapshot) : `Kimi usage: ${result.message}`;
}

function serializeResult(result: UsageResult): unknown {
  if (!result.ok) return result;
  return {
    ok: true,
    membership: result.snapshot.membership,
    fetchedAt: result.snapshot.fetchedAt.toISOString(),
    windows: result.snapshot.windows.map((window) => ({
      label: window.label,
      used: window.used,
      limit: window.limit,
      remaining: window.remaining,
      percentLeft: percentLeft(window),
      resetAt: window.resetAt?.toISOString(),
    })),
  };
}

function percentLeft(window: UsageWindow): number {
  return Math.max(0, Math.min(100, Math.round((window.remaining / window.limit) * 100)));
}

function formatCountdown(date: Date): string {
  const ms = date.getTime() - Date.now();
  if (ms <= 0) return "0m";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = minutes / 60;
  if (hours < 24) return `${roundOneDecimal(hours)}h`;
  return `${roundOneDecimal(hours / 24)}d`;
}

function roundOneDecimal(value: number): string {
  const rounded = Math.ceil(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function toNumber(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function formatInteger(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
