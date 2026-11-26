// All timestamps are ISO 8601 UTC strings, which sort lexicographically in
// chronological order — safe for string comparison in SQLite.
export function nowIso(): string {
  return new Date().toISOString();
}

export function sinceIso(windowMs: number): string {
  return new Date(Date.now() - windowMs).toISOString();
}

// Formats a post time for Japanese readers in the viewer's local timezone.
// Relative within 7 days (たった今 / ○分前 / ○時間前 / ○日前),
// then month/day (M月d日, with the year only when it differs).
// This function is shipped verbatim into page HTML (see views.ts), so keep it
// dependency-free and free of backticks / ${} (it is embedded via toString()).
export function formatPostTime(whenMs: number, nowMs: number): string {
  var diff = nowMs - whenMs;
  if (!(diff > 0)) diff = 0;
  var min = Math.floor(diff / 60000);
  if (min < 1) return 'たった今';
  if (min < 60) return min + '分前';
  var hour = Math.floor(min / 60);
  if (hour < 24) return hour + '時間前';
  var day = Math.floor(hour / 24);
  if (day < 7) return day + '日前';
  var d = new Date(whenMs);
  var monthDay = d.getMonth() + 1 + '月' + d.getDate() + '日';
  if (d.getFullYear() === new Date(nowMs).getFullYear()) return monthDay;
  return d.getFullYear() + '年' + monthDay;
}
