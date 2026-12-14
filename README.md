# Charity Auction — RBAuctionTool

A responsive live-auction application built with Next.js, TypeScript, Tailwind CSS, Supabase PostgreSQL/Auth/Realtime, and Netlify. Participants join with their name and email address, submit bids through an atomic database function, and receive accepted bids over a Supabase Realtime channel. A separate server-protected page manages an ordered queue of auction products and shows the donation total from the winning bids per product.

## What is included

- Anonymous participant sessions persisted across every product lot by the Supabase browser client
- Duplicate display-name prevention per product lot
- Realtime bid rankings, highest bid, leading participant, and connection state
- Incremental Realtime updates without per-event dashboard refetches, plus a single consistent reconnect snapshot
- Optional database-side batching of public bid/name notifications into a private Broadcast once per second, with automatic connection recovery
- Database-ranked leaderboard with one best bid per participant, personal rank, and final winner state
- A synchronized 15-second public start countdown using a shared application-server clock, followed by a configurable visual auction timer that remains display-only; closing stays a manual administrator action
- Atomic bid acceptance that locks the auction, derives participant identity from `auth.uid()`, enforces status/time and positive two-decimal amounts, and stores every accepted bid in PostgreSQL
- Row Level Security with no browser access to insert bids or change auction settings
- Protected `/admin` page for creating/editing, starting, and ending an auction, uploading automatically optimized product images, configuring how many distinct highest bidders win, and viewing the complete bid ranking with each person's highest bid, amount and bid time
- Downloadable Excel event template with validated, all-or-nothing queue import for up to 500 events
- Optional event hosts imported from Excel, editable in administration and displayed below the event name in presentation
- Queue reordering, safe duplication/deletion, explicit start/end confirmations, incremental Realtime admin updates with a polling fallback, and an append-only change audit
- Finalized-winner CSV export with private contacts and winning amounts
- Ordered product queue with one active lot and separate participants and bids for every product
- Setup, loading, empty, error, reconnection, upcoming, active, and ended states
- Responsive participant and administrator interfaces
- Public `/presentation` screen, opened from administration in a new tab, with fullscreen support, the current event, synchronized timer, and the top 10 bidders or all winning places when more than 10 can win; bid amounts appear in the leaderboard after the event ends
- Christmas welcome slide with a large participant-registration QR code, followed by separate auction and event starts
- Administrator selection of the event displayed between bidding rounds, including a preview before starting the 15-second countdown
- Live online-browser count in administration and presentation, including unregistered visitors and counting multiple tabs of the same browser once
- Animated snowfall on participant registration/rejoin and presentation pages, hidden when reduced motion is enabled and never intercepting clicks

## Local setup

Apply [`20261209162033_add_auction_hosts.sql`](supabase/migrations/20261209162033_add_auction_hosts.sql) after the preceding migrations before deploying the hosts field. It adds a public `hosts` text column (up to 500 characters), copies hosts when duplicating events and locks edits while bidding is active. The existing auction RLS and audit rules continue to apply. Older Excel templates remain importable. Hosts previously appended as a trailing `Hosts: …` paragraph are recognized by administration and presentation and move into the separate field when the event is next saved. The migration has not been applied to the hosted project.

Requirements: Node.js 22+ and npm. Supabase is optional for the local demo.

```bash
npm install
npm run dev
```

Open `http://localhost:3000`. Administration is at `http://localhost:3000/admin`.

Presentation view is available after administrator sign-in. Its button stays in the administration header while the event manager loads and while events are selected, created or edited. It disappears after sign-out. An authenticated local demo also shows the button. Opening `/presentation` directly without a valid admin session redirects to `/admin`; expired or invalid sessions are rejected. The session requirement also applies to local development demos.

