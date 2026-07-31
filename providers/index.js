// Provider registry. To add a provider, create a module exporting
// { id, name, fetchUsage() } and list it here. fetchUsage() returns:
//   { status: "ok",            plan?, metrics: [...] }
//   { status: "error",         plan?, error: "human-readable message" }
//   { status: "no-credentials", hint: "how to log in" }
//
// Metric shapes:
//   { label, type: "percent", used, resetsAt?, windowMs? }   // 0–100 meter
//   { label, type: "dollars", used, limit? }                  // spend meter/value
//   { label, type: "count",   value, unit, note? }            // plain value
//   { label, type: "text",    value }                          // plain text

import * as claude from "./claude.js";
import * as codex from "./codex.js";
import * as grok from "./grok.js";
import * as kiro from "./kiro.js";

export const providers = [claude, codex, grok, kiro];

export async function fetchAll() {
  const results = await Promise.all(
    providers.map(async (p) => {
      try {
        const data = await p.fetchUsage();
        return { id: p.id, name: p.name, metrics: [], ...data };
      } catch (err) {
        return { id: p.id, name: p.name, status: "error", metrics: [], error: String(err?.message ?? err) };
      }
    })
  );
  return { fetchedAt: new Date().toISOString(), providers: results };
}
