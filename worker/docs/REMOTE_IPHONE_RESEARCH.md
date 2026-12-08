# Can a remote physical-iPhone service run the Phase 2 tests? (Dec 8, 2026)

## Question
Is there a remotely accessible real-iPhone service that supports, for an **installed
Home Screen web app** (iOS 16.4+ Web Push): granting notification permission, receiving
Web Push, locking the screen, and going offline - so Vincent's involvement can drop to zero?

## Findings (documented sources only; no paid trials were started)
| Service | What its docs say | Fit |
|---|---|---|
| BrowserStack Live / App Live (real iOS) | Push banners do **not** appear on the Home Screen on its iOS devices; notifications are visible only in Notification Center. Push testing guidance is for native apps (TestFlight / App Store / entitlements). PWA FAQ covers "Add to Home Screen" only, not Web Push. Devices are wiped after each session, so an installed web app + subscription does not persist. | No documented support for installed-web-app push; banner/lock-screen visibility not testable. |
| Sauce Labs real devices | Push notification testing on iOS is for native apps only, needs private devices and app signing. Nothing on Web Push for Home Screen apps. | No. |
| LambdaTest real devices | No documentation found for Web Push to Home Screen web apps on iOS. | Unproven. |
| AWS Device Farm remote access | Generic remote access (app upload or browser, network shaping, screenshots). No statement on iOS Web Push, Home Screen install or screen lock. | Unproven. |

Other constraints that apply to any of them:
- iOS Web Push requires a user tap to grant permission inside the installed web app, and
  the subscription is tied to that device install. Shared cloud devices reset between sessions.
- "Locked screen" and "app closed" are hardware/OS states those services generally do not
  expose as controls; screen locking is not a documented feature of any of them.
- iOS revokes a Web Push subscription after about 3 pushes that show no notification
  (silent pushes), so tests must always show something (our probe notices do).

Sources:
- https://www.browserstack.com/support/faq/mobile/features-mobile/when-testing-the-push-notification-functionality-of-my-app-i-dont-see-any-notifications-in-the-home-screen-banner-on-browserstack-live-and-app-lives-ios-devices-why
- https://www.browserstack.com/support/faq/live/features-live/how-can-i-progressive-web-app-pwa-specific-scenarios-on-devices-in-live
- https://www.browserstack.com/guide/test-push-notifications-on-ios-devices
- https://docs.saucelabs.com/mobile-apps/live-testing/testing-push-notifications/
- https://docs.aws.amazon.com/devicefarm/latest/developerguide/remote-access.html
- https://dev.to/progressier/how-to-fix-ios-push-subscriptions-being-terminated-after-3-notifications-39a7
- https://webkit.org/?p=13878 (Web Push for Web Apps on iOS 16.4)

## Recommendation
Use Vincent's own iPhone with the automated plan. Everything except "did a banner
appear" is recorded automatically by three layers:
1. **Provider accepted** - Apple's push service returned 201 (server log).
2. **Service worker receipt** - the phone's service worker woke up, decided
   shown / duplicate / expired, and reported back with its clock offset.
3. **Listed in Notification Center** - the service worker checked
   `getNotifications()` right after showing it.
Only layer 4, **visibly seen by a person** (banner / lock screen), needs one human
confirmation at the end.

A paid remote-device trial could be tried later, but given the documentation it would
very likely confirm only layers 1-3, which we already get from the real phone. Not
started; would need Vincent's approval because it costs money.