For a shared room display, choose **Presentation view** in the administration header after sign-in and select **Fullscreen** in the new tab. The screen follows event changes automatically and displays the top 10 public bidder names, without requiring registration. If more than 10 people can win, it displays as many places as the configured winner count. Fewer bidders produce fewer rows; only winning places receive winner highlighting. The starting price is always visible with its currency. Bid amounts stay hidden until the administrator ends the event; the final leaderboard then shows bid amounts. There are no automatic page changes. The event and leaderboard share the width equally on standard landscape displays. The description reserves at least three lines in dark, high-contrast text, with a minimum font size of 20px, about 25px at Full HD and 50px at 4K. Text is never automatically shrunk or truncated; descriptions should fit within three rendered lines at 1280×720. The uploaded image or screenshot has its own frame matching its actual aspect ratio, without cropping or solid side bars. It scales to the available space above the event details, keeping the full image, description and timer visible together. The description, timer and ranking fit the viewport without scrolling for these presentation sizes and short descriptions. For projection, use a 16:9 output at 1920×1080, browser zoom at 100%, and fullscreen; physical screen size does not change the layout. A periodic refresh also recovers missed event changes and bids. The shared local demo synchronizes with other tabs in the same browser.

During bidding, the participant view displays the starting price with its currency beside Winner spots in the event details, both before the event starts and during bidding. Names, ranks and winning-place indicators appear without bid amounts. Bid confirmations also omit amounts. After the administrator ends the event, the final leaderboard, final leader and personal result dialog show the final bid amounts. Participants can still enter and submit a bid while bidding is open. Administration shows amounts throughout; an elapsed visual timer alone does not reveal public amounts.

Administration and presentation show the current online count in their headers. Supabase Presence on the public `auction-online` channel counts connected browsers across all views, including visitors who have not registered or bid. An opaque browser ID in local storage prevents duplicate counting across tabs; no names, emails or Auth identifiers are published. The count follows connections, independently of the current event or registered-participant total. It displays `—` during connection loss and updates after reconnecting. The channel shares the existing Realtime socket and requires no database migration. The local demo counts its one local browser.

In development, missing Supabase environment variables automatically enable local demo mode. It includes a live sample lot, participants, bids, working bid submission, and an editable administration page. Demo changes are stored in the browser and can be reset from either page. Production fails closed with a configuration screen unless `NEXT_PUBLIC_DEMO_MODE=true` is set intentionally.

Set `NEXT_PUBLIC_DEMO_MODE=true` to force the local demo while keeping Supabase credentials in `.env.local`.

To connect Supabase later, copy `.env.example` to `.env.local` (`Copy-Item .env.example .env.local` in PowerShell), fill in the project values, and restart the development server.

## Presentation event selection

Before the auction starts, `/presentation` shows a Christmas welcome slide headed **OPS / IND / PXP Charity Auction**, with a large copy of `AuctionTool.jpg`. The QR link leads to participant registration, which remains available before any event opens for bidding. The welcome slide stays visible after reloading.

Choose **Start auction** in administration to show the first saved event in queue order. This selects that event in administration too, and leaves its status `upcoming`, its timer stopped, and bidding closed. The first event is chosen on the server using the saved queue order, regardless of which event the administrator was editing. Then choose **Start this event** to begin its 15-second countdown and open bidding. The event-start button is disabled while the welcome slide is displayed.

Between rounds, select a saved event in the admin queue and choose **Show in presentation**. The presentation changes to that event on every connected display, including after reloading. This does not start bidding or its timer. The admin queue marks the displayed event with **On presentation**. Unsaved form changes are not published by this action.

Choose **Start this event** when ready. Presentation automatically follows the active event and shows the existing 15-second countdown. Presentation selection is disabled for the entire active round, including the countdown. Ending bidding keeps that event's final result on screen until another event is shown. Participants retain their personal final result until the next event actually starts.

Before deploying this feature, apply [20261201211907_select_presentation_auction.sql](supabase/migrations/20261201211907_select_presentation_auction.sql) after the earlier migrations. It adds a single shared selection, a server-only selection RPC, and automatic selection on event start. The existing auctions Realtime publication and recovery polling distribute it; no additional channel or environment variable is needed. The local demo supports the same workflow across tabs of one browser.

