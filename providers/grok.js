// Grok provider — reads the Grok CLI login from ~/.grok/auth.json and fetches the
// weekly shared-pool usage from the same billing endpoint the Grok CLI calls.
//
// Endpoint/header/response knowledge ported from OpenUsage (MIT, © Robin Ebers):
// https://github.com/robinebers/openusage — Sources/OpenUsage/Providers/Grok/
//
// Unlike Claude/Codex, Grok access tokens live only a few hours, so a read-only
// approach would show "expired" most of the time. We mirror the Grok CLI (and
// OpenUsage): refresh via auth.x.ai and write the rotated tokens back to
// auth.json — but ONLY when the file is writable, because discarding a rotated
// refresh token would break the CLI's own login. Mount ~/.grok read-write in
// Docker to enable this; read-only mounts fall back to "run grok to refresh".

import { readFile, writeFile, access, constants } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const CREDITS_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const SETTINGS_URL = "https://cli-chat-proxy.grok.com/v1/settings";
const REFRESH_URL = "https://auth.x.ai/oauth2/token";
const DEFAULT_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const WEEKLY_PERIOD_TYPE = "USAGE_PERIOD_TYPE_WEEKLY";
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

export const id = "grok";
export const name = "Grok";

function authPath() {
  const home = process.env.GROK_HOME || path.join(os.homedir(), ".grok");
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

function entryExpiryMs(entry, token) {
  const fromJwt = jwtExpiryMs(token);
  if (fromJwt) return fromJwt;
  const raw = entry.expires_at || entry.expires;
  if (typeof raw === "string") {
    const ms = new Date(raw).getTime();
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

function clientIdFor(entryKey, entry) {
  if (typeof entry.oidc_client_id === "string" && entry.oidc_client_id.trim()) {
    return entry.oidc_client_id.trim();
  }
  const last = entryKey.split("::").pop()?.trim();
  return last || DEFAULT_CLIENT_ID;
}

async function refreshAndPersist(file, auth, entryKey, entry) {
  // Refuse to refresh unless we can write the rotated tokens back — a rotated
  // refresh token that only lives in our memory would break `grok` itself.
  try {
    await access(file, constants.W_OK);
  } catch {
    return { error: "Token expired and auth.json is read-only. Run `grok` once, or mount ~/.grok read-write to let the board refresh it." };
  }

  const refreshToken = (entry.refresh_token || entry.refresh || "").trim();
  if (!refreshToken) {
    return { error: "Token expired and no refresh token found. Run `grok login`." };
  }

  let res;
  try {
    res = await fetch(REFRESH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientIdFor(entryKey, entry),
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { error: "Could not reach auth.x.ai to refresh the token." };
  }
  if (!res.ok) {
    return { error: "Grok session expired. Run `grok login` again." };
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return { error: "Invalid refresh response from auth.x.ai." };
  }
  if (!body.access_token) {
    return { error: "Grok session expired. Run `grok login` again." };
  }

  // Update only this entry's fields, preserving everything else in the file
  // (other accounts' entries included) — mirrors OpenUsage's save().
  const updated = { ...(auth[entryKey] ?? {}) };
  updated.key = body.access_token;
  if (body.refresh_token) updated.refresh_token = body.refresh_token;
  if (body.id_token) updated.id_token = body.id_token;
  if (typeof body.expires_in === "number") {
    updated.expires_at = new Date(Date.now() + body.expires_in * 1000).toISOString();
  }
  const next = { ...auth, [entryKey]: updated };
  try {
    await writeFile(file, JSON.stringify(next, null, 2));
  } catch {
    return { error: "Refreshed the token but could not write auth.json — refusing to continue without persisting it. Run `grok` once instead." };
  }
  return { token: body.access_token };
}

function grokHeaders(token) {
  return {
    Authorization: `Bearer ${token.trim()}`,
    "X-XAI-Token-Auth": "xai-grok-cli",
    Accept: "application/json",
    "User-Agent": "ai-usage-board",
  };
}

function mapCreditsConfig(body) {
  const config = body?.config;
  const period = config?.currentPeriod;
  if (!config || !period?.type) return { error: "Grok billing response changed." };

  const metrics = [];
  if (period.type === WEEKLY_PERIOD_TYPE) {
    // proto-JSON drops zero-valued fields: an absent creditUsagePercent means 0%.
    const pct = typeof config.creditUsagePercent === "number" ? config.creditUsagePercent : 0;
    const start = new Date(period.start).getTime();
    const end = new Date(period.end).getTime();
    metrics.push({
      label: "Weekly limit",
      type: "percent",
      used: Math.min(100, Math.max(0, pct)),
      resetsAt: Number.isNaN(end) ? null : new Date(end).toISOString(),
      windowMs: Number.isNaN(end - start) ? null : end - start,
    });
  }
  const cap = typeof config.onDemandCap?.val === "number" ? config.onDemandCap.val : 0;
  metrics.push({
    label: "Pay as you go",
    type: "text",
    value: cap > 0 ? `${cap} cap` : "Disabled",
  });
  return { metrics };
}

export async function fetchUsage() {
  const file = authPath();
  let auth;
  try {
    auth = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return { status: "no-credentials", hint: "Log in with the Grok CLI (`grok login`) on this machine." };
  }

  const entries = Object.entries(auth).filter(([, e]) => typeof e?.key === "string" && e.key.trim());
  if (!entries.length) {
    return { status: "no-credentials", hint: "auth.json has no usable login. Run `grok login`." };
  }

  const [entryKey, entry] = entries[0];
  let token = entry.key.trim();

  const expiry = entryExpiryMs(entry, token);
  if (expiry && expiry - Date.now() <= REFRESH_BUFFER_MS) {
    const refreshed = await refreshAndPersist(file, auth, entryKey, entry);
    if (refreshed.error) return { status: "error", error: refreshed.error };
    token = refreshed.token;
  }

  const fetchBoth = async (tok) => {
    const [credits, settings] = await Promise.all([
      fetch(CREDITS_URL, { headers: grokHeaders(tok), signal: AbortSignal.timeout(10_000) }),
      fetch(SETTINGS_URL, { headers: grokHeaders(tok), signal: AbortSignal.timeout(10_000) }).catch(() => null),
    ]);
    return { credits, settings };
  };

  let credits, settings;
  try {
    ({ credits, settings } = await fetchBoth(token));
    // A 401/403 on a token that looked valid: one refresh-and-retry, like upstream.
    if (credits.status === 401 || credits.status === 403) {
      const refreshed = await refreshAndPersist(file, auth, entryKey, entry);
      if (refreshed.error) return { status: "error", error: refreshed.error };
      token = refreshed.token;
      ({ credits, settings } = await fetchBoth(token));
    }
  } catch {
    return { status: "error", error: "Could not reach cli-chat-proxy.grok.com." };
  }

  if (credits.status === 401 || credits.status === 403) {
    return { status: "error", error: "Grok session expired. Run `grok login` again." };
  }
  if (!credits.ok) {
    return { status: "error", error: `Billing request failed (HTTP ${credits.status}).` };
  }

  let body;
  try {
    body = await credits.json();
  } catch {
    return { status: "error", error: "Invalid response from billing endpoint." };
  }

  const mapped = mapCreditsConfig(body);
  if (mapped.error) return { status: "error", error: mapped.error };

  let plan = null;
  if (settings?.ok) {
    try {
      const s = await settings.json();
      if (typeof s.subscription_tier_display === "string" && s.subscription_tier_display.trim()) {
        plan = s.subscription_tier_display.trim();
      }
    } catch { /* plan is optional */ }
  }

  return { status: "ok", plan, metrics: mapped.metrics };
}
