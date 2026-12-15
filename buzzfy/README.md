# Buzzfy export: Instagram @hak1msaif

Pulled 2026-12-15 through Buzzfy's Claude connector (read-only tools only).
Buzzfy's web dashboard has no CSV/XLSX export, so this is Instagram's own Graph API data
read through Buzzfy. No Buzzfy trial reels exist on the account. Muse was skipped: it is
Meta's AI assistant and has no analytics export.

## Files

| File | Rows | Covers | Fields |
|---|---|---|---|
| ig_posts.csv | 1,446 | 2021-11-14 to 2026-12-14 (full history: 1,429 reels, 17 carousels) | id, kind (reel/carousel), posted_at (UTC), permalink, on_profile_grid, likes, comments, caption |
| ig_post_insights.csv | 1,446 | same posts, one row each (join on id) | posted_at, provisional, reach, views, likes, comments, shares, saves, interactions, avg_watch_time_s, total_watch_time_min, skip_rate_pct, engagement_rate_pct, save_rate_pct, share_rate_pct, views_per_reach, profile_visits, follows |
| ig_account_30d.csv | 29 metrics | 2026-11-15 to 2026-12-15 | reach and views (followers/non-followers, by format, ads separated), accounts engaged, interactions, likes, comments, saves, shares, replies, reposts, profile views, website clicks, followers now (32,302) |
| ig_follower_growth_90d.csv | 90 days | 2026-09-16 to 2026-12-14 | daily follows; unfollows and net only from 2026-11-13 (Instagram limit) |
| ig_audience.csv | 151 | followers: last 90 days; engaged and reached: this month (Dec 2026) | audience, timeframe, dimension (age/gender/city/country), value, share_pct, accounts (top 20 cities and countries) |
| ig_best_times.csv | 24 hours | last 26 days, America/New_York | avg followers online per hour; own grid posts' avg reach by publish hour (only 3 grid posts qualified) |

## Caveats

- Insights are organic only (paid promotion excluded). Likes/comments are as of the pull date.
- Watch-time fields (avg_watch_time_s, total_watch_time_min, skip_rate_pct) exist for reels only.
  profile_visits and follows exist for carousels only (Instagram does not give them per reel).
- Rows with provisional=true were under 48 hours old at pull time; numbers will still rise.
- 17979992905429183 (2021-11-14) has no insights: posted before the account went professional.
  18021053618241735 (2024-05-18) shows views=0 because Instagram had no views metric for it then.
- A few reels have near-zero reach (e.g. 0 to 13); these look like removed or restricted reels.
- ig_posts.csv `on_profile_grid=false` for almost every reel: unclear whether these are trial
  reels or Reels-tab-only posts. Buzzfy's best-times tool skipped 197 recent reels for this reason.
- Follower growth shows 0 follows from 2026-11-02 to 11-10, then 32,779 on 11-11. That is an
  Instagram reporting gap/backfill, not real growth. Treat those days as unreliable.
- "reached" demographics are no longer in Meta's documentation and may stop working.
- Instagram caps account-level totals at 30 days and follower history at 90 days, so older
  account-level history is not available from any tool.

## Top posts by reach

| id | posted | reach | views |
|---|---|---|---|
| 17946647829121142 | 2026-03-11 | 1,651,892 | 2,471,201 |
| 17990095148796823 | 2026-06-01 | 1,493,234 | 2,327,987 |
| 17997162167698671 | 2025-11-12 | 748,402 | 1,165,479 |
| 17965507455094315 | 2026-05-31 | 631,241 | 788,136 |
| 18168533521474805 | 2026-10-28 | 553,755 | 800,202 |
