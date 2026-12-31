# Live Engineer Tracking — architecture and plan

Goal: Zomato-style live tracking of engineers during service visits, owned by HelpDesk Pro, without a
Lystloc live-tracking subscription.

## Decisions (31 Dec 2026)

| Topic | Decision |
|---|---|
| GPS engine | Free **Traccar Client** app on engineers' phones posts straight to HelpDesk Pro (`/api/integrations/traccar`, OsmAnd/Traccar Client protocol). No separate Traccar server to host. A Traccar server can be put in front later (e.g. for hardware trackers) without changing the HelpDesk Pro side much. |
| Hosting | Small always-on VPS with HTTPS (Codespaces sleeps; phones and customer links need a fixed address). |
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

## Next phases (not built yet)

3. **Customer link hardening** — store only a hash of the tracking token, explicit expiry / revoke status, access log, rate limits per token; show "last updated" and stale state; WhatsApp share text with the link on Start Visit (manual send).
4. **Reports** — engineer-wise daily / monthly GPS km, work-order / customer / project travel, average travel time, arrival delay, GPS failure report; Excel / PDF export.
5. **Permissions** — Service Manager sees own team only; engineer sees own history; tracking access log.
6. **Real-time** — Server-Sent Events / WebSocket for the Live Map (polling stays as fallback).
7. **Retention** — separate retention for rejected points and session routes (today: `engineer_locations` 90 days).
8. **Own branded app** — background location inside the HelpDesk Pro app (Capacitor / native) once the pilot is stable.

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
