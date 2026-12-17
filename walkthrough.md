> **v1.0.47:** راجع `MIGRATION.md` لقائمة الإصلاحات الجديدة وخطوات نشر تسجيل الدخول من الخادم. البند 7 أدناه لم يُنفَّذ بعد.

# Security Summary

Following our cybersecurity, network, and reliability audits (`v1.0.43` and `v1.0.44`), all verified code-level vulnerabilities and functional bugs have been fixed:

1. **Instant server-side revocation on Dashboard password change & removal of unsealed takeover window (`firestore.rules`, `src/dashboard-source.jsx`)**:
   - `isPlatformAdmin()` now requires `platform_admins/{uid}.verifierEpoch == settings/dashboard_auth.adminProofVerifierHex`. Rotating the Dashboard password immediately rotates `adminProofVerifierHex`, automatically invalidating every previously logged-in admin session on the server.
   - Removed the unsealed legacy fallback from `platform_admins/{adminUid}` and `settings/dashboard_auth`. `settings/dashboard_auth` is strictly readable only by verified platform admins, and enrollment always requires a server-verified SHA-256 proof (`hashing.sha256(...)`).
2. **Blocked free Pro/VIP and rating forgery on account creation (`firestore.rules`)**:
   - Added `hasNoProtectedPlanFieldsOnCreate()` blocking `isPro`, `isVerifiedPro`, `isVipStore`, and all `subscription*` fields on `admins` and `workers` creation, plus blocking non-admin `workers` creation with non-zero `ratingScore` or `ratingCount`.
3. **Fixed overnight night-shift cutoff at midnight (`WorkerTelemetrySyncManager.kt`, `WorkerStepTracker.kt`)**:
   - Replaced calendar-date equality checks (`date != today`) with elapsed-window validation (`0 .. 14 hours` from shift start) and persisted the active shift start timestamp and date bucket so night shifts running past `00:00` continue tracking steps, activity, and telemetry seamlessly without resetting or aborting.
4. **Hardened `ntfy.sh` relay privacy and entropy (`src/app-source.jsx`, `src/dashboard-source.jsx`, `AlOstaBackgroundNotifier.kt`)**:
   - Redacted all `ntfy.sh` wake-up pings to a generic alert (zero worker names, project names, or financial amounts leave Firebase HTTPS), removed the unused client OneSignal HTTP block, and added automatic + one-tap 96-bit random `ntfyTopicPrefix` generation in the Dashboard to replace the static default prefix.
5. **Added cascading record cleanup on contractor/worker deletion (`src/dashboard-source.jsx`)**:
   - Deleting a contractor cleans up associated `projects`, `attendance`, `payments`, `expenses`, `advances`, `monthly_snapshots`, `notifications`, `ratings`, `market_requests`, `job_ads`, and `worker_telemetry` (and unlinks workers back to the labor market). Deleting a worker cleans up their `attendance`, `ratings`, `notifications`, `market_requests`, and `worker_telemetry`.
6. **Hardened Android WebView, TLS policy, and Portal Server (`MainActivity.kt`, `AlOstaSecurityVault.kt`, `network_security_config.xml`, `portal-server.js`)**:
   - Made WebView bridge origin verification fail-closed, disabled third-party cookies and arbitrary `file://` access, enforced HTTPS-only system CA trust anchors, and locked `portal-server.js` path containment, binary allowlist, HTTP `Range` validation, exact CORS allowlist, and browser security headers.
7. **Remaining infrastructure upgrades (requiring Firebase Console / Blaze plan outside the APK)**:
   - Publish the updated `firestore.rules` in Firebase Console (`craftsmanapp-3e46b`).
   - Full cross-tenant Firestore isolation (preventing one signed-in user from querying another contractor's records) and removing client-side password hashing require enabling Firebase Blaze + Cloud Functions with per-user Firebase Auth Custom Tokens and server-side FCM push delivery.
   - Sign public Play Store releases with a dedicated release keystore (`my-upload-key.jks`) and enable Firebase App Check (Play Integrity + reCAPTCHA v3).

## PoC Verification

All fixes were verified automatically via `tests/security-and-scale.test.js` (Tests 1–11) and `ExampleUnitTest.kt`:

- **Admin Revocation & Sealed Rules**: Verified `firestore.rules` enforces `verifierEpoch == adminProofVerifierHex`, contains zero unsealed legacy read/write bypasses, enforces `hasNoProtectedPlanFieldsOnCreate()` on `admins` and `workers`, and blocks forged `ratingScore`/`ratingCount` on `workers` creation.
- **Overnight Shift Continuity Across Midnight**: Verified in JUnit (`overnightShift_survivesMidnightRolloverAndExpiresAfterMaxDuration`) that both `WorkerTelemetrySyncManager.isShiftActiveWindow()` and `WorkerStepTracker.isShiftWindowValid()` remain `true` across a `22:00 -> 02:00` date rollover and return `false` after the 14-hour shift ceiling.
- **Random Push Prefix, Cascading Deletes, WebView/TLS & Portal Defense**: Verified `generateSecureNtfyPrefix` and `cascadeDeleteByField` in Dashboard, fail-closed `AlOstaSecurityVault.isTrustedWebViewOrigin(null/"")` in JUnit, strict `network_security_config.xml`, redacted `ntfy.sh` relay payloads, intact `src/app-source.jsx` (> 1 MB), and synced non-empty APKs/ZIP in both root `/` and `/public/`.
