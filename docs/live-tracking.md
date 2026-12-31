# Live Engineer Tracking — architecture and plan

Goal: Zomato-style live tracking of engineers during service visits, owned by HelpDesk Pro, without a
Lystloc live-tracking subscription.

## Decisions (31 Dec 2026)

| Topic | Decision |
|---|---|
| GPS engine | Free **Traccar Client** app on engineers' phones posts straight to HelpDesk Pro (`/api/integrations/traccar`, OsmAnd/Traccar Client protocol). No separate Traccar server to host. A Traccar server can be put in front later (e.g. for hardware trackers) without changing the HelpDesk Pro side much. |
| Hosting | Small always-on VPS with HTTPS — **pending**: set up at final hosting time (everything is designed and built first). |
| WhatsApp | Manual share (wa.me with the message and link filled in) for now; Business API later. |
| Maps | Existing Leaflet + configurable tile provider (`MAP_TILE_URL`) and OSRM (`ROUTING_URL`). MapLibre is optional later. |

## What already existed (reused, not duplicated)

- Engineer ↔ login (`engineers.user_id`), ERPNext Employee ID, assignments (`call_engineers`).
- Trip buttons on the engineer's job: **On the way** (`on_the_way_at`) → **Reached** (`reached_at`, geo-fence check against `sites.geofence_m`) → travel allowance claim.
- `engineer_locations` (GPS points), `engineers.last_*` (live marker), coordinator **Live Map**, daily GPS trail.
- Customer tracking link `/t/{token}` showing the engineer only while on the way, with road km / ETA (OSRM, falls back to an estimate that is labelled as such).
- Site pins, site location link for customers, route cache.

## Phase 1–2 (built)

```
Phone: Traccar Client ──HTTPS──▶ /api/integrations/traccar
        device_id (secret)        │ device lookup by SHA-256 → Pending→Active on first message
                                  │ active tracking session for this engineer?  no → only "online" (privacy)
                                  │ validation: future/day-old, mock, accuracy, out-of-order, jump, tiny moves
                                  ▼
                       engineer_locations (session_id, device_id, quality)  ──▶ tracking_sessions (GPS km, counts)
                                                                             └▶ engineers.last_* (Live Map, customer link)
Start Visit (On the way) ─▶ session Active      Reached ─▶ Completed (+ road km)      Stop trip ─▶ Cancelled
Background job (5 min): call completed/cancelled, engineer reassigned, no GPS for N hours ─▶ session closed
GPS inside site geo-fence ─▶ "Arrival detected" notification (engineer still confirms Reached)
```

New tables (migration `0055_gps_tracking`):

- `gps_devices` — engineer, platform, model, mobile, identifier hash + last 4, status (Pending / Active / Disabled / Replaced), verified / last online / last position, battery. One working device per engineer (unique index).
- `gps_device_events` — registration, verification, replacement, disable / enable history.
- `tracking_sessions` — `TRK-…` reference, call, engineer, device, status (Active / Completed / Cancelled / Abandoned), start / arrival detected / reached / ended, start, destination and last position, **GPS km (measured)** and **road km (estimated)**, valid / rejected point counts. One active session per call + engineer.
- `engineer_locations` gains `device_id`, `session_id`, `quality` (null = valid), `battery_pct`; source `Traccar`.

Settings (`app_settings.gps_tracking`, Admin): tracking on, store only during a visit (default on), accuracy limit (100 m), jump speed (150 km/h), minimum move (15 m), stale after (10 min), abandon after (8 h), arrival detection, require a registered device for Start Visit.

Screens: Live Tracking → Live Map · Tracking Sessions (route map, measured vs estimated distance, rejected points) · GPS Devices (register with setup card, Test GPS, replace, disable, history) · Tracking Settings. Engineer job screen shows whether background GPS is arriving.

Errors: unknown / disabled devices and the clean-up job write to the Error Log (module Live Location).

## Built after Phase 1–2 (31 Dec 2026, go-ahead order)

1. **Customer link security** — `tracking_links`: SHA-256 lookup (+ timing-safe check), encrypted copy for re-sharing, one active link per call, linked session / engineer / customer, withdraw (never reactivated), expiry after the visit (or "withdraw at once" policy), 30-day cap. `tracking_link_access`: every attempt (Shown / Expired / Revoked / Invalid / Rate limited) with reason, device, user agent and a keyed hash of the IP — never the token or the IP. 20 unknown tokens per visitor in 10 min → blocked + Error Log. Old plain tokens migrated at start-up.
2. **Team-only access** — `tracking_teams` / `tracking_team_members` (dated membership, one current team per engineer, history kept). Team-only roles (setting, default *Manager*) see only their team on every tracking API: live map, trail, devices, sessions, links, access log, reports, exports and the real-time stream. Other ids give 404 and an Error Log "Unauthorized team access". Past trips stay with the manager of the team at trip start. "Create from ERPNext Reports To" builds teams when the ERPNext hierarchy is filled.
3. **WhatsApp on Start Visit (manual)** — after Start Visit the engineer sees the ready message (spec template) with Open WhatsApp / Copy message / Copy link / Mark as shared / Cancel. Status: Prepared → Shared (who, when, how, mobile) or Cancelled; never "sent" or "delivered". Invalid mobile → warning + Error Log.
4. **Real-time Live Map** — Server-Sent Events (`/api/live/stream`), filtered per viewer's scope; markers move without reload; polling every 20 s when the stream drops (browser reconnects automatically); signal per engineer: Live / Updating / Delayed / Offline / No GPS from phone / Tracking stopped / Tracking error. Single app instance (a second instance would need Redis pub/sub).
5. **Distance & Travel Reports** — 8 reports (daily, monthly, work order, customer, project, travel duration, arrival & delay, GPS quality), filters (dates, engineer, team, status, work order, project), Excel and PDF with logo / company / title / filters / generation time / totals / units, print. Straight line (Haversine), road (estimated) and actual GPS (measured) kept separate; missing data shown as Incomplete / Unavailable.

## Still open

- Customer page updates every 20 s by polling (no live stream for customers).
- WhatsApp Business API (automatic send + delivery status) when a provider is chosen.
- MapLibre / vector tiles (Leaflet + configurable tiles today).
- Own branded app with native background location (after the pilot).

## Pilot checklist (needs real phones and the VPS)

1. VPS with HTTPS; set `PUBLIC_URL=https://…` and `APP_ENV=production`; `npm run build && npm start` under a process manager.
2. Register two engineers' phones (GPS Devices → Register), set up Traccar Client from the setup card.
3. Device turns **Active** on the first message (proves identity and connectivity).
4. Start a real visit; lock the phone / switch apps for 10+ minutes while travelling; check the session route keeps growing (background tracking).
5. Turn on airplane mode for a few minutes; positions arrive after reconnecting (offline buffer).
6. Check battery drain over a working day; adjust Traccar Client frequency (60 s) and distance.
7. Compare session GPS km with the vehicle odometer on 3 trips.
8. Reach the site: "Arrival detected" notification, then Reached ends the session.

Background tracking is **not** claimed to work until steps 4–6 pass on real Android phones (some brands kill background apps unless battery optimisation is off).
