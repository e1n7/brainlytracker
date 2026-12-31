import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SLACK_SIGNING_SECRET = Deno.env.get("SLACK_SIGNING_SECRET")!;
const SLACK_BOT_TOKEN = Deno.env.get("SLACK_BOT_TOKEN")!;
const AUTO_SYNC_SECRET = Deno.env.get("AUTO_SYNC_SECRET") || "";
const PUBLIC_APP_URL = (Deno.env.get("PUBLIC_APP_URL") || `${SUPABASE_URL}/functions/v1/brainly-tracker`).replace(/\/$/, "");
const FUNCTION_URL = `${SUPABASE_URL}/functions/v1/brainly-tracker`;
const REST_URL = `${SUPABASE_URL}/rest/v1`;
const headers = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" };

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { ...extra, "Content-Type": "application/json" } });
const html = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/html; charset=UTF-8", "x-content-type-options": "nosniff" } });
const db = async (path: string, init: RequestInit = {}) => {
  const response = await fetch(`${REST_URL}/${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  if (!response.ok) throw new Error(`Database request failed: ${response.status}`);
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
};
const nowIso = () => new Date().toISOString();
const escapeHtml = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const userRow = async (slackId: string) => (await db(`ambassadors?slack_id=eq.${encodeURIComponent(slackId)}&select=*`))[0] || null;
const profileHost = (hostname: string) => /(^|\.)brainly\.(ph|com|co\.uk|in|id|pl|es|pt|ro|ru|tr|de|fr|it|br)$/i.test(hostname);
function cleanBrainlyUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !profileHost(url.hostname) || !url.pathname.includes("/profile/")) throw new Error();
    return `${url.origin}${url.pathname}`;
  } catch { throw new Error("Please send your Brainly profile link like this: https://brainly.ph/app/profile/44277290"); }
}
function normalizeProfileUrl(value: string) {
  return String(value || "").replace(/\/$/, "").replace(/\/answers$/, "").replace(/\/$/, "");
}
function brainlyUidFromUrl(value: string) {
  const match = String(value || "").match(/\/profile\/(\d+)/);
  return match ? match[1] : null;
}
async function findAmbassadorByProfile(profileUrl: string) {
  const target = normalizeProfileUrl(profileUrl);
  const uid = brainlyUidFromUrl(target);
  if (!uid) return null;
  const rows: any[] = await db(`ambassadors?profile_url=like.*${encodeURIComponent(uid)}*&select=*&limit=10`);
  return (rows || []).find((row) => normalizeProfileUrl(row.profile_url || "") === target) || null;
}
const COMPACT_UNITS: Record<string, number> = { K: 1_000, M: 1_000_000, B: 1_000_000_000 };
function decodeEntities(value: string) { return value.replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">"); }
function compactToNumber(raw: string, unit = "") { const number = Number(raw.replace(/\s/g, "").replace(/,/g, "")); return Number.isFinite(number) ? Math.round(number * (COMPACT_UNITS[unit.toUpperCase()] || 1)) : null; }
const COUNT_PATTERN = String.raw`(\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*([KMB])?`;
function parseBrainlyAnswerCount(source: string) {
  const text = String(source || "");
  const fromMatch = (match: RegExpMatchArray | null, src: string) => {
    if (!match) return null;
    const count = compactToNumber(match[1], match[2] || "");
    return count === null ? null : { count, approximate: Boolean(match[2]), source: src };
  };
  const tabParsed = fromMatch(text.match(new RegExp(`data-testid=["']profile_page_answers_tab["'][^>]*>\\s*answers\\s+${COUNT_PATTERN}`, "i")), "profile-tab");
  if (tabParsed) return tabParsed;
  for (const pattern of [/["'](?:answersCount|answerCount|totalAnswers)["']\s*:\s*["']?(\d+)/i, /(?:answersCount|answerCount|totalAnswers)\s*[:=]\s*["']?(\d+)/i]) {
    const match = text.match(pattern);
    if (match) return { count: Number(match[1]), approximate: false, source: "embedded-data" };
  }
  const sidebarParsed = fromMatch(text.match(new RegExp(`data-testid=["']user_info_stats_item["'][\\s\\S]*?<h2[^>]*>\\s*answers\\s*<\\/h2>[\\s\\S]*?data-testid=["']user_info_stats_item_count["'][^>]*>\\s*${COUNT_PATTERN}`, "i")), "visible-profile-stats");
  if (sidebarParsed) return sidebarParsed;
  const visible = decodeEntities(text.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\u00a0/g, " ").replace(/\s+/g, " ");
  return fromMatch(visible.match(new RegExp(`\\banswers\\b\\s*[:\\-]?\\s*${COUNT_PATTERN}`, "i")), "visible-profile-stats");
}
async function fetchBrainlyCount(profileUrl: string) {
  const response = await fetch(profileUrl, { headers: { Accept: "text/html,application/xhtml+xml", "User-Agent": "BrainlyTracker/1.0 (public-profile-sync)" } });
  if (!response.ok) throw new Error(`Brainly returned HTTP ${response.status}`);
  const parsed = parseBrainlyAnswerCount(await response.text());
  if (!parsed) throw new Error("We could not read your Brainly profile yet. Please try updating from your browser with /answers sync.");
  return parsed;
}
function parseAnsweredAt(text: unknown, now = new Date()) {
  if (!text) return null;
  const value = String(text).toLowerCase();
  const dotted = value.match(/(\d{4})-(\d{1,2})-(\d{1,2})/) || value.match(/(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})/);
  if (dotted) {
    let year = 0, month = 0, day = 0;
    if (dotted[1].length === 4) { year = Number(dotted[1]); month = Number(dotted[2]); day = Number(dotted[3]); }
    else {
      const a = Number(dotted[1]), b = Number(dotted[2]); year = Number(dotted[3]);
      if (a > 12 && b <= 12) { day = a; month = b; } else if (b > 12 && a <= 12) { day = b; month = a; } else { day = a; month = b; }
    }
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return new Date(Date.UTC(year, month - 1, day, 12)).toISOString();
  }
  if (/just now/.test(value)) return now.toISOString();
  if (/yesterday/.test(value)) return new Date(now.getTime() - 129_600_000).toISOString();
  if (/\btoday\b/.test(value)) return now.toISOString();
  const dayMs = 86_400_000;
  const numeric = value.match(/(\d+)\s+(second|minute|hour|day|week|month)s?\s+ago/);
  if (numeric) {
    const n = Number(numeric[1]);
    const ms = numeric[2] === "second" ? n * 1_000 : numeric[2] === "minute" ? n * 60_000 : numeric[2] === "hour" ? n * 3_600_000 : numeric[2] === "day" ? (n + 0.5) * dayMs : numeric[2] === "week" ? (n * 7 + 3) * dayMs : (n * 30 + 15) * dayMs;
    return new Date(now.getTime() - ms).toISOString();
  }
  const worded = value.match(/\ban?\s+(second|minute|hour|day|week|month)\s+ago\b/);
  if (worded) {
    const ms = worded[1] === "second" ? 1_000 : worded[1] === "minute" ? 60_000 : worded[1] === "hour" ? 3_600_000 : worded[1] === "day" ? 1.5 * dayMs : worded[1] === "week" ? 10 * dayMs : 45 * dayMs;
    return new Date(now.getTime() - ms).toISOString();
  }
  const absoluteText = String(text);
  const absolute = absoluteText.match(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:,\s*\d{4})?\b/i) || absoluteText.match(/\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s*,?\s*\d{4})?\b/i);
  if (absolute) {
    const parsedDate = new Date(absolute[0]);
    if (!Number.isNaN(parsedDate.getTime())) {
      if (!/\d{4}/.test(absolute[0])) {
        parsedDate.setFullYear(now.getFullYear());
        if (parsedDate.getTime() > now.getTime()) parsedDate.setFullYear(now.getFullYear() - 1);
      }
      return parsedDate.toISOString();
    }
  }
  return null;
}
async function hashText(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function saveActivities(row: any, profileUrl: string, activities: unknown, capturedAt: string) {
  if (!Array.isArray(activities) || !activities.length) return 0;
  const seen = new Set<string>();
  const payload: any[] = [];
  const exactIso = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return null;
    if (parsed.getTime() < Date.parse("2000-01-01T00:00:00Z") || parsed.getTime() > Date.now() + 86_400_000) return null;
    return parsed.toISOString();
  };
  for (const item of activities.slice(0, 10000)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const dateText = typeof record.dateText === "string" ? record.dateText : "";
    const questionId = typeof record.questionId === "string" && /^\d+$/.test(record.questionId) ? record.questionId : null;
    const exactAt = exactIso(record.answeredAt);
    const answeredAt = exactAt || parseAnsweredAt(dateText);
    if (!answeredAt) continue;
    const activityText = typeof record.text === "string" ? record.text.replace(/\s+/g, " ").trim().slice(0, 1000) : "";
    const dedupeKey = questionId ? `q:${questionId}` : `t:${await hashText(activityText.slice(0, 500))}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    payload.push({
      slack_id: row.slack_id,
      profile_url: profileUrl,
      activity_key: await hashText(`${profileUrl}|${dedupeKey}`),
      answered_at: answeredAt,
      _exact: Boolean(exactAt),
      activity_text: activityText,
      captured_at: capturedAt,
    });
  }
  if (!payload.length) return 0;
  // Preserve the first stored date for keys we already have, so a later
  // relative-label estimate can never overwrite an exact timestamp.
  // Only rows that are new, or whose stored date is still an estimate being
  // upgraded by an exact timestamp in this sync, are sent to the upsert.
  let processed = 0;
  for (let offset = 0; offset < payload.length; offset += 500) {
    const batch = payload.slice(offset, offset + 500);
    try {
      const keys = batch.map((entry) => entry.activity_key);
      const existing: any[] = await db(`brainly_activities?slack_id=eq.${encodeURIComponent(row.slack_id)}&activity_key=in.(${keys.join(",")})&select=activity_key,answered_at&limit=500`);
      const stored = new Map<string, string>();
      for (const existingRow of existing || []) stored.set(existingRow.activity_key, existingRow.answered_at);
      const filtered = batch.filter((entry) => {
        const current = stored.get(entry.activity_key);
        if (!current) return true;
        const incomingExact = exactIso(entry.answered_at);
        const incomingIsExact = entry._exact === true;
        if (!incomingIsExact) return false;
        return incomingExact !== null && new Date(incomingExact).getTime() !== new Date(current).getTime();
      });
      for (const entry of filtered) delete entry._exact;
      if (filtered.length) {
        await db("brainly_activities?on_conflict=slack_id,activity_key", {
          method: "POST",
          headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify(filtered),
        });
      }
    } catch {
      // If the existing-key lookup is unavailable, still save this batch.
      for (const entry of batch) delete entry._exact;
      await db("brainly_activities?on_conflict=slack_id,activity_key", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(batch),
      });
    }
    processed += batch.length;
  }
  return processed;
}
async function hashToken(token: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function issueToken(slackId: string, targetProfileUrl: string | null = null) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const expiresAt = new Date(Date.now() + 30 * 60000).toISOString();
  const body: Record<string, unknown> = { sync_token_hash: await hashToken(token), sync_token_expires_at: expiresAt, updated_at: nowIso(), sync_target_profile_url: null };
  if (targetProfileUrl) body.sync_target_profile_url = normalizeProfileUrl(targetProfileUrl);
  await db(`ambassadors?slack_id=eq.${encodeURIComponent(slackId)}`, { method: "PATCH", body: JSON.stringify(body) });
  return { token, expiresAt, targetProfileUrl: targetProfileUrl ? normalizeProfileUrl(targetProfileUrl) : null };
}
async function rowForToken(token: string) {
  if (!token) return null;
  const hash = await hashToken(token);
  const row = (await db(`ambassadors?sync_token_hash=eq.${encodeURIComponent(hash)}&select=*`))[0] || null;
  return row && row.sync_token_expires_at && Date.parse(row.sync_token_expires_at) > Date.now() ? row : null;
}
async function saveSync(row: any, url: string, count: number, name: string | null = null, syncDays = 90) {
  const syncedAt = nowIso();
  await db(`ambassadors?slack_id=eq.${encodeURIComponent(row.slack_id)}`, { method: "PATCH", body: JSON.stringify({ profile_url: url, brainly_name: name, brainly_count: count, synced_at: syncedAt, sync_days: syncDays, sync_error: null, sync_token_hash: null, sync_token_expires_at: null, updated_at: syncedAt }) });
  await db("brainly_syncs", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ slack_id: row.slack_id, profile_url: url, brainly_name: name, brainly_count: count, synced_at: syncedAt }) });
}
async function resetLinkedProfile(slackId: string, profileUrl: string) {
  const current = await userRow(slackId);
  if (!current || normalizeProfileUrl(current.profile_url || "") === normalizeProfileUrl(profileUrl)) return false;
  await db(`brainly_activities?slack_id=eq.${encodeURIComponent(slackId)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
  return true;
}
async function automaticSync() {
  const rows = await db("ambassadors?profile_url=not.is.null&select=slack_id,profile_url,brainly_name&order=slack_id&limit=500");
  const results = [];
  for (const row of rows) {
    try {
      const parsed = await fetchBrainlyCount(row.profile_url);
      await saveSync(row, row.profile_url, parsed.count, row.brainly_name || null, 90);
      results.push({ slack_id: row.slack_id, count: parsed.count, approximate: parsed.approximate, source: parsed.source, ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown sync error";
      await db(`ambassadors?slack_id=eq.${encodeURIComponent(row.slack_id)}`, { method: "PATCH", body: JSON.stringify({ sync_error: message, updated_at: nowIso() }) });
      results.push({ slack_id: row.slack_id, ok: false, error: message });
    }
  }
  return { ok: true, synced: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length, results };
}
async function sendSlackMessage(channel: string, text: string) {
  const response = await fetch("https://slack.com/api/chat.postMessage", { method: "POST", headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}`, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ channel, text }) });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(`Slack reminder failed: ${result.error || response.status}`);
}
async function sendReminders() {
  const rows = await db("ambassadors?profile_url=not.is.null&select=slack_id,profile_url,synced_at,last_reminder_at&order=slack_id&limit=500");
  const now = Date.now();
  const dueBefore = now - 7 * 86400000;
  const reminderAgainAfter = now - 86400000;
  const results = [];
  for (const row of rows) {
    const due = !row.synced_at || Date.parse(row.synced_at) < dueBefore;
    const canRemind = !row.last_reminder_at || Date.parse(row.last_reminder_at) < reminderAgainAfter;
    if (!due || !canRemind) continue;
    try {
      const token = await issueToken(row.slack_id);
      const link = `${PUBLIC_APP_URL}/sync.html?token=${encodeURIComponent(token.token)}`;
      await sendSlackMessage(row.slack_id, `Hi! Time to update your Brainly answers.\n\n1. Tap this link: ${link}\n2. Drag the blue button to your bookmarks bar\n3. Open your Brainly profile and click that bookmark - it loads more answers and syncs by itself\n\nDone! Your count will update everywhere.`);
      await db(`ambassadors?slack_id=eq.${encodeURIComponent(row.slack_id)}`, { method: "PATCH", body: JSON.stringify({ last_reminder_at: nowIso(), updated_at: nowIso() }) });
      results.push({ slack_id: row.slack_id, reminded: true });
    } catch (error) {
      results.push({ slack_id: row.slack_id, reminded: false, error: error instanceof Error ? error.message : "Unknown reminder error" });
    }
  }
  return { ok: true, reminders: results };
}
const periods: Record<string, { days: number; label: string }> = { week: { days: 7, label: "the last 7 days" }, "2 weeks": { days: 14, label: "the last 14 days" }, month: { days: 30, label: "the last 30 days" }, "2 months": { days: 60, label: "the last 60 days" }, "3 months": { days: 90, label: "the last 90 days" } };
async function progress(days: number) {
  const end = new Date();
  const start = new Date(end.getTime() - days * 86400000);
  const rows = await db(`brainly_activities?answered_at=gte.${encodeURIComponent(start.toISOString())}&answered_at=lt.${encodeURIComponent(end.toISOString())}&select=slack_id,profile_url,answered_at&order=slack_id,answered_at&limit=10000`);
  const ambassadors = await db("ambassadors?select=slack_id,brainly_name,brainly_count,sync_days,synced_at&limit=500");
  const profiles = new Map<string, any>(ambassadors.map((row: any) => [row.slack_id, row]));
  const grouped = new Map<string, any[]>();
  for (const row of rows) {
    const profile = profiles.get(row.slack_id);
    if (!profile?.profile_url || normalizeProfileUrl(row.profile_url || "") !== normalizeProfileUrl(profile.profile_url)) continue;
    grouped.set(row.slack_id, [...(grouped.get(row.slack_id) || []), row]);
  }
  return [...grouped.entries()].map(([slack_id, activities]) => { const profile = profiles.get(slack_id); const syncDays = profile?.sync_days ?? (profile?.synced_at ? 90 : 0); return { slack_id, total: activities.length, has_baseline: true, brainly_name: profile?.brainly_name || null, brainly_count: Number(profile?.brainly_count || 0), sync_days: Number(syncDays) }; }).sort((a, b) => b.total - a.total || b.brainly_count - a.brainly_count || a.slack_id.localeCompare(b.slack_id)).slice(0, 15);
}
function periodFor(parts: string[]) { return periods[parts.join(" ").toLowerCase()] || null; }
function recommendedSyncDays(days: number) { return days <= 7 ? 7 : days <= 30 ? 30 : days <= 60 ? 60 : 90; }
function coverageLabel(days: number) { return days >= 90 ? "3 months" : `${days} days`; }
function syncPeriodFor(parts: string[]) {
  if (!parts.length) return { days: 90, label: "3 months" };
  const normalized = parts.join(" ").toLowerCase();
  const aliases: Record<string, { days: number; label: string }> = {
    week: { days: 7, label: "7 days" },
    "7 days": { days: 7, label: "7 days" },
    month: { days: 30, label: "30 days" },
    "30 days": { days: 30, label: "30 days" },
    "2 months": { days: 60, label: "60 days" },
    "60 days": { days: 60, label: "60 days" },
    "3 months": { days: 90, label: "3 months" },
    "90 days": { days: 90, label: "3 months" },
  };
  return aliases[normalized] || null;
}
function ephemeral(text: string) { return { response_type: "ephemeral", text }; }
async function slackVerify(req: Request, raw: string) {
  const timestamp = req.headers.get("x-slack-request-timestamp") || "0";
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const base = `v0:${timestamp}:${raw}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SLACK_SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(base));
  const expected = `v0=${[...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  return expected === req.headers.get("x-slack-signature");
}
function tutorialUrl() { return `${PUBLIC_APP_URL}/tutorial.html`; }
function syncPage(row: any, token: string, expiresAt: string, syncDays = 90) {
  const countText = row?.brainly_count === null || row?.brainly_count === undefined ? "No answers saved yet. This page will save them for you." : `Your saved answers: ${Number(row.brainly_count).toLocaleString()}`;
  const syncedText = row?.synced_at ? `Last updated ${escapeHtml(new Date(row.synced_at).toLocaleString())}.` : "Not updated yet.";
  const syncLabel = syncDays === 90 ? "3 months" : `${syncDays} days`;
  const errorText = row?.sync_error ? `<p style="color:#8a1c1c">Last try hit a problem: ${escapeHtml(row.sync_error)}</p>` : "";
  const endpoint = `${FUNCTION_URL}/api/sync`;
  const bookmarklet = `javascript:(()=>{const t=${JSON.stringify(token)},u=location.href.split(String.fromCharCode(35))[0],e=${JSON.stringify(endpoint)},sd=${Number(syncDays)};const sleep=ms=>new Promise(r=>setTimeout(r,ms));const norm=x=>(x||'').replace(/\\u00a0/g,' ').replace(/\\s+/g,' ').trim();const ageDays=x=>{const t=norm(x).toLowerCase();let m=t.match(/(\\d{1,2})[.\\/-](\\d{1,2})[.\\/-](\\d{4})/);if(m){const a=Number(m[1]),b=Number(m[2]),y=Number(m[3]);let dd=a,mm=b;if(b>12&&12>=a){dd=b;mm=a}if(mm>=1&&12>=mm&&dd>=1&&31>=dd){const now=new Date();const d=new Date(Date.UTC(y,mm-1,dd,12));return Math.max(0,Math.floor((now-d)/864e5))}}if(/just now|today/.test(t))return 0;if(/yesterday/.test(t))return 1;m=t.match(/(\\d+)\\s+(second|minute|hour|day|week|month)s?\\s+ago/);if(m){const n=Number(m[1]),u=m[2];return u==='second'||u==='minute'||u==='hour'?0:u==='day'?n+0.5:u==='week'?n*7+3:n*30+15}m=t.match(/an?\\s+(second|minute|hour|day|week|month)\\s+ago/);if(m){const u=m[1];return u==='second'||u==='minute'||u==='hour'?0:u==='day'?1.5:u==='week'?10:45}m=t.match(/\\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\s+(\\d{1,2})/);if(m){const mon={jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11}[m[1]];const now=new Date();let d=new Date(now.getFullYear(),mon,Number(m[2]));if(d>now)d.setFullYear(now.getFullYear()-1);return Math.floor((now-d)/864e5)}return null};const datePat=/(just now|yesterday|today|\\d{1,2}[.\\/-]\\d{1,2}[.\\/-]\\d{4}|an?\\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?)\\s+ago|\\d+\\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?)\\s+ago|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\s+\\d{1,2}(?:,?\\s*\\d{4})?)/i;const cardDate=c=>{const h=c.querySelector('[data-testid="user_profile_content_header"]');if(h){const s=h.querySelector('.sg-breadcrumb-list__element span');const st=s?norm(s.textContent||''):'';if(st&&datePat.test(st))return st;const hm=norm(h.innerText||'').match(datePat);if(hm)return hm[0]}const m=norm(c.innerText||'').match(datePat);return m?m[0]:null};const pastLimit=()=>{const items=[...document.querySelectorAll('[data-testid="user_profile_content_list_item"]')];if(!items.length)return false;const last=items[items.length-1];const d=cardDate(last);const a=d?ageDays(d):ageDays(last.innerText||last.textContent||'');return a!==null&&a>sd};const findBtn=()=>{const tb=document.querySelector('[data-testid="user_profile_load_more_button"]');if(tb&&(tb.offsetParent!==null||tb.getClientRects().length>0))return tb;return [...document.querySelectorAll('button,a,[role=button]')].find(b=>{const x=norm(b.innerText||b.textContent||'');return /^(show|load)\\s+more$/i.test(x)&&b.offsetParent!==null})};const banner=msg=>{const d=document.getElementById('bt-sync-banner');if(d){d.textContent=msg;return}const n=document.createElement('div');n.id='bt-sync-banner';n.setAttribute('style','position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:2147483647;background:'+String.fromCharCode(35)+'1a6fc0;color:'+String.fromCharCode(35)+'fff;font:600 15px system-ui,sans-serif;padding:12px 20px;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.35)');n.textContent=msg;document.body.appendChild(n)};const readCount=()=>{const tab=norm((document.querySelector('[data-testid="profile_page_answers_tab"]')||{}).textContent||'');const tm=tab.match(/answers\\s+([\\d][\\d,. ]*?)\\s*([KMB])?$/i);const raw=tm?tm[1]:null;let count=null,approximate=false;const parse=v=>{const rm=v.trim().match(/^([\\d][\\d,. ]*?)\\s*([KMB])?$/i);if(!rm)return null;const n=Number(rm[1].replace(/[,. ]/g,''));const mult=rm[2]?{K:1e3,M:1e6,B:1e9}[rm[2].toUpperCase()]:1;return Number.isFinite(n)?{count:Math.round(n*mult),approximate:Boolean(rm[2])}:null};if(raw){const p=parse(raw);if(p){count=p.count;approximate=p.approximate}}if(count===null){const s=norm((document.body&&document.body.innerText)||'');const m=s.match(/\\banswers\\b\\s*[:\\-]?\\s*([\\d][\\d,. ]*)\\s*([KMB])?\\b/i);if(m){const p=parse(m[1]+' '+(m[2]||''));if(p){count=p.count;approximate=p.approximate}}}return{count,approximate}};const readActs=()=>{const acts=[];document.querySelectorAll('[data-testid="user_profile_content_list_item"]').forEach(c=>{const h=c.querySelector('[data-testid="user_profile_content_header"]');if(!h)return;const x=norm(c.innerText||'');if(!/\\banswered\\b/i.test(x))return;const a=h.querySelector('a[data-testid="user_profile_content_header_question_link"]'),href=(a&&a.getAttribute('href'))||'',qm=href.match(/\\/question\\/(\\d+)/),dt=cardDate(c);if(dt||qm)acts.push({text:x.slice(0,1800),dateText:dt,questionId:qm?qm[1]:null})});return acts};const profileUid=(()=>{const m=location.href.match(/\\/profile\\/(\\d+)/);return m?m[1]:null})();const profileNick=(()=>{const t=(document.title||'').match(/^(.+?)\\s*-\\s*brainly/i);return t?norm(t[1]):null})();const exactFromHtml=(html,uid,nick)=>{try{const s=String(html||'');const ki=s.indexOf('window.jsData.question');if(0>ki)return null;const bi=s.indexOf('{',ki);if(0>bi)return null;let depth=0,inStr=false,esc=false,end=-1;for(let i=bi;s.length>i;i++){const ch=s[i];if(esc){esc=false;continue}if(ch==='\\\\'){esc=true;continue}if(ch==='"'){inStr=!inStr;continue}if(inStr)continue;if(ch==='{')depth++;else if(ch==='}'){depth--;if(depth===0){end=i;break}}}if(0>end)return null;const obj=JSON.parse(s.slice(bi,end+1));const arr=obj&&obj.answers;if(!arr||!arr.length)return null;let pick=null;for(const a of arr){if(!a||!a.created)continue;if(uid&&a.userId!=null&&String(a.userId)===uid){pick=a;break}if(!pick&&nick&&a.user&&a.user.nick&&String(a.user.nick).toLowerCase()===String(nick).toLowerCase())pick=a}if(!pick&&!uid&&!nick&&arr.length===1&&arr[0]&&arr[0].created)pick=arr[0];return pick&&pick.created?pick.created:null}catch(e){return null}};const fetchExact=async(qid,uid,nick)=>{try{const ctl=('AbortController' in window)?new AbortController():null;const to=ctl?setTimeout(()=>ctl.abort(),15000):null;const init={credentials:'include',headers:{Accept:'text/html'}};if(ctl)init.signal=ctl.signal;const r=await fetch(location.origin+'/question/'+qid,init);if(to)clearTimeout(to);if(!r.ok)return null;return exactFromHtml(await r.text(),uid,nick)}catch(e){return null}};const enrichActs=async(acts,uid,nick,done)=>{const todo=acts.filter(a=>a.questionId);let idx=0,doneN=0;const worker=async()=>{while(todo.length>idx){const a=todo[idx++];const ex=await fetchExact(a.questionId,uid,nick);if(ex)a.answeredAt=ex;doneN++;if(done)done(doneN,todo.length)}};const pool=[];const conc=Math.min(4,todo.length);for(let k=0;conc>k;k++)pool.push(worker());await Promise.all(pool);return acts};(async()=>{try{banner('Updating your answers...');let clicks=0,stale=0,prev=-1;while(true){if(pastLimit())break;const b=findBtn();if(!b)break;b.scrollIntoView({block:'center'});b.click();clicks++;banner('Loading more answers... ('+clicks+' loaded)');await sleep(1200);const after=document.querySelectorAll('[data-testid="user_profile_content_list_item"]').length;if(after>prev)stale=0;else stale++;prev=after;if(stale>=2||pastLimit())break}await sleep(600);const{count,approximate}=readCount();if(count===null||!Number.isSafeInteger(count)){banner('We could not see your answer count yet. Wait for your profile to fully load, then click the bookmark again.');await sleep(4000);const d=document.getElementById('bt-sync-banner');if(d)d.remove();return}const acts=readActs();await enrichActs(acts,profileUid,profileNick,(dN,tot)=>banner('Checking the exact date of each answer... ('+dN+' of '+tot+')'));const r=await fetch(e,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:t,profileUrl:u,count,approximate,syncDays:sd,activities:acts})});const j=await r.json().catch(()=>({}));banner(j.message||j.error||'Done! Your answers are saved.');await sleep(4500);const d=document.getElementById('bt-sync-banner');if(d)d.remove()}catch(err){banner('Sync hit a problem. Please click the bookmark again.');await sleep(4000);const d=document.getElementById('bt-sync-banner');if(d)d.remove()}})()})()`;
  return `<!doctype html><meta name="viewport" content="width=device-width"><title>Brainly Tracker Sync</title><style>body{font:16px system-ui;max-width:680px;margin:40px auto;padding:0 20px;line-height:1.6;background:#f2f5f8;color:#1c2530}.card{background:#fff;border-radius:18px;padding:28px 30px;box-shadow:0 8px 30px #1c253018}h1{margin-top:0;color:#155e9e}a{color:#155e9e;font-weight:700}a.btn{display:inline-block;background:#1a6fc0;color:#fff;padding:12px 18px;border-radius:7px;text-decoration:none}.note{background:#e9f1f8;border-radius:10px;padding:12px 16px}</style><div class="card"><h1>Update your answers</h1><p>${countText}</p><p>${syncedText}</p>${errorText}<p>Sync range for this button: <strong>${syncLabel}</strong>.</p><p>Almost there! Just 3 quick steps:</p><ol><li><strong>Drag</strong> the blue button below to your bookmarks bar (at the top of your browser).</li><li><strong>Open</strong> your Brainly profile page and wait for it to load.</li><li><strong>Click</strong> the bookmark you just saved. It loads more answers and syncs by itself - no need to click "Show more" yourself.</li></ol><p>That is it - we will save your answers for you. No typing needed.</p><p><a class="btn" href="${escapeHtml(bookmarklet)}">Update my answers</a></p><p class="note">This link works for 30 minutes. It only looks at your public profile page - it never asks for your password.</p><p><a href="${escapeHtml(tutorialUrl())}">See the easy guide</a></p></div>`;
}
async function commandResponse(command: Record<string, string>) {
  const userId = command.user_id;
  const args = (command.text || "").trim().split(/\s+/).filter(Boolean);
  const sub = (args[0] || "").toLowerCase();
  if (sub === "help") return ephemeral(`*Brainly Tracker - what you can do*\n\n- First time? Send your profile: \`/answers link <your Brainly profile link>\`\n- Check another profile without replacing yours: \`/answers link <other Brainly profile link>\`\n- If an old link replaced yours, restore it: \`/answers link own <your Brainly profile link>\`\n- Update your answers now: \`/answers sync [7 days|30 days|60 days|3 months]\`\n- See your latest count: \`/answers\`\n- Answers this week or month: \`/answers week\` or \`/answers month\`\n- Team ranking: \`/answers leaderboard\`\n\nEasy guide: ${tutorialUrl()}`);
  if (sub === "tutorial") return ephemeral(`Here is the easy guide: ${tutorialUrl()}`);
  if (sub === "link") {
    const claimOwn = (args[1] || "").toLowerCase() === "own";
    const url = cleanBrainlyUrl(claimOwn ? (args[2] || "") : (args[1] || ""));
    const current = await userRow(userId);
    if (!claimOwn && current?.profile_url && normalizeProfileUrl(current.profile_url) !== normalizeProfileUrl(url)) {
      const issued = await issueToken(userId, url);
      const link = `${PUBLIC_APP_URL}/sync.html?token=${encodeURIComponent(issued.token)}`;
      return ephemeral(`Your own profile is already linked, so I did not replace it. This is a read-only check for the other profile and its result will not be saved under your name.\n\n1. Tap this link (good for 30 minutes): ${link}\n2. Drag the blue button to your bookmarks bar\n3. Open the other Brainly profile and click the bookmark - the count will be sent back to you\n\nTo sync your own account later, use /answers sync.`);
    }
    const changedProfile = await resetLinkedProfile(userId, url);
    await db("ambassadors", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ slack_id: userId, profile_url: url, ...(changedProfile ? { brainly_name: null, brainly_count: null, synced_at: null, sync_days: null, sync_error: null, sync_token_hash: null, sync_token_expires_at: null, sync_target_profile_url: null } : {}), updated_at: nowIso() }) });
    return ephemeral(`${claimOwn ? "Saved as your own profile" : "Saved"}! We will update your answers automatically. Want to update right now? Type \`/answers sync\`.`);
  }
  if (sub === "check") {
    const targetUrl = cleanBrainlyUrl(args[1] || "");
    const owner = await findAmbassadorByProfile(targetUrl);
    if (!owner) {
      const issued = await issueToken(userId, targetUrl);
      const link = `${PUBLIC_APP_URL}/sync.html?token=${encodeURIComponent(issued.token)}`;
      return ephemeral(`This profile is not linked yet, so this is a read-only check. It will not replace your own linked profile or save the result under your name.\n\n1. Tap this link (good for 30 minutes): ${link}\n2. Drag the blue button to your bookmarks bar\n3. Open that Brainly profile and click the bookmark - the count will be sent back to you`);
    }
    if (!await userRow(userId)) await db("ambassadors", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ slack_id: userId, updated_at: nowIso() }) });
    if (normalizeProfileUrl(owner.profile_url || "") === normalizeProfileUrl(targetUrl) && owner.slack_id === userId) {
      const issued = await issueToken(userId);
      const link = `${PUBLIC_APP_URL}/sync.html?token=${encodeURIComponent(issued.token)}`;
      return ephemeral(`This is your own profile, so use the normal sync link:\n\n1. Tap this link (good for 30 minutes): ${link}\n2. Drag the blue button to your bookmarks bar\n3. Open your Brainly profile and click that bookmark - it loads more answers and syncs by itself`);
    }
    const issued = await issueToken(userId, targetUrl);
    const link = `${PUBLIC_APP_URL}/sync.html?token=${encodeURIComponent(issued.token)}`;
    const ownerName = owner.brainly_name ? ` for *${owner.brainly_name}*` : "";
    return ephemeral(`You can check that member's answers${ownerName}. This will not change your own linked profile.\n\n1. Tap this link (good for 30 minutes): ${link}\n2. Drag the blue button to your bookmarks bar\n3. Open *that member's* Brainly profile page and click the bookmark - it loads more answers and saves them under that member's name`);
  }
  if (sub === "sync") {
    if (!await userRow(userId)) throw new Error("First, send me your Brainly profile link like this:\n/answers link https://brainly.ph/app/profile/44277290");
    const requestedPeriod = syncPeriodFor(args.slice(1));
    if (!requestedPeriod) return ephemeral("Choose a sync range: \`/answers sync 7 days\`, \`/answers sync 30 days\`, \`/answers sync 60 days\`, or \`/answers sync 3 months\`.");
    const issued = await issueToken(userId);
    const link = `${PUBLIC_APP_URL}/sync.html?token=${encodeURIComponent(issued.token)}&period=${encodeURIComponent(requestedPeriod.label)}`;
    return ephemeral(`Almost done! Sync range: *${requestedPeriod.label}*.\n\n1. Tap this link (good for 30 minutes): ${link}\n2. Drag the blue button to your bookmarks bar\n3. Open your Brainly profile and click that bookmark - it loads only the selected range and syncs by itself\n\nYour answers will update everywhere.`);
  }
  if (sub === "leaderboard") {
    const p = periodFor(args.slice(1)) || periods.week;
    const rows = await progress(p.days);
    if (!rows.length) return { response_type: "in_channel", text: `No answers recorded for ${p.label} yet. Be the first - type \`/answers sync\` to add yours.` };
    if (rows.length === 1 && rows[0].slack_id === userId) return { response_type: "in_channel", text: `You are the only one on the board for ${p.label} so far. Invite a teammate to try \`/answers sync\`.` };
    const partial = rows.some((r) => Number(r.sync_days || 0) < p.days);
    const coverageNote = partial ? "\n_Some members have not synced the full requested period yet._" : "";
    return { response_type: "in_channel", text: `*Team ranking — ${p.label}*\n${rows.map((r, i) => `${i + 1}. ${r.brainly_name ? `*${r.brainly_name}*` : `<@${r.slack_id}>`} — *${r.total.toLocaleString()}* answers`).join("\n")}\n_Tip: update at the start and end of the period for a fair count._${coverageNote}` };
  }
  const p = periodFor(args);
  if (p) {
    const rows = await progress(p.days);
    const row = rows.find((r) => r.slack_id === userId);
    if (!row) return ephemeral(`No answers found for you in ${p.label} yet.\nTry updating now: \`/answers sync\``);
    if (Number(row.sync_days || 0) < p.days) {
      const needed = recommendedSyncDays(p.days);
      return ephemeral(`Your saved activity currently covers only *${coverageLabel(Number(row.sync_days || 0))}*.\nI cannot give a complete report for ${p.label} yet. Run \`/answers sync ${needed} days\` first, then try again.`);
    }
    return ephemeral(`You made *${row.total.toLocaleString()}* answers in ${p.label}.\nTotal so far: *${row.brainly_count.toLocaleString()}*`);
  }
  const row = await userRow(userId);
  if (row?.brainly_count !== null && row?.brainly_count !== undefined) return ephemeral(`Your Brainly answers: *${Number(row.brainly_count).toLocaleString()}*\nWant a fresher number? Type \`/answers sync\`.`);
  return ephemeral("No answers yet. Send your Brainly profile first:\n/answers link https://brainly.ph/app/profile/44277290");
}

