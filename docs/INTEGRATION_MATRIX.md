# Platform integration availability matrix

Verified against official documentation on 2026-12-15. "Documented" means the field is in the platform's
official reference. "Unverified" means it appears only in third-party connector docs and must be confirmed
in the developer portal before the system requests it. The machine-readable version of this matrix is
`src/platforms/registry.ts`; connectors refuse any metric that is not in it.

Legend: ✅ official API · ⚠️ official but limited or conditional · ❌ not available via official API (manual import fallback) · ❓ unverified

## 1. Instagram (Instagram API with Instagram Login, graph.instagram.com)

Auth: Business Login for Instagram (OAuth). Scopes: `instagram_business_basic`, `instagram_business_manage_insights`,
`instagram_business_content_publish`. Long-lived token (60 days), refreshable.
Access level: **Standard Access, no App Review required** for an app that only serves a business Hakim owns
([App Review doc](https://developers.facebook.com/docs/instagram-platform/app-review)). Requires an Instagram Business or Creator (professional) account.

General limits: data can be delayed up to 48 h; insights stored up to 2 years; missing insights return an empty set (not 0);
rate limit = 4,800 × account impressions per rolling 24 h, reported in `X-Business-Use-Case-Usage`
([rate limits](https://developers.facebook.com/docs/graph-api/overview/rate-limiting/)).

### Media insights ([reference](https://developers.facebook.com/docs/instagram-platform/reference/instagram-media/insights/))

| Metric | Reels | Feed post / carousel | Story | Notes |
|---|---|---|---|---|
| `views` | ✅ | ✅ | ✅ | "in development" |
| `reach` | ✅ | ✅ | ✅ | estimated |
| `likes` | ✅ | ✅ | ❌ | |
| `comments` | ✅ | ✅ | ❌ | |
| `shares` | ✅ | ✅ | ✅ | |
| `saved` | ✅ | ✅ | ❌ | |
| `reposts` | ✅ | ✅ | ✅ | added Dec 2025 |
| `total_interactions` | ✅ | ✅ | ✅ | "in development" |
| `ig_reels_avg_watch_time` | ✅ | ❌ | ❌ | watch time (ms) |
| `ig_reels_video_view_total_time` | ✅ | ❌ | ❌ | "in development" |
| `reels_skip_rate` | ✅ | ❌ | ❌ | estimated, added Dec 2025; closest official retention signal |
| `follows`, `profile_visits`, `profile_activity` | ❌ | ✅ | ✅ | not available for Reels |
| `facebook_views` / `crossposted_views` | ✅ | ✅ (facebook_views) | ✅ (facebook_views) | only when crossposted |
| `replies`, `navigation`, `link_clicks` | ❌ | ❌ | ✅ | Stories: insights only for 24 h; <5 viewers returns error |
| Retention curve | ❌ | ❌ | ❌ | not exposed; use avg watch time + skip rate, or screenshot import |
| `impressions`, `plays`, `video_views` | ❌ | ❌ | ❌ | deprecated 2025, refused by the registry |

Carousel children have no insights; metrics are on the parent post.
Thumbnails/links: `thumbnail_url`, `media_url`, `permalink` fields on the media node. ✅

### Account insights ([reference](https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-user/insights))

✅ `reach`, `views`, `accounts_engaged`, `total_interactions`, `likes`, `comments`, `shares`, `saves`, `replies`, `reposts`, `profile_links_taps` (period `day`).
⚠️ `follows_and_unfollows`, `follower_demographics`, `online_followers` need ≥100 followers; `engaged_audience_demographics` needs ≥100 engagements; demographics return top 45 only; `online_followers` last 30 days only.
✅ `followers_count` on the user node (gauge).

### Trial Reels (the priority)

| Capability | Status | Evidence |
|---|---|---|
| Publish a Trial Reel | ✅ | Content Publishing: `media_type=REELS` + `trial_params` ([changelog, 2025-12-03](https://developers.facebook.com/docs/instagram-platform/changelog); [content publishing](https://developers.facebook.com/documentation/instagram-platform/content-publishing)) |
| Set graduation strategy | ✅ | `trial_params.graduation_strategy` = `MANUAL` or `SS_PERFORMANCE` (auto-graduate if it performs well). We default to `MANUAL` and require Hakim's approval to use `SS_PERFORMANCE`. |
| Promote (graduate) a trial to followers via API | ❌ | Docs say manual graduation happens in the Instagram app. No API endpoint. |
| Identify a media item as a Trial Reel when reading | ❌ | No documented media field. We record trial status ourselves at publish time (`publications.is_trial_reel`), so API-published trials are always identified. Trials posted from the app must be tagged manually. |
| Trial-specific insights | ⚠️ | Standard Reels media insights apply to the media ID (views, reach, likes, shares, saved, avg watch time, skip rate). No documented trial-only metric. |
| Non-follower reach | ❌ at media level | Account-level `reach` / `views` have `follow_type` / `follower_type` breakdowns, but not per media. Import from the app's trial insights screen. |
| Watch time | ✅ | `ig_reels_avg_watch_time`, `ig_reels_video_view_total_time` |
| Retention curve | ❌ | Manual import (screenshot/export) |
| Direct link | ✅ | `permalink` on the media node |

**Fallback built into the schema:** `import_batches` (source `screenshot_manual` / `native_export`) feeding `metric_observations` with `quality='ok'` and the import's provenance, plus `trial_experiments` / `trial_variations` for experiment design.

### Publishing ✅
Container → `media_publish` flow; check `status_code` on uncertain responses (we never re-publish without checking).
Limit: "100 API-published posts within a 24-hour moving period" (the same page also says 50 in the carousel section; we plan for **50** until verified with `GET /<IG_ID>/content_publishing_limit`).
Target volume (13 originals + 39 trial variations = 52/day) is **above 50** → needs confirmation before activating.

## 2. TikTok

### Display API (Login Kit) ✅ — available to any TikTok account
Scopes: `user.info.basic`, `user.info.profile`, `user.info.stats`, `video.list`. App must be approved for Login Kit + Display API ([getting started](https://developers.tiktok.com/docs/en/display-api-get-started)).

| Endpoint | Data | Limit |
|---|---|---|
| `GET /v2/user/info/` | open_id, display_name, avatar, bio; with `user.info.stats`: `follower_count`, `following_count`, `likes_count`, `video_count` | 600 req/min |
| `POST /v2/video/list/` | paginated by `cursor`/`has_more`, `max_count` ≤ 20 | 600 req/min |
| `POST /v2/video/query/` | up to **20 ids** per call; `id, create_time, cover_image_url, share_url, video_description, duration, height, width, title, embed_html, embed_link, like_count, comment_count, share_count, view_count, is_aigc` ([reference](https://developers.tiktok.com/doc/tiktok-api-v2-video-query/)) | 600 req/min ([rate limits](https://developers.tiktok.com/docs/en/tiktok-api-v2-rate-limit)) |

`cover_image_url` expires; `/v2/video/query/` refreshes it (TTL not documented, so we store `thumbnail_expires_at` conservatively at 6 h and re-query).
**Not available in Display API:** reach, watch time, average watch time, completion rate, traffic sources, audience demographics, saves, follower gain per video. Display API is public counters only; it is not TikTok Studio analytics.

### API for Business — Accounts API ❓ (organic insights)
Official endpoint "Get post data of a TikTok account" ([portal](https://business-api.tiktok.com/portal/docs/get-post-data-of-a-tiktok-account/v1.3)) returns reach and engagement for public posts. The portal pages are rendered client-side and we could not read field names directly; third-party connector docs list `reach`, `average_time_watched`, `total_time_watched`, `full_video_watched_rate`, `impression_sources`, `audience_countries`, daily follower gains/losses. Marked **unverified** in the registry until Hakim's developer account can open the portal.
Requirements: TikTok **Business Account** (not a personal/creator account), a TikTok for Business developer app, and approval for the Accounts API.
**Fallback:** TikTok Studio CSV/screenshot import workflow.

### Content Posting API ⚠️
Scope `video.publish`; Direct Post must be enabled. "All content posted by unaudited clients will be restricted to private viewing mode" until the app passes TikTok's audit ([getting started](https://developers.tiktok.com/docs/en/content-posting-api-get-started)). Must call Query Creator Info before each post. Fallback until audited: upload to inbox / manual publish.

## 3. YouTube

### Data API v3 ✅
`videos.list` (1 unit, 50 ids per call): `statistics.viewCount/likeCount/commentCount`, snippet (title, description, thumbnails, publishedAt), `contentDetails.duration`. `channels.list`: subscriber/view/video counts. Default quota **10,000 units/day**; `search.list` and `videos.insert` have their own 100-calls/day buckets; `thumbnails.set` 50 units ([quota costs](https://developers.google.com/youtube/v3/determine_quota_cost)). These are **provisional public counters**.

### Analytics API ✅ (targeted queries)
Metrics ([reference](https://developers.google.com/youtube/analytics/metrics)): `views`, `engagedViews`, `estimatedMinutesWatched`, `averageViewDuration`, `averageViewPercentage`, `likes`, `comments`, `shares`, `subscribersGained`, `subscribersLost`, `audienceWatchRatio` + `relativeRetentionPerformance` (retention curve via `elapsedVideoTimeRatio`), `viewerPercentage` (ageGroup, gender), traffic sources (`insightTrafficSourceType`, `insightTrafficSourceDetail` incl. YouTube search terms), playback location (incl. `SHORTS_FEED`, added Nov 2026), and thumbnail impressions/CTR in reach reports (Jan 2026).
Shorts definitions: since 2025-03-31 Shorts `views` count every start/replay; `engagedViews` holds the old definition; YouTube unified public view counting across formats in Aug 2026 ([revision history](https://developers.google.com/youtube/analytics/revision_history)). **Processing latency 48–72 h**: the dashboard shows Data API counters as "provisional" and Analytics values as "finalised" once older than 72 h.

### Auth
Google OAuth with `youtube.readonly` + `yt-analytics.readonly`. While the OAuth consent screen is in **Testing** status, refresh tokens expire after 7 days ([Google production readiness](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview)); the app must be moved to "In production" for unattended sync.

## 4. vidIQ connector (available now)
Connected and authorised for YouTube channel **@hak1msaif** (1,990 subscribers, 112 videos, 105,311 views as of 2026-12-15). No Instagram or TikTok accounts are connected in vidIQ yet. vidIQ exposes Instagram/TikTok "my account" analytics tools once those accounts are connected there. vidIQ data enters as `source='vidiq'` with its own provenance and is never mixed silently with native API values.

## 5. Summary of fallbacks

| Gap | Fallback |
|---|---|
| IG Trial Reel non-follower reach, retention, trial flag for app-posted trials | Screenshot/CSV import into `import_batches` → `metric_observations` (source `screenshot_manual`), plus manual trial tagging |
| IG Reels retention curve | Screenshot import |
| TikTok watch time / completion / traffic sources | Accounts API once approved; TikTok Studio export import until then |
| TikTok public posting before audit | Inbox upload or manual publish, recorded in `publish_jobs` as `manual_required` |
| Graduating a Trial Reel | Manual in the Instagram app, logged with Hakim's `trial_graduation` approval |
| Historical data before tracking began | Native exports, vidIQ, Buzzfy, Muse imports, stored with their own source and never back-filled as synthetic intervals |
