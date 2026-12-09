# Vault alerts onboarding (approved by Vincent Dec 9, 2026 for the production deployment; not deployed yet)

## What members see
- **Opens by itself.** It opens once per visit to Drop Watch when all of these are true:
  - the member has Vault access;
  - this device is not connected;
  - the member did not skip setup on this device;
  - the member did not opt out on purpose.
- **Detected per device.** The setup checks these, in this order:
  - opened inside another app (Instagram, Discord, Gmail…);
  - iOS older than 16.4;
  - running from the Home Screen (standalone) or not;
  - push support;
  - notification permission;
  - whether the server has this device registered.
  Steps that are already done are never shown again. "Connected" means permission is granted AND the server has this
  exact device. A subscription only in the browser is not enough.
- **iPhone.**
  - The required warning text is shown on every iPhone screen.
  - Tabs for iOS 26 (••• → Share → Add to Home Screen → Open as Web App → Add) and for iOS 16.4–18 (Share → Add to Home Screen → Add).
  - Edit Actions… is the fallback when Add to Home Screen is missing.
  - Then: open RatLab from the icon, tap "Activate my Vault alerts", tap Allow.
  - Safari 26 reports iOS 18.6 in its user agent, so the default tab is picked from Version/26.
- **Android and desktop.** One Activate step. Android gets an optional Install app tip. Each platform has its own
  instructions for blocked permission.
- **System prompt.** The real system permission prompt appears only after the member taps Activate. Nothing simulates it.
- **Test alert.**
  - Goes to THIS device only.
  - Limited to 3 an hour per member.
  - Blocked while the kill switch is on, and while member delivery is not live.
  - After it is sent, the member is asked "Did it arrive?". Yes records a confirmed test. No opens troubleshooting.
  - Acceptance by Apple or Google is never shown as delivery.
- **Skip.** An explicit in-app warning: "this phone will NOT get Vault drop alerts". Skipping is remembered per device.
- **Drop Watch banner.** A persistent "Alerts aren't connected on this phone" banner with a Set up alerts button, shown
  until the device is connected.
- **Turning alerts off** records "opted-out". Setup then never opens automatically again; the banner still offers it.

## Owner dashboard (Accounts)
Each Vault member gets one of these statuses:
- Connected · n devices (+ "test confirmed <date>")
- Registered, not receiving now
- Notifications blocked on their device (only if the device reported it)
- Skipped setup
- Setup incomplete (+ "not on Home Screen yet")
- Opted out
- Unknown (no device has reported)

Nothing is inferred for devices that never reported. Endpoints are never shown, and report ids are truncated.

## Server (worker/src/index.js)
- `POST /onboarding` stores the state: done, skipped, opted-out or confirmed. It never touches Vault access or subscriptions.
- `POST /device-report` stores device self-reports, last 5 per account.
- `POST /device-test` sends to the caller's own device only. It is refused when the device is not registered, under the
  kill switch (stopped), when member delivery is not live, or past the rate limit.
- `/feed` adds `delivery {mode, live, stopped}` and `onboarding`.
- `/admin/users` adds `devices`, `onboarding`, `reports` and `deliveryInForce`.
- Real release routing is unchanged. A self-test is an item with `only` set to one device. Member self-tests are Vincent's approved exception to the owner-only test rule (Dec 9). Web push is the only delivery method (ntfy retired).

## Tests
- `onboarding.test.mjs` (server, 5): self-test reaches one device only; refusals and rate limit; kill switch and
  not-live ceiling; real routing unchanged; onboarding answers leave Vault and subscriptions unchanged.
- `onboarding-ui.test.mjs` (site, 20): the step chosen for each device state, and the owner status line. Both functions
  are lifted from the shipped index.html.

## Limitations
- **No real iPhone screenshots.** The steps use the real icon shapes and button names. Each step has an image slot,
  art/onboarding/<name>.png, that shows nothing until real screenshots captured on an iPhone are added. No system UI is drawn or faked.
- **Delivery.** The server can confirm a hand-off to Apple or Google, not that the alert appeared. Only the member's
  "Yes, I got it" counts as received.
- **Opened inside another app.** Detection uses the user agent and can miss some apps. The troubleshooting covers it.
- **Owner view.** "Receives" reflects the delivery mode in force. While the kill switch is on, the Health panel shows that pause.