Deno.serve(async (req) => {
  try {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname.endsWith("/healthz")) return json({ ok: true });
    if (req.method === "OPTIONS" && url.pathname.endsWith("/api/sync")) return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" } });
    if (req.method === "POST" && url.pathname.endsWith("/api/auto-sync")) {
      if (!AUTO_SYNC_SECRET || req.headers.get("x-auto-sync-secret") !== AUTO_SYNC_SECRET) return json({ error: "Unauthorized automatic sync request." }, 401);
      return json(await automaticSync());
    }
    if (req.method === "POST" && url.pathname.endsWith("/api/reminders")) {
      if (!AUTO_SYNC_SECRET || req.headers.get("x-auto-sync-secret") !== AUTO_SYNC_SECRET) return json({ error: "Unauthorized reminder request." }, 401);
      return json(await sendReminders());
    }
    if (req.method === "GET" && (url.pathname === "/functions/v1/brainly-tracker" || url.pathname.endsWith("/brainly-tracker/"))) return html(`<!doctype html><meta name="viewport" content="width=device-width"><title>Brainly Tracker</title><style>body{font:16px system-ui;background:#f2f5f8;color:#1c2530;margin:0;line-height:1.6}.wrap{max-width:820px;margin:0 auto;padding:48px 22px}.card{background:white;border-radius:18px;padding:28px 30px;box-shadow:0 8px 30px #1c253018}h1{margin-top:0;color:#155e9e}h2{margin-bottom:8px}code{background:#e9f1f8;padding:3px 6px;border-radius:5px}a{color:#155e9e;font-weight:700}</style><div class="wrap"><div class="card"><h1>Brainly Tracker</h1><p>See how many answers you and your team made on Brainly.</p><h2>Start here - 3 easy steps</h2><ol><li>In Slack, type <code>/answers link</code> and paste your Brainly profile link.</li><li>We update your answers for you.</li><li>If Slack sends you a link, tap it and follow the 3 steps on that page.</li></ol><p>To check your count, type <code>/answers</code> in Slack.</p><p><a href="${escapeHtml(`${PUBLIC_APP_URL}/tutorial.html`)}">Read the easy guide</a></p></div></div>`);
    if (req.method === "GET" && url.pathname.endsWith("/tutorial")) return html(`<!doctype html><meta name="viewport" content="width=device-width"><title>Brainly Tracker Tutorial</title><style>body{font:16px system-ui;background:#f2f5f8;color:#1c2530;margin:0;line-height:1.6}.wrap{max-width:820px;margin:0 auto;padding:48px 22px}.card{background:white;border-radius:18px;padding:28px 30px;box-shadow:0 8px 30px #1c253018}h1{margin-top:0;color:#155e9e}h2{margin-top:28px}code{background:#e9f1f8;padding:3px 6px;border-radius:5px}a{color:#155e9e;font-weight:700}</style><div class="wrap"><div class="card"><h1>Easy guide</h1><p>Step 1: In Slack, type <code>/answers link</code> and paste your Brainly profile link. Example: <code>/answers link https://brainly.ph/app/profile/44277290</code></p><p>Step 2: We update your answers automatically. Nothing for you to do.</p><p>Step 3: If Slack sends you a link, tap it, drag the blue button to your bookmarks bar, open your Brainly profile, and click the bookmark.</p><h2>Check your answers</h2><p>Type <code>/answers</code> for your total, <code>/answers week</code> for this week, or <code>/answers leaderboard</code> for the team ranking.</p><p>We never ask for your Brainly password.</p><p><a href="${escapeHtml(PUBLIC_APP_URL)}">Back to start</a></p></div></div>`);
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      const row = await rowForToken(url.searchParams.get("token") || "");
      const requestedPeriod = syncPeriodFor((url.searchParams.get("period") || "").split(/\s+/).filter(Boolean)) || { days: 90, label: "3 months" };
      return row ? html(syncPage(row, url.searchParams.get("token")!, row.sync_token_expires_at, requestedPeriod.days)) : html("<h1 style=\"font-family:system-ui\">This link has expired</h1><p style=\"font-family:system-ui\">Go back to Slack and type <b>/answers sync</b> to get a fresh link.</p>", 410);
    }
    if (req.method === "POST" && url.pathname.endsWith("/api/sync")) {
      const cors = { "Access-Control-Allow-Origin": "*" };
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ error: "Something went wrong. Please click the bookmark again." }, 400, cors);
      const row = await rowForToken(typeof body.token === "string" ? body.token : "");
      if (!row) return json({ error: "This link has expired. Go back to Slack and type /answers sync for a fresh link." }, 410, cors);
      const profileUrl = normalizeProfileUrl(cleanBrainlyUrl(typeof body.profileUrl === "string" ? body.profileUrl : ""));
      const targetProfileUrl = row.sync_target_profile_url ? normalizeProfileUrl(String(row.sync_target_profile_url)) : null;
      let ownerRow = row;
      let checkingForOther = false;
      let unlinkedTarget = false;
      if (targetProfileUrl) {
        if (profileUrl !== targetProfileUrl) return json({ error: "Please open the member profile from the /answers check link, then click the bookmark again." }, 400, cors);
        const owner = await findAmbassadorByProfile(profileUrl);
        if (owner) {
          ownerRow = owner;
          checkingForOther = owner.slack_id !== row.slack_id;
        } else {
          ownerRow = null;
          checkingForOther = true;
          unlinkedTarget = true;
        }
      } else if (!row.profile_url || profileUrl !== normalizeProfileUrl(row.profile_url)) {
        return json({ error: "This page is not the profile you linked in Slack. Please open your own profile page and click again. To check another member, use /answers check <their profile link> in Slack first." }, 400, cors);
      }
      if (!Number.isSafeInteger(body.count) || body.count < 0) return json({ error: "We could not read your answer count. Please load your profile fully and click again." }, 400, cors);
      const capturedAt = nowIso();
      const syncDays = [7, 30, 60, 90].includes(body.syncDays) ? Number(body.syncDays) : 90;
      const savedActivities = ownerRow ? await saveActivities(ownerRow, profileUrl, body.activities, capturedAt).catch(() => 0) : 0;
      if (ownerRow) {
        await saveSync(ownerRow, profileUrl, body.count, typeof body.name === "string" ? body.name.slice(0, 100) : ownerRow.brainly_name || null, syncDays);
      }
      const ownerLabel = checkingForOther && ownerRow ? ` for ${ownerRow.brainly_name || "that member"}` : "";
      if (unlinkedTarget) {
        await sendSlackMessage(row.slack_id, `Checked an unlinked Brainly profile: ${Number(body.count).toLocaleString()} answers. Nothing was saved under your profile.`).catch(() => {});
      } else {
        await sendSlackMessage(ownerRow.slack_id, `Synced ${coverageLabel(syncDays)} of answers. You now have ${Number(body.count).toLocaleString()} Brainly answers.${savedActivities ? ` I also saved ${savedActivities} recent answer(s) for your week/month counts.` : ""} Type /answers in Slack anytime to check. Made more answers later? Run /answers sync for a fresh button.`).catch(() => {});
        if (checkingForOther) await sendSlackMessage(row.slack_id, `Checked${ownerLabel}: ${Number(body.count).toLocaleString()} Brainly answers.${savedActivities ? ` Saved ${savedActivities} recent answer(s) for week/month counts.` : ""} Your own linked profile was not changed.`).catch(() => {});
      }
      return json({ ok: true, message: unlinkedTarget ? `Done! The unlinked profile has ${Number(body.count).toLocaleString()} answers. Nothing was saved under your profile.` : checkingForOther ? `Done! ${Number(body.count).toLocaleString()} answers saved${ownerLabel}.${savedActivities ? ` We also saved ${savedActivities} recent answers.` : ""} Your own profile was not changed.` : `Done! You now have ${Number(body.count).toLocaleString()} answers saved.${savedActivities ? ` We also saved ${savedActivities} recent answers.` : ""} Check Slack, your phone, or PC - they all show the same number now.` }, 200, cors);
    }
    if (req.method === "POST") {
      const raw = await req.text();
      if (!await slackVerify(req, raw)) return json({ error: "Invalid Slack signature." }, 401);
      const params = new URLSearchParams(raw);
      const command = Object.fromEntries(params.entries());
      return json(await commandResponse(command));
    }
    return json({ error: "Not found" }, 404);
  } catch (error) {
    return json(ephemeral(error instanceof Error ? error.message : "Something went wrong. Please try again."), 200);
  }
});
