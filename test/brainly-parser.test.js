import test from "node:test";
import assert from "node:assert/strict";
import { parseBrainlyAnswerCount, parseAnsweredAt, parseExactAnsweredAt, extractExactAnswerCreated, isBrainlyBlockedPage } from "../scripts/brainly-parser.mjs";

test("parses the Brainly profile layout shown in the dashboard", () => {
  const html = '<div class="stat"><span>Answers</span><strong>18.9K</strong></div>';
  assert.deepEqual(parseBrainlyAnswerCount(html), { count: 18900, approximate: true, source: "visible-profile-stats" });
});

test("prefers an exact embedded answer count over rounded UI text", () => {
  const html = '<script>window.__PROFILE__={"answersCount":18858}</script><span>Answers</span><strong>18.9K</strong>';
  assert.deepEqual(parseBrainlyAnswerCount(html), { count: 18858, approximate: false, source: "embedded-data" });
});

test("parses comma-separated exact visible values", () => {
  assert.equal(parseBrainlyAnswerCount("<span>Answers</span><strong>18,858</strong>").count, 18858);
});

test("prefers the exact answers tab over the rounded sidebar value", () => {
  const html =
    '<h2 data-testid="profile_page_answers_tab" role="button">answers 18,861</h2>' +
    '<div data-testid="user_info_stats_item"><h2>answers</h2><div data-testid="user_info_stats_item_count">18.9K</div></div>';
  assert.deepEqual(parseBrainlyAnswerCount(html), { count: 18861, approximate: false, source: "profile-tab" });
});

test("does not mistake a per-subject count for the profile total", () => {
  const html =
    '<h2 data-testid="profile_page_answers_tab">answers 18,861</h2>' +
    "<div>Filipino</div><div>6,053 Answers (15 Brainliest)</div>";
  assert.equal(parseBrainlyAnswerCount(html).count, 18861);
});

test("falls back to the sidebar stat when the tab is absent", () => {
  const html =
    '<div data-testid="user_info_stats_item"><div><h2>answers</h2></div>' +
    '<div data-testid="user_info_stats_item_count">18.9K</div></div>' +
    "<div>Filipino 6,053 Answers</div>";
  assert.deepEqual(parseBrainlyAnswerCount(html), { count: 18900, approximate: true, source: "visible-profile-stats" });
});

test("ignores the reverse per-subject form in the visible fallback", () => {
  const html = "<div>Filipino</div><div>6,053 Answers (15 Brainliest)</div><div>Answers 18,861 Questions 0</div>";
  assert.equal(parseBrainlyAnswerCount(html).count, 18861);
});

test("detects Cloudflare verification pages as blocked", () => {
  assert.equal(isBrainlyBlockedPage("Just a moment... Performing security verification This website uses a security service"), true);
  assert.equal(isBrainlyBlockedPage('<html><body><h1>Just a moment...</h1></body></html>'), true);
  assert.equal(isBrainlyBlockedPage("Answers 18,861 Sefton answered a question 1 hour ago"), false);
});

test("parses relative answered dates", () => {
  const now = new Date("2026-12-26T10:00:00.000Z");
  assert.equal(parseAnsweredAt("1 hour ago", now), "2026-12-26T09:00:00.000Z");
  assert.equal(parseAnsweredAt("23 hours ago", now), "2026-12-25T11:00:00.000Z");
  assert.equal(parseAnsweredAt("2 days ago", now), "2026-12-23T22:00:00.000Z");
  assert.equal(parseAnsweredAt("a day ago", now), "2026-12-24T22:00:00.000Z");
  assert.equal(parseAnsweredAt("just now", now), "2026-12-26T10:00:00.000Z");
  assert.equal(parseAnsweredAt("yesterday", now), "2026-12-24T22:00:00.000Z");
  assert.equal(parseAnsweredAt("no date here", now), null);
});

