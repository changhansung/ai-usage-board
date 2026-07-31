// Codex provider — reads the Codex CLI login from ~/.codex/auth.json and fetches
// live rate-limit/credit usage from the ChatGPT backend.
//
// Endpoint/header/response knowledge ported from OpenUsage (MIT, © Robin Ebers):
// https://github.com/robinebers/openusage — Sources/OpenUsage/Providers/Codex/
//
// Read-only by design: no token refresh (OpenAI rotates refresh tokens — refreshing
// here could invalidate the CLI's own login). An expired token just asks the user
// to run `codex` once.

import { readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MS = 5 * 60 * 60 * 1000;
const CREDIT_USD_RATE = 0.04;

export const id = "codex";
export const name = "Codex";

function authPath() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return path.join(home, "auth.json");
}

function jwtExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function formatPlan(planType) {
  if (typeof planType !== "string" || !planType.trim()) return null;
  switch (planType.trim().toLowerCase()) {
    case "prolite": return "Pro 5x";
    case "pro": return "Pro 20x";
    default:
      return planType
        .trim()
        .split("_")
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");
  }
}

function resetIso(win, nowMs) {
  if (!win) return null;
  if (Number.isFinite(win.reset_at)) return new Date(win.reset_at * 1000).toISOString();
  if (Number.isFinite(win.reset_after_seconds)) {
    return new Date(nowMs + win.reset_after_seconds * 1000).toISOString();
  }
  return null;
}

// Codex normally puts the 5-hour window in primary and weekly in secondary, but a
// window's own limit_window_seconds wins when present. Some plans (e.g. Team) report
// a monthly window instead — label by actual duration rather than by slot.
function windowKind(ms) {
  if (ms === SESSION_MS) return "session";
  if (ms === WEEK_MS) return "weekly";
  if (ms >= 27 * 864e5 && ms <= 32 * 864e5) return "monthly";
  if (Number.isFinite(ms)) return "other";
  return null;
}

function classifyWindows(rateLimit, labels, nowMs) {
  const candidates = [
    { win: rateLimit?.primary_window, fallback: "session" },
    { win: rateLimit?.secondary_window, fallback: "weekly" },
  ].filter((c) => c.win && typeof c.win === "object");

  const metrics = [];
  for (const { win, fallback } of candidates) {
    if (typeof win.used_percent !== "number") continue;
    const explicitMs = Number.isFinite(win.limit_window_seconds) ? win.limit_window_seconds * 1000 : null;
    const kind = windowKind(explicitMs) ?? fallback;
    const windowMs = explicitMs ?? (fallback === "session" ? SESSION_MS : WEEK_MS);
    const label =
      kind === "other"
        ? labels.other(Math.round(windowMs / 864e5))
        : labels[kind];
    metrics.push({
      label,
      type: "percent",
      used: win.used_percent,
      resetsAt: resetIso(win, nowMs),
      windowMs,
    });
  }
  return metrics;
}

export async function fetchUsage() {
  let auth;
  try {
    auth = JSON.parse(await readFile(authPath(), "utf8"));
  } catch {
    return { status: "no-credentials", hint: "Log in with the Codex CLI (`codex`) on this machine." };
  }

  const accessToken = auth?.tokens?.access_token;
  if (!accessToken) {
    return { status: "no-credentials", hint: "auth.json has no OAuth login (API-key-only auth cannot read usage)." };
  }

  const exp = jwtExpiryMs(accessToken);
  if (exp && exp < Date.now()) {
    return { status: "error", error: "Access token expired. Run `codex` once — the CLI refreshes it automatically." };
  }

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "User-Agent": "ai-usage-board",
  };
  if (auth.tokens?.account_id) headers["ChatGPT-Account-Id"] = auth.tokens.account_id;

  let res;
  try {
    res = await fetch(USAGE_URL, { headers, signal: AbortSignal.timeout(10_000) });
  } catch {
    return { status: "error", error: "Could not reach chatgpt.com." };
  }
  if (res.status === 401 || res.status === 403) {
    return { status: "error", error: "Token rejected. Run `codex` once to refresh the login." };
  }
  if (!res.ok) {
    return { status: "error", error: `Usage request failed (HTTP ${res.status}).` };
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return { status: "error", error: "Invalid response from usage endpoint." };
  }

  const nowMs = Date.now();
  const mainLabels = {
    session: "Session",
    weekly: "Weekly",
    monthly: "Monthly",
    other: (days) => `${days}-day window`,
  };
  const metrics = classifyWindows(body.rate_limit, mainLabels, nowMs);

  // Model-specific limits (e.g. Spark) ride in additional_rate_limits, same window shape.
  for (const entry of Array.isArray(body.additional_rate_limits) ? body.additional_rate_limits : []) {
    if (!entry || typeof entry !== "object" || !entry.rate_limit) continue;
    const rawName = entry.limit_name || entry.metered_feature || "Model limit";
    metrics.push(...classifyWindows(entry.rate_limit, {
      session: rawName,
      weekly: `${rawName} (weekly)`,
      monthly: `${rawName} (monthly)`,
      other: (days) => `${rawName} (${days}d)`,
    }, nowMs));
  }

  const resets = body.rate_limit_reset_credits;
  if (typeof resets?.available_count === "number" && resets.available_count >= 0) {
    metrics.push({
      label: "Rate limit resets",
      type: "count",
      value: Math.floor(resets.available_count),
      unit: "available",
    });
  }

  let creditsRemaining = null;
  if (typeof body.credits?.balance === "number") creditsRemaining = body.credits.balance;
  else if (body.credits?.has_credits === false) creditsRemaining = 0;
  if (creditsRemaining !== null) {
    const credits = Math.max(0, Math.floor(creditsRemaining));
    metrics.push({
      label: "Credits",
      type: "count",
      value: credits,
      unit: "credits",
      note: `≈ $${(credits * CREDIT_USD_RATE).toFixed(2)}`,
    });
  }

  return { status: "ok", plan: formatPlan(body.plan_type), metrics };
}
