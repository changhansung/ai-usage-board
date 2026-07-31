// Claude provider — reads the Claude Code CLI login from ~/.claude/.credentials.json
// and fetches live plan usage from Anthropic's OAuth usage endpoint.
//
// Endpoint/header/response knowledge ported from OpenUsage (MIT, © Robin Ebers):
// https://github.com/robinebers/openusage — Sources/OpenUsage/Providers/Claude/
//
// Deliberately read-only: we never call the token-refresh endpoint. Refresh could
// rotate the refresh token and break the CLI's own login. If the access token is
// expired we just say so — running `claude` refreshes the file.

import { readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MS = 5 * 60 * 60 * 1000;

export const id = "claude";
export const name = "Claude";

function credentialsPath() {
  const home = process.env.CLAUDE_HOME || path.join(os.homedir(), ".claude");
  return path.join(home, ".credentials.json");
}

async function readCredentials() {
  let raw;
  try {
    raw = await readFile(credentialsPath(), "utf8");
  } catch {
    return { error: "no-credentials" };
  }
  try {
    const oauth = JSON.parse(raw).claudeAiOauth;
    if (!oauth?.accessToken) return { error: "no-credentials" };
    return { oauth };
  } catch {
    return { error: "invalid-credentials" };
  }
}

function formatPlan(subscriptionType, rateLimitTier) {
  if (!subscriptionType?.trim()) return null;
  const base = subscriptionType.trim().replace(/^./, (c) => c.toUpperCase());
  const tier = rateLimitTier?.match(/\d+x/);
  return tier ? `${base} ${tier[0]}` : base;
}

function resetIso(value) {
  if (typeof value === "string" && value.trim()) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (Number.isFinite(value)) {
    const ms = Math.abs(value) < 1e10 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  return null;
}

function windowMetric(obj, label, windowMs) {
  if (typeof obj?.utilization !== "number") return null;
  return {
    label,
    type: "percent",
    used: obj.utilization,
    resetsAt: resetIso(obj.resets_at),
    windowMs,
  };
}

export async function fetchUsage() {
  const { oauth, error } = await readCredentials();
  if (error === "no-credentials") {
    return { status: "no-credentials", hint: "Log in with the Claude Code CLI (`claude`) on this machine." };
  }
  if (error) {
    return { status: "error", error: "Could not parse ~/.claude/.credentials.json." };
  }

  const plan = formatPlan(oauth.subscriptionType, oauth.rateLimitTier);
  if (oauth.expiresAt && oauth.expiresAt < Date.now()) {
    return {
      status: "error",
      plan,
      error: "Access token expired. Run `claude` once — the CLI refreshes it automatically.",
    };
  }

  let res;
  try {
    res = await fetch(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${oauth.accessToken.trim()}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code/2.1.69",
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { status: "error", plan, error: "Could not reach api.anthropic.com." };
  }

  if (res.status === 401 || res.status === 403) {
    return { status: "error", plan, error: "Token rejected. Run `claude` once to refresh the login." };
  }
  if (res.status === 429) {
    const retry = Number(res.headers.get("retry-after"));
    const wait = Number.isFinite(retry) && retry > 0 ? ` Retry in ~${Math.ceil(retry / 60)}m.` : "";
    return { status: "error", plan, error: `Rate limited by Anthropic.${wait}` };
  }
  if (!res.ok) {
    return { status: "error", plan, error: `Usage request failed (HTTP ${res.status}).` };
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return { status: "error", plan, error: "Invalid response from usage endpoint." };
  }

  const metrics = [];
  const push = (m) => m && metrics.push(m);
  push(windowMetric(body.five_hour, "Session", SESSION_MS));
  push(windowMetric(body.seven_day, "Weekly", WEEK_MS));
  push(windowMetric(body.seven_day_sonnet, "Sonnet (weekly)", WEEK_MS));

  // Per-model weekly windows moved into the `limits` array (kind: weekly_scoped).
  for (const entry of Array.isArray(body.limits) ? body.limits : []) {
    if (entry?.kind !== "weekly_scoped") continue;
    const model = entry.scope?.model?.display_name;
    if (!model || typeof entry.percent !== "number") continue;
    push({
      label: `${model} (weekly)`,
      type: "percent",
      used: entry.percent,
      resetsAt: resetIso(entry.resets_at),
      windowMs: WEEK_MS,
    });
  }

  const extra = body.extra_usage;
  if (extra?.is_enabled === true && typeof extra.used_credits === "number") {
    const used = extra.used_credits / 100;
    const limit = typeof extra.monthly_limit === "number" && extra.monthly_limit > 0
      ? extra.monthly_limit / 100
      : null;
    if (limit) {
      push({ label: "Extra usage", type: "dollars", used, limit });
    } else if (used > 0) {
      push({ label: "Extra usage", type: "dollars", used });
    }
  }

  return { status: "ok", plan, metrics };
}