Also apply [20261202093015_start_auction_presentation.sql](supabase/migrations/20261202093015_start_auction_presentation.sql) before deploying the welcome/start workflow. It adds the server-only auction-start RPC and removes the earlier migration's initial presentation selection only when every event is still upcoming with no start/end timestamps. Active events and existing results keep their selection. Repeated auction starts are rejected. This migration has been verified locally in PostgreSQL and has not been applied to the hosted project.

The browser check in `scripts/qa-presentation-welcome.mjs` verifies welcome/reload behavior, QR image loading, registration availability, the two separate starts, and layout at 720p, Full HD, 4K and 390×844. It uses an isolated local demo server and headless Chromium, with the same `QA_ORIGIN`, `QA_DEBUG_ORIGIN` and `QA_ADMIN_SECRET` inputs as `qa-presentation-selection.mjs`; it does not change hosted auction data.

## Supabase setup

1. Create or select a Supabase project.
2. In **Authentication → Providers → Anonymous**, enable anonymous sign-ins. This is required: a participant's database record is bound to an anonymous Auth user, rather than trusting a participant ID sent by the browser.
3. Apply all files in [`supabase/migrations`](supabase/migrations) in filename order.
4. Optionally apply [`supabase/seed.sql`](supabase/seed.sql) to create the preview auction. Otherwise, configure the environment and create the first lot at `/admin`.

With the Supabase CLI linked to the project:

```bash
supabase db push
supabase db seed  # optional preview data
```

Alternatively, paste each migration into **SQL Editor** and run them in filename order. The migrations create the tables, queue order, constraints, RLS policies, RPC functions, grants, indexes, and Realtime publication entries. No additional Realtime policy step is required. In **Database → Pipelines**, verify `auctions`, `bids`, and `participants` appear in the `supabase_realtime` publication.

The migrations grant public read access only to auction display data, participant names, accepted bids, and the controlled leaderboard RPC. Email addresses, login throttling records, audit entries, and payment reconciliation live in the private schema. Browser roles cannot insert/update/delete auction data directly. `join_auction_with_contact`, `get_my_participant_with_contact`, `get_my_auction_identity_with_contact`, and `place_bid` are the participant RPCs used by the current client, and they are available only to authenticated users. After joining once, the browser reuses the verified anonymous session, name, and email to enter each following product lot automatically.

If a participant loses their session, they can enter the same name and email in **Join or rejoin auction**. Names are matched without casing differences; surrounding spaces are trimmed and emails are normalized to lowercase. The registration is assigned to the new anonymous Auth session while its participant ID, creation time, contact, accepted bids, rank and finalized winners remain intact. Following lots reuse matching pre-existing registrations when continuity joins them. A different email cannot claim an existing name. The previous session loses access to that participant; its next bid returns the registration form. A local Auth sign-out also returns the form. After event end, **Rejoin to see your result** lets existing participants recover their personal result; new registrations remain closed. Rejoining requires no email link, code or password: anyone who knows both self-reported details can obtain this access.

Apply [`20261116221741_rejoin_participant_with_contact.sql`](supabase/migrations/20261116221741_rejoin_participant_with_contact.sql) after preceding migrations before using this behavior with hosted data. It updates registration and checks the current participant owner after locking the auction during bid acceptance, so a waiting bid from a superseded session cannot use stale ownership. No existing participant, bid or winner records are deleted. The migration has been tested locally in PostgreSQL; it has not been applied to the hosted project.

## Environment variables

Copy `.env.example` to `.env.local` and set:

| Variable | Exposure | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Browser-safe | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Browser-safe | Supabase publishable key (the legacy anon key also works) |
| `NEXT_PUBLIC_BATCHED_REALTIME` | Browser-safe | `true` enables private Broadcast batches after the migration and Cron checks; default `false` retains Postgres Changes |
| `SUPABASE_SERVICE_ROLE_KEY` | Server only | Allows the protected admin API to manage auctions |
| `ADMIN_SECRET` | Server only | Administrator login secret; use at least 16 random characters |

