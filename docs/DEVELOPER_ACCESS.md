# Developer access (platform apps)

Set up 2026-12-15. Secret values are stored only as GitHub Actions secrets
(Settings → Secrets and variables → Actions) under the names used in `.env.example`.
Never commit them.

## TikTok (Login Kit + Display API scopes)
- App: "Saif Command Center", owner: individual developer account.
- Running in **Sandbox** ("Saif Personal") — no app review needed. Target user: @hak1m.
- Sandbox credentials are separate from Production credentials; the secrets hold the **sandbox** ones.
- Platform: **Desktop** (TikTok's Web platform rejects localhost redirect URIs).
- Redirect URI: `http://localhost:3000/api/auth/tiktok/callback/` (trailing slash is part of the registered URI).
- Scopes: `user.info.basic`, `user.info.profile`, `user.info.stats`, `video.list`.
- Website / Terms / Privacy URLs are placeholders (Instagram profile). Production review would need a real domain with these pages.
- Secrets: `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`.

## YouTube (Google Cloud)
- Project ID: `saif-command-center`. Enabled: YouTube Data API v3, YouTube Analytics API.
- OAuth consent: External, **Testing**, one test user (owner's Google account).
  In Testing, refresh tokens expire after 7 days; publish the app before relying on unattended sync.
- OAuth client: Web application, redirect `http://localhost:3000/api/auth/google/callback`.
- Scopes requested at runtime: `youtube.readonly`, `yt-analytics.readonly`.
- Secrets: `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`.

## Instagram (Meta)
- Meta app "Saif Command Center", App ID `1195701406363625`, use case "Manage messaging & content on Instagram",
  **API setup with Unified login** (Instagram-login-only setup is no longer offered to new apps).
- App owned by business portfolio "hak1msaif" (unverified). The @hak1msaif Instagram account sits in portfolio "hqkjm_" and was shared to the app.
- Instagram account: @hak1msaif, IG user id `17841404198468552`, added as Instagram Tester (accepted).
- Login configuration "Instagram API (Unified Login)" id `1142562178678437`; redirect `https://app.closingsaif.com/api/auth/instagram/callback`
  (owner owns closingsaif.com; Meta requires https).
- App is Unpublished (development mode) — fine for the owner's own account.
- Insights permission (`instagram_manage_insights`) may need to be added to the use case if insights calls return permission errors.
- Secrets: `INSTAGRAM_ACCESS_TOKEN` (lifetime unverified — check via debug_token, refresh if 60-day), `META_APP_SECRET`.

## AI providers
Owner's spending ceiling: **$25/month per provider**. No credits were bought while setting these up.
- OpenAI: org monthly budget $25 with email alerts at $20 and $25 (the dashboard shows it as "not enforced" on the free tier);
  key "saif-command-center" has its own $25 hard limit. Secret: `OPENAI_API_KEY`.
- Anthropic: Individual account, no credits loaded, so there is no spend-limit screen yet. Keep auto-reload off and load at most $25.
  Key "saif-command-center", expires 2027-12-15. Secret: `ANTHROPIC_API_KEY`.
- xAI (Grok dashboard, Super plan): API use draws from the plan's weekly included usage; the "additional usage"
  monthly limit is **$0**, so nothing extra is charged. Raise it to at most $25 only if the included usage runs out.
  Key "saif-command-center" (Grok API type), expires after 180 days (about 2027-06-13). Secret: `XAI_API_KEY`.

## Hosted callbacks (added 2026-12-15)
- Google web client redirect URIs: `http://localhost:3000/api/auth/google/callback` and `https://app.closingsaif.com/api/auth/google/callback`;
  `closingsaif.com` is an authorized domain on the consent screen.
- TikTok sandbox "Saif Personal": Web and Desktop platforms both on. Login Kit Web redirect `https://app.closingsaif.com/api/auth/tiktok/callback`
  (Desktop keeps the localhost one). No URL-prefix verification was requested.
