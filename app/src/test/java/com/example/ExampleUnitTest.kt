package com.example

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ExampleUnitTest {

    @Test
    fun pbkdf2Hash_isDeterministicAndSalted() {
        val hash1 = AlOstaSecurityVault.pbkdf2Hash("waad2026", "admin_user_1")
        val hash2 = AlOstaSecurityVault.pbkdf2Hash("waad2026", "admin_user_1")
        val differentSaltHash = AlOstaSecurityVault.pbkdf2Hash("waad2026", "admin_user_2")
        val differentSecretHash = AlOstaSecurityVault.pbkdf2Hash("wrong_pass", "admin_user_1")

        assertEquals(64, hash1.length)
        assertEquals(hash1, hash2)
        assertNotEquals(hash1, differentSaltHash)
        assertNotEquals(hash1, differentSecretHash)
    }

    @Test
    fun isTrustedWebViewOrigin_enforcesAssetIsolation() {
        assertTrue(AlOstaSecurityVault.isTrustedWebViewOrigin("file:///android_asset/index.html"))
        assertTrue(AlOstaSecurityVault.isTrustedWebViewOrigin("file:///android_asset/dashboard.html?storePortal=ST-123456"))
        assertTrue(AlOstaSecurityVault.isTrustedWebViewOrigin("about:blank"))

        // Untrusted, null, or blank origins must be blocked from accessing privileged bridge (fail-closed)
        assertFalse(AlOstaSecurityVault.isTrustedWebViewOrigin(null))
        assertFalse(AlOstaSecurityVault.isTrustedWebViewOrigin(""))
        assertFalse(AlOstaSecurityVault.isTrustedWebViewOrigin("   "))
        assertFalse(AlOstaSecurityVault.isTrustedWebViewOrigin("https://evil.example.com/phish.html"))
        assertFalse(AlOstaSecurityVault.isTrustedWebViewOrigin("http://malicious.site/"))
        assertFalse(AlOstaSecurityVault.isTrustedWebViewOrigin("file:///data/data/com.aistudio.alosta.wpc90x/shared_prefs/al_osta_local_db.xml"))
        assertFalse(AlOstaSecurityVault.isTrustedWebViewOrigin("javascript:alert(1)"))
    }

    @Test
    fun isSafeExternalHttpUrl_blocksLoopbackMetadataAndFileProtocols() {
        assertTrue(AlOstaSecurityVault.isSafeExternalHttpUrl("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view"))
        assertTrue(AlOstaSecurityVault.isSafeExternalHttpUrl("https://maps.app.goo.gl/xyz123"))

        // SSRF & local/loopback targets must be blocked
        assertFalse(AlOstaSecurityVault.isSafeExternalHttpUrl("http://127.0.0.1:8080/admin"))
        assertFalse(AlOstaSecurityVault.isSafeExternalHttpUrl("http://localhost/secret"))
        assertFalse(AlOstaSecurityVault.isSafeExternalHttpUrl("http://169.254.169.254/latest/meta-data/"))
        assertFalse(AlOstaSecurityVault.isSafeExternalHttpUrl("http://10.0.2.2:3000/"))
        assertFalse(AlOstaSecurityVault.isSafeExternalHttpUrl("http://0.0.0.0/"))
        assertFalse(AlOstaSecurityVault.isSafeExternalHttpUrl("file:///etc/hosts"))
        assertFalse(AlOstaSecurityVault.isSafeExternalHttpUrl("javascript:alert(1)"))
    }

    @Test
    fun isSafeIntentUrl_blocksXssAndLocalFileSchemes() {
        assertTrue(AlOstaSecurityVault.isSafeIntentUrl("https://wa.me/9647701234567"))
        assertTrue(AlOstaSecurityVault.isSafeIntentUrl("whatsapp://send?phone=9647701234567"))
        assertTrue(AlOstaSecurityVault.isSafeIntentUrl("tel:07701234567"))
        assertTrue(AlOstaSecurityVault.isSafeIntentUrl("geo:33.3152,44.3661"))
        assertTrue(AlOstaSecurityVault.isSafeIntentUrl("alosta://store?storePortal=store_1&code=ST-ABCDEF"))

        assertFalse(AlOstaSecurityVault.isSafeIntentUrl("javascript:window.AndroidApp.loadLocalDb()"))
        assertFalse(AlOstaSecurityVault.isSafeIntentUrl("vbscript:msgbox(1)"))
        assertFalse(AlOstaSecurityVault.isSafeIntentUrl("file:///data/data/com.aistudio.alosta.wpc90x/"))
        assertFalse(AlOstaSecurityVault.isSafeIntentUrl("content://com.android.contacts/contacts"))
        assertFalse(AlOstaSecurityVault.isSafeIntentUrl("data:text/html,<script>alert(1)</script>"))
        // Hardened intent:// checks: allow clean external intents, reject embedded script/file/component hijacking
        assertTrue(AlOstaSecurityVault.isSafeIntentUrl("intent://maps.google.com/maps?q=33.3,44.3#Intent;scheme=https;end"))
        assertFalse(AlOstaSecurityVault.isSafeIntentUrl("intent://evil#Intent;S.browser_fallback_url=javascript:alert(1);end"))
        assertFalse(AlOstaSecurityVault.isSafeIntentUrl("intent://x#Intent;component=com.aistudio.alosta.wpc90x/.MainActivity;end"))
        assertFalse(AlOstaSecurityVault.isSafeIntentUrl("intent://x#Intent;scheme=file:///etc/passwd;end"))

        // Malformed encrypted payloads must return empty string rather than fake '{}' session JSON
        assertEquals("", AlOstaSecurityVault.decryptAtRest("ENC_GCM_V2:corrupted_without_colon"))

        // Fail-closed encryption: when AndroidKeyStore is unavailable, never silently return plaintext
        assertEquals("", AlOstaSecurityVault.encryptAtRest("sensitive_contractor_ledger_json"))
    }

    @Test
    fun googleDriveFileIdExtraction_andDirectDownloadConversion() {
        val sampleDriveUrl = "https://drive.google.com/file/d/1aBcDeFgHiJkLmNoPqRsTuVwXyZ12345/view?usp=sharing"
        val extractedId = AlOstaApkUpdater.extractGoogleDriveFileId(sampleDriveUrl)
        assertEquals("1aBcDeFgHiJkLmNoPqRsTuVwXyZ12345", extractedId)

        val directUrl = AlOstaApkUpdater.toDirectDownloadUrl(sampleDriveUrl)
        assertTrue(directUrl.contains("drive.usercontent.google.com/download"))
        assertTrue(directUrl.contains("id=1aBcDeFgHiJkLmNoPqRsTuVwXyZ12345"))
        assertFalse(directUrl.contains("authuser=0"))

        val browserUrl = AlOstaApkUpdater.toBrowserFriendlyUrl(sampleDriveUrl)
        assertEquals("https://drive.google.com/uc?export=download&id=1aBcDeFgHiJkLmNoPqRsTuVwXyZ12345", browserUrl)
    }

    @Test
    fun apkUpdater_supportsGithubBlobRawLfsDropboxMediafireAndSpaces() {
        assertEquals(
            "https://raw.githubusercontent.com/waadpc90-ctrl/alosta-app/main/AlOsta_App.apk",
            AlOstaApkUpdater.toDirectDownloadUrl("https://github.com/waadpc90-ctrl/alosta-app/blob/main/AlOsta_App.apk")
        )
        assertEquals(
            "https://raw.githubusercontent.com/waadpc90-ctrl/alosta-app/main/AlOsta_App.apk",
            AlOstaApkUpdater.toDirectDownloadUrl("https://github.com/waadpc90-ctrl/alosta-app/raw/main/AlOsta_App.apk")
        )
        assertEquals(
            "https://media.githubusercontent.com/media/waadpc90-ctrl/alosta-app/main/AlOsta_App.apk",
            AlOstaApkUpdater.toGitHubLfsMediaUrl("https://raw.githubusercontent.com/waadpc90-ctrl/alosta-app/main/AlOsta_App.apk")
        )
        assertEquals(
            "https://www.dropbox.com/scl/fi/abc/AlOsta_App.apk?rlkey=xyz&dl=1",
            AlOstaApkUpdater.toDirectDownloadUrl("https://www.dropbox.com/scl/fi/abc/AlOsta_App.apk?rlkey=xyz")
        )
        assertEquals(
            "https://download1234.mediafire.com/abc/AlOsta_App.apk",
            AlOstaApkUpdater.parseMediaFireDownloadUrl("""<a id="downloadButton" href="https://download1234.mediafire.com/abc/AlOsta_App.apk">Download</a>""")
        )
        assertEquals(
            "https://waadpc90-ctrl.github.io/alosta-app/AlOsta_App.apk",
            AlOstaApkUpdater.parseHtmlDirectApkLink(
                """<a href="./AlOsta_App.apk">Download</a>""",
                "https://waadpc90-ctrl.github.io/alosta-app/download.html"
            )
        )
        assertTrue(AlOstaSecurityVault.isSafeExternalHttpUrl("https://example.com/AlOsta App v1.0.19.apk"))
    }

    @Test
    fun backgroundNotifier_versionComparisonAndAudienceMatching() {
        assertTrue(AlOstaBackgroundNotifier.isVersionNewer("1.0.20", "1.0.19"))
        assertTrue(AlOstaBackgroundNotifier.isVersionNewer("1.1.0", "1.0.19"))
        assertTrue(AlOstaBackgroundNotifier.isVersionNewer("v2.0.0", "1.9.9"))
        assertFalse(AlOstaBackgroundNotifier.isVersionNewer("1.0.19", "1.0.19"))
        assertFalse(AlOstaBackgroundNotifier.isVersionNewer("1.0.18", "1.0.19"))

        assertTrue(AlOstaBackgroundNotifier.audienceMatchesRole("all", "contractor"))
        assertTrue(AlOstaBackgroundNotifier.audienceMatchesRole("all", "worker"))
        assertTrue(AlOstaBackgroundNotifier.audienceMatchesRole("contractors", "contractor"))
        assertFalse(AlOstaBackgroundNotifier.audienceMatchesRole("contractors", "worker"))
        assertTrue(AlOstaBackgroundNotifier.audienceMatchesRole("workers", "worker"))
        assertFalse(AlOstaBackgroundNotifier.audienceMatchesRole("workers", "contractor"))

        val (leftTitle, leftBody) = AlOstaBackgroundNotifier.formatPersonalAlert("left_site", "أحمد", "بناية المنصور", "", distText = "240")
        assertTrue(leftTitle.contains("مغادرة"))
        assertTrue(leftBody.contains("أحمد") && leftBody.contains("بناية المنصور") && leftBody.contains("240"))

        val (matTitle, matBody) = AlOstaBackgroundNotifier.formatPersonalAlert("worker_material", "علي", "فيلا الكرادة", "", itemName = "صبغ جوتن", costText = "85,000")
        assertTrue(matTitle.contains("مواد"))
        assertTrue(matBody.contains("علي") && matBody.contains("صبغ جوتن") && matBody.contains("85,000"))

        val (outTitle, outBody) = AlOstaBackgroundNotifier.formatPersonalAlert("clock_out", "حسين", "برج الزوراء", "")
        assertTrue(outTitle.contains("انصراف"))
        assertTrue(outBody.contains("حسين") && outBody.contains("برج الزوراء"))

        val (invTitle, invBody) = AlOstaBackgroundNotifier.formatPersonalAlert("invite_accepted", "كريم", "", "")
        assertTrue(invTitle.contains("انضمام"))
        assertTrue(invBody.contains("كريم"))

        val (jobTitle, jobBody) = AlOstaBackgroundNotifier.formatPersonalAlert("job_apply", "سجاد", "", "")
        assertTrue(jobTitle.contains("متقدم"))
        assertTrue(jobBody.contains("سجاد"))

        val (wAppAttTitle, wAppAttBody) = AlOstaBackgroundNotifier.formatWorkerDecisionAlert("approved", "clock_in", "فيلا المنصور", "")
        assertTrue(wAppAttTitle.contains("اعتماد حضورك"))
        assertTrue(wAppAttBody.contains("فيلا المنصور"))

        val (wRejAttTitle, wRejAttBody) = AlOstaBackgroundNotifier.formatWorkerDecisionAlert("rejected", "clock_in", "برج الكرادة", "")
        assertTrue(wRejAttTitle.contains("رفض"))
        assertTrue(wRejAttBody.contains("برج الكرادة"))

        val (wAppMatTitle, wAppMatBody) = AlOstaBackgroundNotifier.formatWorkerDecisionAlert("approved", "worker_material", "فيلا المنصور", "إسمنت أبيض")
        assertTrue(wAppMatTitle.contains("الموافقة") && wAppMatTitle.contains("المواد"))
        assertTrue(wAppMatBody.contains("إسمنت أبيض") && wAppMatBody.contains("فيلا المنصور"))

        val (wRejMatTitle, wRejMatBody) = AlOstaBackgroundNotifier.formatWorkerDecisionAlert("rejected", "worker_material", "برج الكرادة", "صبغ جوتن")
        assertTrue(wRejMatTitle.contains("رفض") && wRejMatTitle.contains("المواد"))
        assertTrue(wRejMatBody.contains("صبغ جوتن") && wRejMatBody.contains("برج الكرادة"))
    }

    @Test
    fun workerStepTracker_energyAndPlausibilityGuard_arePhysiologicallyAccurate() {
        assertEquals(0, WorkerStepTracker.computeNativeEnergyKcal(0, 0))
        val painterKcal = WorkerStepTracker.computeNativeEnergyKcal(1600, 180)
        assertTrue("Expected realistic painter kcal (450..530), got $painterKcal", painterKcal in 450..530)

        // Realistic walking: 120 steps in 60 seconds (~2 steps/sec) -> valid
        assertTrue(WorkerStepTracker.isPlausibleStepDelta(120, 60_000L))
        // Impossible vibration/vehicle jump: 1500 steps in 30 seconds (50 steps/sec) -> rejected
        assertFalse(WorkerStepTracker.isPlausibleStepDelta(1500, 30_000L))
        // Huge off-shift spike > 2500 -> rejected
        assertFalse(WorkerStepTracker.isPlausibleStepDelta(3000, 3_600_000L))
    }

    @Test
    fun locationManager_stabilizedCentroid_rejectsOutliersAndLocksTrueSite() {
        val now = 1_700_000_000_000L
        val samples = listOf(
            // True site around 33.31520, 44.36610 (accurate GPS readings)
            AlOstaLocationManager.LocationSample(33.31520, 44.36610, 8f, now, isGps = true),
            AlOstaLocationManager.LocationSample(33.31522, 44.36612, 7f, now + 1000L, isGps = true),
            AlOstaLocationManager.LocationSample(33.31519, 44.36609, 6f, now + 2000L, isGps = true),
            // Wild coarse cell-tower jump 600m away
            AlOstaLocationManager.LocationSample(33.32050, 44.37100, 350f, now + 2500L, isGps = false)
        )
        val fix = AlOstaLocationManager.computeStabilizedCentroid(samples)
        assertTrue(fix != null)
        assertTrue(fix!!.locked)
        assertEquals(3, fix.sampleCount)
        assertTrue(fix.accuracy <= 10f)
        val driftFromTrueSite = WorkerGeofenceMonitor.calcDistanceMeters(fix.lat, fix.lng, 33.31520, 44.36610)
        assertTrue("Expected locked centroid within 5m of true site, got ${driftFromTrueSite}m", driftFromTrueSite <= 5)
    }

    @Test
    fun geofenceMonitor_antiGlitchAndConfirmedDepartureLogic() {
        // 1) Coarse 200m cell-tower jump at 260m raw distance (radius 150m): ignored to prevent false alarm
        val glitch = WorkerGeofenceMonitor.evaluateReading(
            rawDistMeters = 260,
            accuracyMeters = 200f,
            radiusMeters = 150,
            priorOutCount = 0,
            hasTimeGap = false
        )
        assertTrue(glitch.ignoredLowAccuracy)
        assertFalse(glitch.confirmedDeparture)

        // 2) First moderate exit reading (210m, acc 15m -> eff 195m > 150m): out of bounds, awaits 2nd confirmation
        val firstExit = WorkerGeofenceMonitor.evaluateReading(
            rawDistMeters = 210,
            accuracyMeters = 15f,
            radiusMeters = 150,
            priorOutCount = 0,
            hasTimeGap = false
        )
        assertFalse(firstExit.inBounds)
        assertFalse(firstExit.confirmedDeparture)

        // 3) Second consecutive exit reading after time gap -> confirmed!
        val secondExit = WorkerGeofenceMonitor.evaluateReading(
            rawDistMeters = 225,
            accuracyMeters = 15f,
            radiusMeters = 150,
            priorOutCount = 1,
            hasTimeGap = true
        )
        assertFalse(secondExit.inBounds)
        assertTrue(secondExit.confirmedDeparture)

        // 4) High-confidence far exit (320m, acc 12m -> eff 308m > 150+80): confirmed immediately!
        val farExit = WorkerGeofenceMonitor.evaluateReading(
            rawDistMeters = 320,
            accuracyMeters = 12f,
            radiusMeters = 150,
            priorOutCount = 0,
            hasTimeGap = false
        )
        assertFalse(farExit.inBounds)
        assertTrue(farExit.confirmedDeparture)
    }

    @Test
    fun telemetrySyncManager_tradeCalibrationCrewPatchUrlAndCadence() {
        // 1) Stationary craft (جبس بورد) credits active work minutes fairly alongside steps
        val gypsum = WorkerTelemetrySyncManager.computeTradeCalibratedMetrics(
            steps = 1600,
            activeMinutes = 160,
            shiftElapsedMinutes = 240,
            specialty = "جبس بورد"
        )
        assertEquals("stationary", gypsum.tradeType)
        assertEquals(1184, gypsum.distanceMeters)
        assertTrue("Expected gypsum effortScore >= 60, got ${gypsum.effortScore}", gypsum.effortScore >= 60)
        assertTrue("Expected gypsum calories in 400..520, got ${gypsum.calories}", gypsum.calories in 400..520)

        // 2) Active minutes are strictly capped to actual elapsed shift minutes
        val capped = WorkerTelemetrySyncManager.computeTradeCalibratedMetrics(
            steps = 500,
            activeMinutes = 180,
            shiftElapsedMinutes = 30,
            specialty = "عامل بناء"
        )
        assertEquals("mobile", capped.tradeType)
        assertEquals(30, capped.activeMinutes)

        // 3) Crew board PATCH URL safely escapes worker IDs starting with digits or symbols so sibling workers are never overwritten
        val patchUrl = WorkerTelemetrySyncManager.buildCrewBoardPatchUrl("alosta-prod", "admin_1", "545W8X")
        assertTrue(patchUrl.contains("/worker_telemetry/crew_admin_1?"))
        assertTrue(patchUrl.contains("updateMask.fieldPaths=adminId"))
        assertTrue(patchUrl.contains("updateMask.fieldPaths=isCrewBoard"))
        assertTrue(patchUrl.contains("updateMask.fieldPaths=updatedAt"))
        assertTrue(patchUrl.contains("updateMask.fieldPaths=workers.%60545W8X%60"))

        // 4) Sync cadence: immediate initial heartbeat, 90s on background activity, 4-min stationary heartbeat, quiet when foreground JS is active
        assertTrue(
            WorkerTelemetrySyncManager.shouldSyncTelemetry(
                forceSync = false,
                initialSyncDone = false,
                isAppInForeground = false,
                stepDelta = 0,
                activeMinDelta = 0,
                motionStateChanged = false,
                inBoundsChanged = false,
                elapsedSinceSyncMs = 1_000L
            )
        )
        assertTrue(
            WorkerTelemetrySyncManager.shouldSyncTelemetry(
                forceSync = false,
                initialSyncDone = true,
                isAppInForeground = false,
                stepDelta = 25,
                activeMinDelta = 0,
                motionStateChanged = false,
                inBoundsChanged = false,
                elapsedSinceSyncMs = 95_000L
            )
        )
        assertFalse(
            WorkerTelemetrySyncManager.shouldSyncTelemetry(
                forceSync = false,
                initialSyncDone = true,
                isAppInForeground = false,
                stepDelta = 5,
                activeMinDelta = 0,
                motionStateChanged = false,
                inBoundsChanged = false,
                elapsedSinceSyncMs = 95_000L
            )
        )
        assertTrue(
            WorkerTelemetrySyncManager.shouldSyncTelemetry(
                forceSync = false,
                initialSyncDone = true,
                isAppInForeground = false,
                stepDelta = 0,
                activeMinDelta = 0,
                motionStateChanged = false,
                inBoundsChanged = false,
                elapsedSinceSyncMs = 245_000L
            )
        )
        assertFalse(
            WorkerTelemetrySyncManager.shouldSyncTelemetry(
                forceSync = false,
                initialSyncDone = true,
                isAppInForeground = true,
                stepDelta = 80,
                activeMinDelta = 2,
                motionStateChanged = false,
                inBoundsChanged = false,
                elapsedSinceSyncMs = 120_000L
            )
        )
    }

    @Test
    fun overnightShift_survivesMidnightRolloverAndExpiresAfterMaxDuration() {
        val shiftStartMs = 1_734_213_600_000L // e.g. 22:00 Day 1
        val afterMidnightMs = shiftStartMs + (4L * 60L * 60L * 1000L) // 02:00 Day 2 (4h elapsed)
        val afterMaxShiftMs = shiftStartMs + (15L * 60L * 60L * 1000L) // 13:00 Day 2 (15h elapsed > 14h cap)

        // WorkerTelemetrySyncManager keeps overnight shifts active across midnight, stops after 14h
        assertTrue(WorkerTelemetrySyncManager.isShiftActiveWindow("2026-12-14", shiftStartMs, afterMidnightMs))
        assertFalse(WorkerTelemetrySyncManager.isShiftActiveWindow("2026-12-14", shiftStartMs, afterMaxShiftMs))

        // WorkerStepTracker preserves overnight shift validity across calendar date change, stops after 14h
        assertTrue(WorkerStepTracker.isShiftWindowValid("2026-12-14", shiftStartMs, afterMidnightMs, "2026-12-15"))
        assertFalse(WorkerStepTracker.isShiftWindowValid("2026-12-14", shiftStartMs, afterMaxShiftMs, "2026-12-15"))
    }
}