Never prefix the service-role key or administrator secret with `NEXT_PUBLIC_`. Do not commit `.env.local`; secret-bearing `.env*` files are ignored.

## Create and run the product queue

1. Start the app and visit `/admin`.
2. Enter the value configured as `ADMIN_SECRET`. A randomized, signed, HTTP-only, same-site cookie is issued for eight hours. Five failed attempts from one address trigger a 15-minute database-backed block.
3. Enter the product name, description, optional PNG/JPEG image (up to 4 MB), starting price (the minimum accepted bid), number of winning bidders, and three-letter currency code, then add the product to the queue. Repeat this for every product. The server creates a public `product-images` Supabase Storage bucket on the first upload; browser clients never receive the server key or direct upload permission. Winner places are assigned to the highest bids from distinct participants, so one participant cannot occupy multiple winner places.
4. For bulk entry, choose **Download Excel template**, fill the `Events` sheet, and upload it with **Import Excel**. The columns cover the same event rules as the manual form plus an optional public HTTPS image URL. Blank rule cells use the form defaults. Rows are appended to the queue in spreadsheet order and always start as `upcoming`. The file is fully validated first, so one invalid row prevents the entire import instead of creating a partial queue.
5. Reorder or duplicate upcoming products as needed. Deletion is allowed only while a product is upcoming and has no registrations or bids.
6. Select a queued product and choose **Start this event** when bidding should open. Starting it atomically ends any previous active lot and shows everyone a synchronized 15-second countdown; bids are accepted only after it reaches zero. Choose **End bidding** to close it. Both actions require confirmation. While bidding is live, every event setting is read-only. Pricing, currency, winner count, and timer rules remain immutable after the event ends; descriptive content can then be corrected again.
7. For ended products, review the finalized winners and download the CSV report from **Export winners**.
8. To clear all bids and participant registrations while keeping the events, choose **Delete bids & participants** in the admin toolbar and type `DELETE`. Contact details, winners and payment records are also deleted. Events, images, configuration, queue order, presentation selection and current statuses are kept. Live events continue accepting new registrations and bids.
9. To clear bids for one event, select it in the queue, choose **Delete bids** in the event editor and type `DELETE`. Only that event's bids, winners and payment records are deleted. All participant registrations/contact details and other events' activity are kept. This works for upcoming, live and ended events; it does not reopen an ended event.
   After deleting all bids for an ended event, choose **Reopen this event** and confirm **Reopen event**. The event returns to `upcoming` with cleared start/end timestamps, preserving participants, images and settings. Reopening preserves the presentation selection and other events, including any active event. Choose **Start this event** separately when ready to begin the usual 15-second countdown. Reopening is disabled while this event still has bids or winner data, and the server verifies this again in the same transaction. The local demo supports the same workflow.
10. To clear the entire auction, choose **Reset database**, review the deletion summary, and type `RESET` before confirming. This permanently removes every event, registration/contact, bid, winner and payment record, including live events. Download reports first if needed. Event images in this project's Storage bucket are removed after the database transaction; images reused by newly created events are retained. A cleanup failure is reported separately. Administrator configuration, anonymous Auth accounts and the audit trail are retained. The local demo clears only its browser data; **Reset demo** still restores the sample events.

Apply [`20261214165456_clear_auction_activity.sql`](supabase/migrations/20261214165456_clear_auction_activity.sql) after the preceding migrations before using the two activity deletion actions on a hosted project. It installs a server-only transaction and an event revision for refreshing connected rankings and participant sessions. Applying it does not delete any data. The API requires an admin session, a same-origin POST, a validated deletion scope and the exact `DELETE` confirmation. Auth accounts, event images and administrator settings are retained. Both actions also work in the local demo. The migration has been tested locally and has not been applied to the hosted project; a GitHub push or Netlify deployment does not apply it.