test("maps week and month buckets to their midpoints so window counts stay stable", () => {
  const now = new Date("2026-12-26T10:00:00.000Z");
  assert.equal(parseAnsweredAt("1 week ago", now), "2026-12-16T10:00:00.000Z");
  assert.equal(parseAnsweredAt("2 weeks ago", now), "2026-12-09T10:00:00.000Z");
  assert.equal(parseAnsweredAt("3 weeks ago", now), "2026-12-02T10:00:00.000Z");
  assert.equal(parseAnsweredAt("a week ago", now), "2026-12-16T10:00:00.000Z");
  assert.equal(parseAnsweredAt("1 month ago", now), "2026-11-11T10:00:00.000Z");
  assert.equal(parseAnsweredAt("7 days ago", now), "2026-12-18T22:00:00.000Z");
});

test("parses Brainly dotted absolute dates as day.month.year", () => {
  const now = new Date("2026-12-26T10:00:00.000Z");
  assert.equal(parseAnsweredAt("08.11.2026", now), "2026-11-08T12:00:00.000Z");
  assert.equal(parseAnsweredAt("31.10.2026", now), "2026-10-31T12:00:00.000Z");
  assert.equal(parseAnsweredAt("05.11.2026", now), "2026-11-05T12:00:00.000Z");
});

test("parses absolute answered dates and infers the year", () => {
  const now = new Date("2026-12-26T10:00:00.000Z");
  const parsed = parseAnsweredAt("December 20", now);
  assert.ok(parsed && parsed.startsWith("2026-12-20"), `expected 2026-12-20, got ${parsed}`);
  const withYear = parseAnsweredAt("Dec 20, 2025", now);
  assert.ok(withYear && withYear.startsWith("2025-12-20"), `expected 2025-12-20, got ${withYear}`);
});

test("accepts exact ISO timestamps and rejects implausible values", () => {
  const now = new Date("2026-12-26T10:00:00.000Z");
  assert.equal(parseExactAnsweredAt("2026-12-20T18:21:43+08:00", now), "2026-12-20T10:21:43.000Z");
  assert.equal(parseExactAnsweredAt("not-a-date", now), null);
  assert.equal(parseExactAnsweredAt(123, now), null);
  assert.equal(parseExactAnsweredAt("1999-01-01T00:00:00Z", now), null);
  assert.equal(parseExactAnsweredAt("2027-01-01T00:00:00Z", now), null);
});

test("extracts the exact answer timestamp from a real Brainly question page", () => {
  const html = '<script>(function(){ window.jsData.question = {"author":{"id":47670266,"nick":"faithtibon6018"},"created":"2026-12-19T00:40:26+08:00","databaseId":32803479,"answers":[{"created":"2026-12-20T18:21:43+08:00","databaseId":33095873,"user":{"nick":"Sefton"},"userId":44277290,"confirmed":true},{"created":"2026-12-20T19:00:00+08:00","databaseId":33095874,"user":{"nick":"SomeoneElse"},"userId":999}]} })();</script>';
  assert.equal(extractExactAnswerCreated(html, "44277290", null), "2026-12-20T18:21:43+08:00");
  assert.equal(extractExactAnswerCreated(html, null, "sefton"), "2026-12-20T18:21:43+08:00");
  assert.equal(extractExactAnswerCreated(html, "12345", null), null);
  assert.equal(extractExactAnswerCreated("<html>no data here</html>", "44277290", null), null);
});

test("relative fallbacks still cover every Brainly label type", () => {
  const now = new Date("2026-12-26T10:00:00.000Z");
  assert.ok(parseAnsweredAt("22 minutes ago", now));
  assert.ok(parseAnsweredAt("22 hours ago", now));
  assert.ok(parseAnsweredAt("Yesterday", now));
  assert.ok(parseAnsweredAt("3 days ago", now));
  assert.ok(parseAnsweredAt("1 week ago", now));
  assert.ok(parseAnsweredAt("2 weeks ago", now));
  assert.ok(parseAnsweredAt("3 weeks ago", now));
  assert.ok(parseAnsweredAt("08.11.2026", now));
});
