# Nasamat Studio — Architecture & Delivery Plan

## Product decision

Nasamat Studio is a multi-tenant creator platform. Every creator signs in to a private workspace, configures their own Quranic content, generates original videos for their own channel identity, connects their own social accounts through official OAuth, and schedules publishing. The business model is free daily usage with configurable limits plus paid subscriptions.

The existing Nasamat projects are reused rather than replaced:
- `drobzila/nasamat-quran-publisher`: Next.js creator-facing product UI and existing TikTok OAuth/Pages prototype. It is the frontend product shell.
- `drobzila/quran-app`: Cloudflare Worker API, D1 database, account/session handling, encrypted social connection storage, and existing YouTube/Meta OAuth/statistics. It becomes the backend API.
- `drobzila/Quran_rendering`: Python/Manim Quran video renderer, including Arabic typography, reciters, audio, visual presets, AAC export and current GitHub Actions → R2 → publisher handoff. It remains a separate rendering engine and is adapted to accept per-job configuration; it is not copied into the web request path.

Existing deployed resources to preserve:
- Worker: `nasamat-quran-stats`
- D1: `nasamat-quran` (database id already configured in `wrangler.toml`)
- Existing Cloudflare Pages service binding `OAUTH_WORKER` is used by the current Pages frontend integration where configured.
- Existing OAuth credentials, secrets, and TikTok sandbox/review state must remain server-side and must not be overwritten or committed.

## High-level architecture

```text
Creator browser
  └── Next.js app (nasamat-quran-publisher / Cloudflare Pages)
       ├── Authenticated dashboard, editor, media library, calendar
       └── same-origin API requests
             └── Cloudflare Worker (quran-app / nasamat-quran-stats)
                  ├── D1: users, settings, jobs, assets, usage, plans, schedules
                  ├── encrypted OAuth credentials (never sent to browser)
                  ├── R2: generated MP4/audio/image assets
                  ├── Queues: render and publish task dispatch
                  └── Cron: due schedule scanning, token maintenance, cleanup
                         ├── Render worker: Quran_rendering Python/Manim
                         └── Platform adapters: YouTube, Meta/Instagram, TikTok
```

## Core services and ownership

| Concern | System of record / service |
|---|---|
| Authentication and sessions | Existing Worker + D1 users/sessions |
| Creator preferences | D1 creator_settings |
| Video generation | Quran_rendering invoked asynchronously |
| Generated files | Cloudflare R2; D1 stores metadata only |
| Job state | D1 render_jobs |
| Social OAuth secrets | Worker secrets + encrypted D1 connection payloads |
| Social account display metadata | D1 social_accounts |
| Scheduled publishing | D1 publish_jobs + Queue dispatch |
| Usage and quotas | D1 usage_daily + plans |
| Subscription entitlement | D1 subscriptions; payment provider integration later |
| Observability | structured Worker logs + per-job error fields |

## Tenant isolation and security invariants

1. Every creator-owned row includes `user_id`; every read/update/delete is scoped by the authenticated session's user id.
2. Never accept `user_id`, provider tokens, R2 keys, plan limits, or publish status as trusted browser input.
3. Social tokens are encrypted at rest with the existing AES-GCM token encryption key. They are never returned by API routes or logged.
4. OAuth uses one-time state, short expiry, exact redirect URIs, and the signed-in user who initiated the flow.
5. Render and publish workers receive opaque job IDs and load authoritative configuration server-side.
6. Quotas are checked and reserved atomically before queueing a render. Failed/cancelled jobs release reservations according to explicit job state.
7. Publishing is idempotent: a platform post is not retried blindly after an ambiguous response; store platform request/idempotency identifiers and reconcile first.
8. Quran text and hadith source metadata are immutable source data in generated jobs. Never fabricate hadith attribution or silently alter Quran text.
9. TikTok capabilities are gated by the exact approved product/scopes. Draft upload and direct publishing are separate capabilities.
10. User deletion must revoke/delete connected credentials, schedules, assets and profile data according to the published retention policy.

## Data model (initial)

- `users`, `sessions`, `oauth_states`, `connections`, `stats_cache`: existing account foundation.
- `creator_settings`: reciter, visual preset, language, output format and creator defaults.
- `social_accounts`: non-secret account/page metadata per connected destination.
- `plans`, `subscriptions`: free/paid entitlements and subscription state.
- `usage_daily`: daily render/publish/storage counters.
- `render_jobs`: requested content, configuration snapshot, lifecycle, output metadata and failure reason.
- `media_assets`: R2 object metadata, ownership, MIME type, size and retention state.
- `publish_jobs`: destination, scheduled time, caption overrides, state and external post reference.

## API boundaries

All API routes are authenticated unless explicitly marked public:
- `GET/PUT /api/studio/settings`
- `GET/POST /api/studio/renders`
- `GET /api/studio/renders/:id`
- `GET /api/studio/assets`
- `GET/POST /api/studio/publish-jobs`
- `PATCH/DELETE /api/studio/publish-jobs/:id`
- `GET /api/studio/usage`
- `GET /api/studio/plan`
- `GET /api/studio/connections` (metadata only)
- `POST /api/studio/connections/:provider/start` and callback routes

All IDs are opaque random identifiers. All endpoints derive tenant identity from the session, not request payloads.

## Job lifecycle

Render: `queued → rendering → uploading → ready`; terminal alternatives: `failed`, `cancelled`.
Publish: `scheduled → queued → publishing → published`; terminal alternatives: `failed`, `cancelled`, `needs_reauth`, `review_required`.

A render result is written to R2 and then registered in `media_assets`. A publish job can reference only an asset owned by the same user. Platform adapters validate media requirements and permissions immediately before publishing.

## Delivery phases

### Phase 1 — foundation (current)
- Preserve existing sign-in/session/OAuth/statistics behavior.
- Add creator settings, jobs, assets, usage, plan, subscription and social-account schema.
- Document API and tenant-isolation rules.
- Add authenticated API routes and schema tests in subsequent commits.

### Phase 2 — creator studio
- Connect the existing Next.js dashboard to real session-aware APIs.
- Implement settings, custom render request, job status, and asset library.
- Keep mock UI data out of production paths.

### Phase 3 — rendering pipeline
- Adapt Quran_rendering to accept validated per-user job configuration.
- Queue work asynchronously; upload output to R2; persist job completion.
- Keep GitHub Actions as an initial worker/dispatch option only where appropriate; move to a scalable worker when volume requires it.

### Phase 4 — publishing
- Normalize platform accounts and destination capabilities.
- Implement scheduling, retries, idempotency and per-platform caption overrides.
- Enable only approved OAuth scopes and platform features.

### Phase 5 — monetization and launch
- Add payment checkout/webhooks and paid entitlements.
- Add abuse prevention, retention/deletion workflows, monitoring, support and legal review.
- Load-test concurrency and storage limits before public launch.

## Initial product defaults

The free plan is represented as data, not hard-coded logic. Initial daily limits are intentionally configurable and must be tuned after measuring rendering cost and queue capacity. Paid plan prices and exact quotas are not committed in this architecture document.

## Non-goals for the first release

- No arbitrary video generation in the HTTP request/response cycle.
- No sharing social access tokens with the browser.
- No automatic posting to TikTok until the relevant permission is approved.
- No monetization before usage accounting and subscription entitlement checks are reliable.