Apply [`20261214173108_reopen_cleared_auction.sql`](supabase/migrations/20261214173108_reopen_cleared_auction.sql), then [`20261214174342_reopen_without_start.sql`](supabase/migrations/20261214174342_reopen_without_start.sql) after the activity deletion migration before reopening hosted events. The first adds the server-only reopening RPC and permits ended-to-upcoming only when bids and winners are absent and timestamps are cleared. The second makes reopening return the event to `upcoming` for a separate start, preserving other events and presentation selection. Other lifecycle/rule protections remain in place. Installing the migrations does not reopen events or remove data. They have been tested locally and have not been applied to the hosted project.

Apply [`20261202180422_reset_auction_data.sql`](supabase/migrations/20261202180422_reset_auction_data.sql) after the preceding migrations before using database reset on a hosted project. Applying the migration creates the server-only reset function; it does not delete any auction data. Browser roles cannot call it directly, and the protected API requires an admin session, a same-origin POST and the explicit `RESET` confirmation. The reset transaction retains DELETE audit and Realtime notifications so connected presentation and participant views return to their waiting state.

If administration reports **Database reset is not available yet**, run that migration in the project's **SQL Editor**, then reload `/admin`. The optional Broadcast outbox is not required to install or use reset. The migration can be run again safely and requests a PostgREST schema refresh. A GitHub push or Netlify deployment does not apply Supabase SQL migrations.

If Netlify logs report **DELETE requires a WHERE clause**, rerun the current reset migration. It explicitly filters each deletion to the locked event IDs and the pending outbox range, satisfying the Data API's safe-update guard. The rollback diagnostic in SQL Editor alone does not exercise that Data API session setting.

The admin product cards and bid ranking show a donation total calculated in PostgreSQL. It sums the highest bid from each participant currently occupying a winning place. Ended events use their persisted winning amounts. Earlier increases by the same participant are not counted again. Participant emails are visible only in protected administration.

Bids must be positive, at least the event's starting price, and have at most two decimals, up to the database limit of `9,999,999,999.99`. A bid exactly equal to the starting price is accepted. Bids may be below or equal to the current highest bid or below a participant's previous bid, provided they meet the starting price. Every accepted submission is a separate database record. Each participant's highest accepted bid determines their rank; a lower follow-up does not withdraw or reduce an earlier bid. Ties use the earlier bid timestamp, then the bid ID. Identical bids from different participants are all accepted. The 300-millisecond per-participant repeat-submission protection remains in place.

Apply [`20261122164238_enforce_starting_price.sql`](supabase/migrations/20261122164238_enforce_starting_price.sql) after all preceding migrations before deploying the updated client. It checks the starting price inside `place_bid` while the auction is locked, so direct RPC requests cannot bypass the client check. Existing bids, ranks and finalized winners are preserved. Existing `minimum_increment` and `maximum_bid_difference` settings and Excel columns remain compatible with old records and templates, but no longer restrict bid amounts. They are hidden in the admin form; leave the corresponding optional Excel cells blank.
The public start countdown and the following auction timer both use the product's server-recorded start time. Every view calibrates against the same application-server time through `/api/auction-clock`, accounts for half the measured round trip, and advances with the browser's monotonic clock. Calibration repeats once per minute and on reconnect or visibility restoration, so incorrect device clocks do not shift the countdown. Bid entry waits for the first successful calibration. Reaching `00:00` on the auction timer does not reject bids or end the product; bidding remains active until an administrator chooses **End bidding**. PostgreSQL remains authoritative for accepting bids.

After an event ends, its final leaderboard remains publicly visible without requiring registration and shows names, ranks, winner status and final bid amounts. The participant view has no recent activity feed; rank and winner status come from the complete database leaderboard.

