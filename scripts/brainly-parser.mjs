const COMPACT_UNITS = { K: 1_000, M: 1_000_000, B: 1_000_000_000 };
const COUNT_PATTERN = String.raw`(\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*([KMB])?`;

function decodeEntities(value) {
  return value
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function compactToNumber(raw, unit = "") {
  const normalized = raw.replace(/\s/g, "").replace(/,/g, "");
  const number = Number(normalized);
  if (!Number.isFinite(number)) return null;
  return Math.round(number * (COMPACT_UNITS[unit.toUpperCase()] || 1));
}

function countFromMatch(match, source) {
  if (!match) return null;
  const count = compactToNumber(match[1], match[2] || "");
  if (count === null) return null;
  return { count, approximate: Boolean(match[2]), source };
}

export function parseBrainlyAnswerCount(source) {
  if (!source) return null;
  const text = String(source);

  // 1. Exact profile tab, e.g. <h2 data-testid="profile_page_answers_tab">answers 18,861</h2>.
  //    This is preferred over the rounded sidebar value and over per-subject counts.
  const tabMatch = text.match(new RegExp(`data-testid=["']profile_page_answers_tab["'][^>]*>\\s*answers\\s+${COUNT_PATTERN}`, "i"));
  const tabParsed = countFromMatch(tabMatch, "profile-tab");
  if (tabParsed) return tabParsed;

  // 2. Exact embedded data when Brainly ships it.
  const exactPatterns = [
    /["'](?:answersCount|answerCount|totalAnswers)["']\s*:\s*["']?(\d+)/i,
    /(?:answersCount|answerCount|totalAnswers)\s*[:=]\s*["']?(\d+)/i,
  ];
  for (const pattern of exactPatterns) {
    const match = text.match(pattern);
    if (match) return { count: Number(match[1]), approximate: false, source: "embedded-data" };
  }

  // 3. Sidebar stat block, e.g. label "answers" followed by count "18.9K".
  const sidebarMatch = text.match(
    new RegExp(
      `data-testid=["']user_info_stats_item["'][\\s\\S]*?<h2[^>]*>\\s*answers\\s*<\\/h2>[\\s\\S]*?data-testid=["']user_info_stats_item_count["'][^>]*>\\s*${COUNT_PATTERN}`,
      "i",
    ),
  );
  const sidebarParsed = countFromMatch(sidebarMatch, "visible-profile-stats");
  if (sidebarParsed) return sidebarParsed;

  // 4. Visible-text fallback. Only the forward "Answers <number>" form is used.
  //    The reverse form ("6,053 Answers") is intentionally avoided because the
  //    profile also lists per-subject counts in that form, for example
  //    "Filipino 6,053 Answers", which must never be taken as the total.
  const visible = decodeEntities(
    text
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ");
  const forwardMatch = visible.match(new RegExp(`\\banswers\\b\\s*[:\\-]?\\s*${COUNT_PATTERN}`, "i"));
  return countFromMatch(forwardMatch, "visible-profile-stats");
}

export function parseBrainlyProfile(html) {
  const answerCount = parseBrainlyAnswerCount(html);
  if (!answerCount) throw new Error("Brainly answer count was not found in the public profile response.");
  return answerCount;
}

export function isBrainlyBlockedPage(source) {
  if (!source) return false;
  const visible = String(source)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
  return /just a moment|performing security verification|security verification|checking your browser|verify you are (?:a\s+)?human|are you (?:a\s+)?human|please complete (?:the\s+)?captcha|access denied|\bcaptcha\b/i.test(visible);
}

export function parseAnsweredAt(text, now = new Date()) {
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
  const absolute =
    absoluteText.match(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:,\s*\d{4})?\b/i) ||
    absoluteText.match(/\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s*,?\s*\d{4})?\b/i);
  if (absolute) {
    const parsed = new Date(absolute[0]);
    if (!Number.isNaN(parsed.getTime())) {
      if (!/\d{4}/.test(absolute[0])) {
        parsed.setFullYear(now.getFullYear());
        if (parsed.getTime() > now.getTime()) parsed.setFullYear(now.getFullYear() - 1);
      }
      return parsed.toISOString();
    }
  }
  return null;
}

export function parseExactAnsweredAt(value, now = new Date()) {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  if (parsed.getTime() < Date.parse("2000-01-01T00:00:00Z") || parsed.getTime() > now.getTime() + 86_400_000) return null;
  return parsed.toISOString();
}

export function extractExactAnswerCreated(html, userId, nick) {
  const source = String(html || "");
  const marker = source.indexOf("window.jsData.question");
  if (marker < 0) return null;
  const start = source.indexOf("{", marker);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return null;
  let question;
  try {
    question = JSON.parse(source.slice(start, end + 1));
  } catch {
    return null;
  }
  const answers = question && question.answers;
  if (!Array.isArray(answers) || !answers.length) return null;
  let pick = null;
  for (const answer of answers) {
    if (!answer || !answer.created) continue;
    if (userId != null && answer.userId != null && String(answer.userId) === String(userId)) { pick = answer; break; }
    if (!pick && nick && answer.user && answer.user.nick && String(answer.user.nick).toLowerCase() === String(nick).toLowerCase()) pick = answer;
  }
  if (!pick && userId == null && !nick && answers.length === 1 && answers[0] && answers[0].created) pick = answers[0];
  return pick && pick.created ? pick.created : null;
}
