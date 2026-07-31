// Kiro provider — reads the Kiro CLI (Amazon Q Developer) login from its local
// SQLite store and fetches credit usage, bonus/gift credits, and subscription
// info from the CodeWhisperer GetUsageLimits API (the same call the CLI makes).
//
// Original research (no OpenUsage upstream for this one): the CLI stores tokens
// in ~/.local/share/kiro-cli/data.sqlite3 `auth_kv` — `kirocli:social:token`
// (Kiro social login) or `codewhisperer:odic:token` (IAM Identity Center).
// Usage rides on POST https://codewhisperer.<region>.amazonaws.com/ with
// X-Amz-Target: AmazonCodeWhispererService.GetUsageLimits and a Bearer token.
//
// Read-only: we never refresh tokens (the CLI does that itself on use).
// Requires Node 22.5+ for node:sqlite; reports a friendly error otherwise.

import path from "node:path";
import os from "node:os";

const TARGET = "AmazonCodeWhispererService.GetUsageLimits";

export const id = "kiro";
export const name = "Kiro";

function dbPath() {
  const home = process.env.KIRO_CLI_HOME || path.join(os.homedir(), ".local", "share", "kiro-cli");
  return path.join(home, "data.sqlite3");
}

async function readToken() {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return { error: "Kiro provider needs Node 22.5+ (node:sqlite)." };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath(), { readOnly: true });
  } catch {
    return { missing: true };
  }
  try {
    const rows = db.prepare("SELECT key, value FROM auth_kv WHERE key IN ('kirocli:social:token','codewhisperer:odic:token')").all();
    const byKey = Object.fromEntries(rows.map(r => [r.key, r.value]));
    // Prefer the Kiro social login; fall back to an Identity Center login.
    const raw = byKey["kirocli:social:token"] ?? byKey["codewhisperer:odic:token"];
    if (!raw) return { missing: true };
    const tok = JSON.parse(String(raw));
    if (!tok.access_token) return { missing: true };
    return { token: tok };
  } catch {
    return { missing: true };
  } finally {
    try { db.close(); } catch { /* best-effort */ }
  }
}

function titleCase(s) {
  return s.toLowerCase().replace(/(^|\s)\S/g, c => c.toUpperCase());
}

function epochIso(sec) {
  return typeof sec === "number" && Number.isFinite(sec) && sec > 0
    ? new Date(sec * 1000).toISOString()
    : null;
}

export async function fetchUsage() {
  const { token, missing, error } = await readToken();
  if (error) return { status: "error", error };
  if (missing) return { status: "no-credentials", hint: "Log in with the Kiro CLI (`kiro-cli`) on this machine." };

  const expiresAt = token.expires_at ? new Date(token.expires_at).getTime() : null;
  if (expiresAt && expiresAt < Date.now()) {
    return { status: "error", error: "Access token expired. Use `kiro-cli` once — it refreshes its own login." };
  }

  const region = token.region
    || (typeof token.profile_arn === "string" && token.profile_arn.split(":")[3])
    || "us-east-1";

  let res;
  try {
    res = await fetch(`https://codewhisperer.${region}.amazonaws.com/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-amz-json-1.0",
        "X-Amz-Target": TARGET,
        Authorization: `Bearer ${token.access_token}`,
      },
      body: JSON.stringify(token.profile_arn ? { profileArn: token.profile_arn } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { status: "error", error: `Could not reach codewhisperer.${region}.amazonaws.com.` };
  }
  if (res.status === 401 || res.status === 403) {
    return { status: "error", error: "Token rejected. Use `kiro-cli` once to refresh the login." };
  }
  if (!res.ok) return { status: "error", error: `Usage request failed (HTTP ${res.status}).` };

  let body;
  try {
    body = await res.json();
  } catch {
    return { status: "error", error: "Invalid response from GetUsageLimits." };
  }

  const plan = typeof body.subscriptionInfo?.subscriptionTitle === "string"
    ? titleCase(body.subscriptionInfo.subscriptionTitle)
    : null;

  const metrics = [];
  for (const ub of Array.isArray(body.usageBreakdownList) ? body.usageBreakdownList : []) {
    const unit = (ub.displayNamePlural || ub.displayName || "credits").toLowerCase();
    const used = typeof ub.currentUsageWithPrecision === "number" ? ub.currentUsageWithPrecision
      : typeof ub.currentUsage === "number" ? ub.currentUsage : null;
    const limit = typeof ub.usageLimitWithPrecision === "number" ? ub.usageLimitWithPrecision
      : typeof ub.usageLimit === "number" ? ub.usageLimit : null;
    if (used !== null && limit !== null && limit > 0) {
      metrics.push({
        label: `${ub.displayNamePlural || ub.displayName || "Usage"} (monthly)`,
        type: "percent",
        used: Math.min(100, (used / limit) * 100),
        resetsAt: epochIso(ub.nextDateReset ?? body.nextDateReset),
        note: `${+used.toFixed(1)} / ${+limit.toFixed(0)} ${unit}`,
      });
    }

    // Bonus / gift credits (redeemed promo codes) — aggregated across active codes.
    const bonuses = (Array.isArray(ub.bonuses) ? ub.bonuses : []).filter(b => b?.status === "ACTIVE");
    if (bonuses.length) {
      const bUsed = bonuses.reduce((s, b) => s + (typeof b.currentUsage === "number" ? b.currentUsage : 0), 0);
      const bLimit = bonuses.reduce((s, b) => s + (typeof b.usageLimit === "number" ? b.usageLimit : 0), 0);
      const expiries = bonuses.map(b => b.expiresAt).filter(e => typeof e === "number" && e > 0);
      if (bLimit > 0) {
        metrics.push({
          label: "Bonus credits",
          type: "percent",
          used: Math.min(100, (bUsed / bLimit) * 100),
          resetsAt: expiries.length ? epochIso(Math.min(...expiries)) : null,
          note: `${+bUsed.toFixed(1)} / ${+bLimit.toFixed(0)} ${unit} · ${bonuses.length} codes`,
        });
      }
    }

    // Pay-per-use overages, when the account has them enabled and incurred.
    const overages = typeof ub.currentOveragesWithPrecision === "number" ? ub.currentOveragesWithPrecision
      : typeof ub.currentOverages === "number" ? ub.currentOverages : 0;
    if (overages > 0 && typeof ub.overageCharges === "number") {
      metrics.push({ label: "Overage charges", type: "dollars", used: ub.overageCharges });
    }
  }

  const overageStatus = body.overageConfiguration?.overageStatus;
  if (typeof overageStatus === "string") {
    metrics.push({ label: "Pay-per-use", type: "text", value: titleCase(overageStatus.replace(/_/g, " ")) });
  }

  return { status: "ok", plan, metrics };
}