When a page comes back online, becomes visible again, or rejoins the event queue channel, it reloads the queue before refreshing the current event. All public views reconcile every 15 seconds while visible, or every 10 seconds during recovery. Concurrent queue and dashboard requests are combined; newer Realtime changes are replayed over responses captured before those changes. At event end, the public views fetch a fresh final snapshot. A public view reports **Live** only after both necessary channels and its dashboard snapshot are ready; bid entry is disabled while it synchronizes.

All views process Realtime notifications in fixed 16-millisecond display windows. A burst is deduplicated and ranked as a group per window; continuous traffic never postpones the display deadline. New accepted bids remain visible while a snapshot request is pending, and notifications received during that request are replayed over its response. Administration uses the same complete public dashboard leaderboard for its visible ranking, winning places and live donation totals. The ranking shows every bidder once, with their highest bid and its timestamp, including bids older than the latest 500 accepted bids returned by the protected history RPC. Private contact details and finalized reports still come only from protected API reads, coalesced over one second. Initial same-event loads are deduplicated. Background reads do not overlap: updates arriving during a request schedule one follow-up. Rejoining, returning online, visibility restoration, and a 15-second fallback also refresh administration. The administrator's selected event, unsaved form edits and new-event form are preserved. Repeated currency/time formatting reuses formatters, and unchanged administration ranking rows do not rerender.

### Batched live transport

The implementation is prepared and locally verified; it has not been activated in the existing hosted project. Apply [`20261112092653_batch_auction_broadcast.sql`](supabase/migrations/20261112092653_batch_auction_broadcast.sql) after all preceding migrations, including the any-positive-bid rule. It creates a private transactional outbox and the `auction-live-batches` Cron job. Once per second the job sends up to 1,000 public bid/name records together to the receive-only private topic `auction-live`. Failed database message inserts retain the queue for retry; overflow is delivered on later ticks. Every bid remains a separate database record. Event starts, ends and queue changes retain their low-volume Postgres Changes channel. Snapshots still recover notifications missed after a successful send.

Verify the job, private channel authorization and actual delivery on staging using [`LIVE_AUCTION_RUNBOOK.md`](LIVE_AUCTION_RUNBOOK.md), then set `NEXT_PUBLIC_BATCHED_REALTIME=true` and rebuild/redeploy. Next.js embeds this switch into the browser bundle at build time. Until then, the existing transport stays enabled. Returning the switch to `false` and rebuilding restores it without changing bid data.

All views automatically obtain or reuse an anonymous Auth session to receive the private stream, including presentation and administration. This creates no participant registration and sends no private contact data. Configure the relevant Auth limits for guests sharing one public venue IP. Connection setup failures retry automatically with increasing delays; the SDK handles established channel reconnects.

A participant sees their accepted RPC receipt immediately; other views normally update on the next one-second tick plus network/render latency. More than 1,000 queued records, failed sends or service overload increase that delay. The publisher limit is a notification limit, not a proven database bid-throughput guarantee. With 300 connected views and one batch per second, the bid/name stream produces about 300 WebSocket deliveries per second instead of one delivery per bid per view. Lifecycle traffic, connections, payload size, database work and hosting usage still count toward service limits. Bid RPCs and the Cron publisher run directly in Supabase; they do not require a Netlify function per bid.

The browser fixture check in `scripts/qa-realtime-bursts.mjs` runs against an isolated local production server and a headless Chromium debugging endpoint (`QA_ORIGIN` and `QA_DEBUG_ORIGIN`, default ports 3001 and 9228). It intercepts all Supabase traffic and administration API requests and writes results to `qa/realtime-burst-results.json`. For a build with batching enabled, set `QA_BATCHED_REALTIME=true`; `QA_RESULT_NAME` allows a separate result filename. This tests delivered-message processing and view convergence, without placing real bids or measuring hosted service capacity.

Realtime delivers updates with normal network latency; simultaneous rendering in the same millisecond on independent devices is not guaranteed. Periodic reconciliation repairs silently missed notifications when network requests succeed. Neither a disconnected device nor an overloaded service can be guaranteed to display the latest state until connectivity recovers.

## Test two participants

1. Start the auction from `/admin`.
2. Open `/` in a normal browser window and join with one name and email address.
3. Open `/` in a private/incognito window and join with a different name and email address. A separate browser profile is needed because an anonymous Auth session can have only one participant identity per auction.
4. Place a valid bid in one window. The other window should update without a refresh and show the new amount, participant, and server timestamp.
5. Submit a lower bid and the same amount from both participants. All should be saved, with consistent rankings in the bidder, admin and presentation views. Verify that a lower follow-up leaves the previous personal best in place. Then try an invalid amount, duplicate registration name, rapid double-clicks, and a bid after ending the auction; those should be rejected or deduplicated safely.

The auction row is locked inside `place_bid`, so acceptance is serialized with event finalization and repeat submissions. Competing participants do not invalidate each other's bid amounts.

## Checks

```bash
npm run typecheck
npm run lint
npm test
npm run build
npm run loadtest:auction -- --help
```

The tests cover currency parsing, live rankings, winner selection, database acceptance and batch recovery. The database tests apply all migrations to isolated PGlite PostgreSQL through `test-auction-database.ts`. Managed Supabase Auth, Realtime and Cron services are adapted, and unsupported pgcrypto/pg_cron extension declarations are omitted; application functions, triggers and RLS execute as real PostgreSQL. They verify persistence of low and equal bids, invalid amounts, permissions, registration, repeat protection, event boundaries, 300 bids in one public-only batch, overflow and silent send failures. Real multi-connection contention, Cron scheduling and hosted Realtime delivery still require a disposable Supabase staging project.

For the 300-participant rehearsal, production settings, acceptance criteria, and incident procedure, follow [`LIVE_AUCTION_RUNBOOK.md`](LIVE_AUCTION_RUNBOOK.md).

## Netlify deployment

The repository includes [`netlify.toml`](netlify.toml) with `npm run build`, Node.js 22, and the official Netlify Next.js runtime.

In **Netlify → Site configuration → Environment variables**, configure the four required connection/admin variables above for the Production context (and Deploy Previews if needed). Set the optional batching switch only after database verification. Trigger a new deploy after changing environment variables. The application uses the hosted Supabase project in production and has no dependency on a local server or local database.

Admin requests validate the browser's exact Origin against the request URL. On Netlify they also accept the main public site origin from Netlify's read-only runtime variables `SITE_ID` and `URL`, because the Next.js adapter can supply a different internal URL. No additional variable is required. Client-provided Host and forwarded headers do not authorize another origin; missing, malformed and foreign Origins remain rejected in production.

For Supabase Auth, add the final Netlify domain under **Authentication → URL Configuration**. Anonymous sign-in itself does not redirect, but setting the project site URL now avoids surprises if other providers are added later.

## Security and production limitations

This is an MVP, not a real-money auction platform. Before accepting valuable or regulated bids, add verified user accounts, legal terms and consent, abuse/rate limiting, bot protection, audit-log retention, administrator roles with MFA, monitoring and alerting, backups/recovery tests, and integration tests against a staging database. Add an explicit confirmation step and auction-specific bid/cancellation rules where required by law.

Anonymous Auth binds actions to a browser session, but a participant can clear storage or use another browser to obtain another identity. Names and email addresses are self-reported and are not verified. The admin secret is a shared credential; rotate it if exposed and replace it with individual administrator accounts and role claims for multi-admin use. The service-role key is confined to server routes, but those routes should receive platform-level rate limiting before public launch.

The app manages an ordered product queue with exactly one active lot at a time. Supporting simultaneous auction rooms requires auction-specific routes and room selection. Automatic scheduled transitions are not included; start/end are admin actions, while the bid function still enforces any configured time bounds. Money uses two-decimal `numeric` values and a configurable ISO currency code; it does not handle currencies with unusual minor units.
