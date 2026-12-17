const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function loadWindowModule(relPath, extraGlobals = {}) {
    const code = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    const sandbox = {
        window: {},
        console,
        Date,
        Math,
        Promise,
        setTimeout,
        clearTimeout,
        Uint8Array,
        TextEncoder,
        crypto: globalThis.crypto,
        ...extraGlobals
    };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(code, sandbox);
    return sandbox.window;
}

test('1. Firestore security rules cover ratings, announcements, worker_telemetry, Dashboard management, and default-deny', () => {
    const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
    assert.ok(rules.includes('match /ratings/{ratingId}'), 'Missing ratings rule');
    assert.ok(rules.includes('match /announcements/{annId}'), 'Missing announcements rule');
    assert.ok(/match \/worker_telemetry\/\{(workerId|docId)\}/.test(rules), 'Missing worker_telemetry rule');
    assert.ok(rules.includes('match /admins/{adminId}'), 'Missing admins rule');
    assert.ok(rules.includes('match /workers/{workerId}'), 'Missing workers rule');
    assert.ok(rules.includes('request.resource.data[field] == null'), 'Numeric guards must tolerate null optional fields');
    assert.ok(rules.includes('allow update, delete: if false;'), 'audit_logs must remain append-only');
    assert.ok(rules.includes('allow read, write: if false;'), 'Missing default-deny fallback');
    const opens = (rules.match(/\{/g) || []).length;
    const closes = (rules.match(/\}/g) || []).length;
    assert.equal(opens, closes, `Unbalanced braces in firestore.rules (${opens} vs ${closes})`);
});

test('2. AlOstaAppConfigBus consolidates multiple subscribers into 1 Firestore listener', () => {
    const win = loadWindowModule('src/modules/security-auth-engine.js');
    assert.ok(win.AlOstaAppConfigBus, 'AlOstaAppConfigBus should be exported on window');

    let firestoreSubscribeCount = 0;
    let firestoreUnsubCount = 0;
    let emitSnapshot = null;

    const fakeDb = {
        collection(name) {
            assert.equal(name, 'settings');
            return {
                doc(id) {
                    assert.equal(id, 'app_config');
                    return {
                        onSnapshot(cb) {
                            firestoreSubscribeCount++;
                            emitSnapshot = cb;
                            return () => { firestoreUnsubCount++; };
                        }
                    };
                }
            };
        }
    };

    const received1 = [];
    const received2 = [];
    const received3 = [];
    const u1 = win.AlOstaAppConfigBus.subscribe(fakeDb, (cfg) => received1.push(cfg));
    const u2 = win.AlOstaAppConfigBus.subscribe(fakeDb, (cfg) => received2.push(cfg));
    const u3 = win.AlOstaAppConfigBus.subscribe(fakeDb, (cfg) => received3.push(cfg));

    assert.equal(firestoreSubscribeCount, 1, 'Expected exactly 1 underlying Firestore listener for 3 subscribers');

    emitSnapshot({ exists: true, data: () => ({ latestVersion: '1.0.17', maintenanceMode: false }) });
    assert.equal(received1.length, 1);
    assert.equal(received2.length, 1);
    assert.equal(received3.length, 1);
    assert.equal(received1[0].latestVersion, '1.0.17');

    // Late subscriber receives cached snapshot immediately
    const received4 = [];
    const u4 = win.AlOstaAppConfigBus.subscribe(fakeDb, (cfg) => received4.push(cfg));
    assert.equal(received4.length, 1);
    assert.equal(received4[0].latestVersion, '1.0.17');
    assert.equal(firestoreSubscribeCount, 1);

    u1(); u2(); u3();
    assert.equal(firestoreUnsubCount, 0, 'Should stay open while 4th subscriber is active');
    u4();
    assert.equal(firestoreUnsubCount, 1, 'Should unsubscribe underlying listener once all subscribers detach');
});

test('3. AlOstaMediaOptimizer decouples images > 16KB into blob://media_ pointers and resolves lazily', async () => {
    const win = loadWindowModule('src/modules/media-blob-optimizer.js');
    const opt = win.AlOstaMediaOptimizer;
    assert.ok(opt, 'AlOstaMediaOptimizer should exist');

    const storedDocs = new Map();
    const fakeDb = {
        collection(name) {
            assert.equal(name, 'media_blobs');
            return {
                doc(id) {
                    return {
                        async set(payload) { storedDocs.set(id, payload); },
                        async get() {
                            return {
                                exists: storedDocs.has(id),
                                data: () => storedDocs.get(id)
                            };
                        }
                    };
                }
            };
        }
    };

    // Small data URI (<= 16KB) stays inline
    const smallImg = 'data:image/jpeg;base64,' + 'A'.repeat(2000);
    const smallUri = await opt.optimizeAndBackupMediaBlob(fakeDb, smallImg, 'store_1');
    assert.equal(smallUri, smallImg);
    assert.equal(opt.isBlobRef(smallUri), false);
    assert.equal(storedDocs.size, 0);

    // Heavy data URI (> 16KB) is decoupled into media_blobs/{blobId}
    const heavyImg = 'data:image/jpeg;base64,' + 'B'.repeat(28000);
    const heavyUri = await opt.optimizeAndBackupMediaBlob(fakeDb, heavyImg, 'store_1');
    assert.ok(heavyUri.startsWith('blob://media_'), `Unexpected pointer: ${heavyUri}`);
    assert.ok(heavyUri.length < 64, 'Pointer URI should be tiny (<64 chars)');
    assert.equal(opt.isBlobRef(heavyUri), true);
    assert.equal(storedDocs.size, 1);

    // Lazy resolution retrieves original data URI (from memory cache and fresh instance from Firestore)
    const resolved = await opt.resolveMediaBlobUrl(heavyUri, fakeDb);
    assert.equal(resolved, heavyImg);

    // Verify cold resolution from Firestore with a fresh optimizer instance (empty memory cache)
    const freshWin = loadWindowModule('src/modules/media-blob-optimizer.js');
    const coldResolved = await freshWin.AlOstaMediaOptimizer.resolveMediaBlobUrl(heavyUri, fakeDb);
    assert.equal(coldResolved, heavyImg);
});

test('4. AlOstaCrypto v3 produces unique random-salted hashes, verifies correctly, and upgrades legacy v2 hashes', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/app-source.jsx'), 'utf8');
    const startIdx = src.indexOf('const AlOstaCrypto = (() => {');
    const endIdx = src.indexOf('})();', startIdx) + 5;
    assert.ok(startIdx > 0 && endIdx > startIdx, 'Could not locate AlOstaCrypto block');
    const cryptoCode = src.slice(startIdx, endIdx) + '\nwindow.AlOstaCrypto = AlOstaCrypto;';

    const DELETE_SENTINEL = { _methodName: 'FieldValue.delete' };
    const sandbox = {
        window: {},
        firebase: {
            firestore: {
                FieldValue: {
                    delete: () => DELETE_SENTINEL
                }
            }
        },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        TextEncoder,
        Uint8Array,
        Uint32Array,
        crypto: globalThis.crypto,
        Math,
        Date,
        JSON,
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        encodeURIComponent,
        decodeURIComponent,
        unescape,
        escape,
        console
    };
    vm.runInNewContext(cryptoCode, sandbox);
    const C = sandbox.window.AlOstaCrypto;

    const cred1 = C.buildProtectedCredentials('MySecret123!', '07701234567');
    const cred2 = C.buildProtectedCredentials('MySecret123!', '07701234567');
    const credUpgrade = C.buildProtectedCredentials('MySecret123!', '07701234567', true);

    assert.equal(cred1.securityVersion, 3);
    assert.ok(cred1.passwordHash.startsWith('v3$pbkdf2-sha256$'), `Expected v3 hash prefix, got: ${cred1.passwordHash}`);
    assert.notEqual(cred1.passwordHash, cred2.passwordHash, 'Two hashes of the same password MUST use distinct random salts');
    assert.equal('passwordCipher' in cred1, false, 'New account credentials MUST NOT include passwordCipher or FieldValue.delete() for non-merge set()');
    assert.equal(credUpgrade.passwordCipher, DELETE_SENTINEL, 'Update/upgrade credentials MUST scrub legacy passwordCipher via FieldValue.delete()');

    // Verify valid v3 login needs NO upgrade
    const v3Ok = C.verifyPassword('MySecret123!', cred1, '07701234567');
    assert.equal(v3Ok.valid, true);
    assert.equal(v3Ok.needsUpgrade, false);

    // Verify wrong password fails
    const v3Bad = C.verifyPassword('WrongPass999', cred1, '07701234567');
    assert.equal(v3Bad.valid, false);

    // Verify legacy v2 account succeeds AND flags needsUpgrade = true
    const legacyV2Hash = C.hashPassword('LegacyPass456', '07709998877');
    assert.ok(legacyV2Hash.startsWith('v2$sha256$'));
    const v2Check = C.verifyPassword('LegacyPass456', { passwordHash: legacyV2Hash }, '07709998877');
    assert.equal(v2Check.valid, true);
    assert.equal(v2Check.needsUpgrade, true);

    // URL sanitizer allows blob://media_ and blocks javascript:
    assert.equal(C.sanitizeImageUrl('blob://media_1234567890abcdef'), 'blob://media_1234567890abcdef');
    assert.equal(C.sanitizeImageUrl('javascript:alert(1)'), '');
});

test('5. Slim index.html, static pre-compiled Tailwind CSS, Service Worker v1.0.49 Network-First, and synced root PWA files', () => {
    const assetHtml = fs.readFileSync(path.join(ROOT, 'app/src/main/assets/index.html'), 'utf8');
    const rootHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.equal(assetHtml, rootHtml, 'Root index.html must match assets index.html');
    assert.ok(assetHtml.length < 40_000, `index.html should be slim (<40KB), got ${assetHtml.length} bytes`);
    assert.ok(!assetHtml.includes('id="app-jsx-bundle"'), 'Inert 1.1MB JSX bundle must be removed from index.html');
    assert.ok(/const\s+APP_VERSION\s*=\s*"1\.0\.49";/.test(assetHtml), 'Gradle APP_VERSION 1.0.49 marker must exist');
    assert.ok(assetHtml.includes('./vendor/app-tailwind.css?v=v1_0_49'), 'index.html must load pre-compiled app-tailwind.css');
    assert.ok(assetHtml.includes('./vendor/app-compiled.js?v=v1_0_49'), 'index.html must load v1_0_49 app-compiled.js');
    assert.ok(!assetHtml.includes('tailwindcss.js'), 'Runtime tailwindcss.js script must be removed');
    assert.ok(assetHtml.includes('keepInputAboveKeyboard'), 'Precision keyboard guardian must exist in index.html');
    assert.ok(assetHtml.includes('__setNativeKbHeight'), 'Zero-flicker native IME bridge must exist in index.html');
    assert.ok(!assetHtml.includes("block: 'center'"), 'Legacy scrollIntoView(center) that clips top inputs must be removed');

    const twCss = fs.readFileSync(path.join(ROOT, 'app/src/main/assets/vendor/app-tailwind.css'), 'utf8');
    assert.ok(twCss.length > 30_000 && twCss.length < 150_000, 'Static Tailwind CSS size sanity check');
    assert.ok(twCss.includes('.dark .dark\\:bg-slate-800'), 'Dark mode classes must be present in static Tailwind CSS');
    assert.ok(!fs.existsSync(path.join(ROOT, 'app/src/main/assets/vendor/tailwindcss.js')), 'Unused runtime tailwindcss.js must be deleted');

    const sw = fs.readFileSync(path.join(ROOT, 'app/src/main/assets/sw.js'), 'utf8');
    const rootSw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
    assert.equal(sw, rootSw, 'Root sw.js must match assets sw.js');
    assert.ok(sw.includes('alosta-pwa-v1.0.49'));
    assert.ok(sw.includes('./vendor/app-tailwind.css?v=v1_0_49'));
    assert.ok(sw.includes("url.includes('app-compiled.js')"), 'sw.js must use Network-First for app-compiled.js');
    assert.ok(sw.includes("url.includes('dashboard-compiled.js')"), 'sw.js must use Network-First for dashboard-compiled.js');

    const assetDashHtml = fs.readFileSync(path.join(ROOT, 'app/src/main/assets/dashboard.html'), 'utf8');
    const rootDashHtml = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');
    assert.equal(assetDashHtml, rootDashHtml, 'Root dashboard.html must match assets dashboard.html');
    const appCompiled = fs.readFileSync(path.join(ROOT, 'app/src/main/assets/vendor/app-compiled.js'), 'utf8');
    const dashCompiled = fs.readFileSync(path.join(ROOT, 'app/src/main/assets/vendor/dashboard-compiled.js'), 'utf8');
    assert.ok(/APP_VERSION\s*=\s*"1\.0\.49"/.test(appCompiled), 'Compiled app-compiled.js MUST be updated to APP_VERSION 1.0.49');
    assert.ok(/APP_VERSION\s*=\s*"1\.0\.49"/.test(dashCompiled), 'Compiled dashboard-compiled.js MUST be updated to APP_VERSION 1.0.49');
    assert.ok(/[a-zA-Z_$][\w$]*\?React\.createElement\(MainStatsCard,/.test(appCompiled), 'MainStatsCard must ONLY render inside selectedProject view');
    assert.ok(appCompiled.includes('fab-above-dock max-w-xl mx-auto no-print'), 'Sticky floating cart bar must be wired in Store');
    assert.ok(!appCompiled.includes('تسريع الإشعارات والدفع اللحظي المجاني'), 'Instant Push settings card must be removed from Main App');
    assert.ok(dashCompiled.includes('حفظ وتعميم إعدادات التسريع والمفاتيح لجميع الهواتف'), 'Instant Push settings card & save button must exist in Dashboard');
    assert.ok(fs.existsSync(path.join(ROOT, 'vendor/dashboard-compiled.js')), 'vendor/dashboard-compiled.js must exist');
    const assetEntries = fs.readdirSync(path.join(ROOT, 'app/src/main/assets'));
    assert.ok(!assetEntries.some((f) => /\.(apk|zip)$/i.test(f)), 'app/src/main/assets MUST NEVER contain .apk or .zip binaries');
});

test('6. Portal server, Kotlin modularization, telemetry isolation, pagination, and worker rating UI are wired', () => {
    // Portal server checks
    const serverSrc = fs.readFileSync(path.join(ROOT, 'portal-server.js'), 'utf8');
    assert.ok(serverSrc.includes("const PORTAL_VERSION = '1.0.49'"), 'portal-server.js must be v1.0.49');
    assert.ok(serverSrc.includes('waadpc90-ctrl.github.io/alosta-app'), 'portal-server.js must point to active alosta-app GitHub Pages repo');
    assert.ok(serverSrc.includes('FIREBASE_ADMIN_TOKEN'), 'portal-server.js must gate Firestore PATCH with admin token');
    assert.ok(!serverSrc.includes("'Access-Control-Allow-Origin': '*'"), 'Wildcard CORS must be removed from portal-server.js');

    // Kotlin modularization checks
    const kotlinDir = path.join(ROOT, 'app/src/main/java/com/example');
    for (const file of ['AlOstaSecurityVault.kt', 'WorkerStepTracker.kt', 'AlOstaLocationManager.kt', 'WorkerGeofenceMonitor.kt', 'AlOstaApkUpdater.kt', 'MainActivity.kt']) {
        assert.ok(fs.existsSync(path.join(kotlinDir, file)), `Missing modularized Kotlin file: ${file}`);
    }
    const mainKt = fs.readFileSync(path.join(kotlinDir, 'MainActivity.kt'), 'utf8');
    assert.ok(mainKt.split('\n').length < 1300, 'MainActivity.kt should be slimmed well below 1300 lines');
    assert.ok(!mainKt.includes('WindowInsets.safeDrawing'), 'MainActivity.kt must NOT apply animated IME WindowInsets.safeDrawing to WebView');
    assert.ok(mainKt.includes('__setNativeKbHeight'), 'MainActivity.kt must forward exact IME height once via native bridge');
    assert.ok(mainKt.includes('__alOstaHandleBack'), 'MainActivity.kt must delegate Android edge-swipe Back to JS AlOstaBackStack');
    assert.ok(mainKt.includes('localDbExecutor.execute'), 'saveLocalDb must run on background executor');
    assert.ok(mainKt.includes('BuildConfig.BUILD_TIMESTAMP_MS'), 'MainActivity must invalidate WebView cache per build timestamp');
    assert.ok(mainKt.includes('requestActivityPermission'), 'MainActivity must expose requestActivityPermission bridge');

    const bgNotifierKt = fs.readFileSync(path.join(kotlinDir, 'AlOstaBackgroundNotifier.kt'), 'utf8');
    assert.ok(bgNotifierKt.includes('QUICK_FIRST_MIN_LATENCY_MS = 8L * 1000L'), 'Turbo 8s initial background notification check must exist');
    assert.ok(bgNotifierKt.includes('dispatchInstantCloudPush'), 'Free instant cloud push dispatcher must exist in AlOstaBackgroundNotifier.kt');

    // App source architecture & UX checks
    const appSrc = fs.readFileSync(path.join(ROOT, 'src/app-source.jsx'), 'utf8');
    assert.ok(appSrc.includes('const APP_VERSION = "1.0.49";'));
    assert.ok(appSrc.includes('window.__alOstaHandleBack = () => AlOstaBackStack.handleBack();'), 'Global AlOstaBackStack bridge must be exposed on window');
    assert.ok(appSrc.includes('const ProminentBackButton ='), 'High-contrast ProminentBackButton component must exist');
    assert.ok(appSrc.includes('const openShowroomDetail ='), '2-Level Store UX openShowroomDetail must exist');
    assert.ok(appSrc.includes('const closeShowroomDetail ='), '2-Level Store UX closeShowroomDetail must exist');
    assert.ok(appSrc.includes('window.AlOstaInstantPush = AlOstaInstantPush;'), 'AlOstaInstantPush free multi-channel push accelerator must be wired');
    assert.ok(appSrc.includes("collection('worker_telemetry')"), 'Worker telemetry must use isolated collection');
    assert.ok(appSrc.includes('storeProductsFetchLimit'), 'Per-store product pagination must be wired');
    assert.ok(appSrc.includes('storesFetchLimit'), 'Stores pagination must be wired');
    assert.ok(appSrc.includes('marketFetchLimit'), 'Labor market pagination must be wired');
    assert.ok(appSrc.includes('ledgerArchiveLoaded'), 'Cloud financial archive toggle must be wired');
    assert.ok(appSrc.includes('setRatingWorker(w)'), 'Worker rating button must exist in workers list');
    assert.ok(appSrc.includes('⭐ {(lW.ratingScore || 0).toFixed(1)}'), 'Worker own rating badge must appear in WorkerApp header');
    assert.ok(appSrc.includes('FieldValue.delete()'), 'Legacy passwordCipher deletion must be wired');
    assert.ok(appSrc.includes('isDeleteFieldSentinel'), 'Smart DB must strip FieldValue.delete() on non-merge set()');
});

test('7. High-Capacity Telemetry (Single-Doc Crew Board + Live Radar Lease + Eco/Turbo Sync) and Paginated Dashboard', () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'src/app-source.jsx'), 'utf8');
    const dashSrc = fs.readFileSync(path.join(ROOT, 'src/dashboard-source.jsx'), 'utf8');

    // Contractor reads single packed doc `crew_${adminId}` instead of permanent collection stream
    assert.ok(appSrc.includes('const crewBoardDocId = `crew_${adminId}`;'), 'Crew board single-doc ID must be wired');
    assert.ok(appSrc.includes('activateLiveRadar'), 'On-demand Live Radar lease must exist');
    assert.ok(appSrc.includes('fetchCrewTelemetryOnce'), 'Cached single-doc telemetry fetch must exist');
    assert.ok(!appSrc.includes("db.collection('worker_telemetry').where('adminId', '==', adminId).onSnapshot"), 'Always-on contractor worker_telemetry collection listener must be removed');

    // Worker writes Ultra-Eco/Turbo adaptive telemetry into Crew Board and eliminates periodic attendance polling
    assert.ok(appSrc.includes("syncMode: isTurboWatched ? 'turbo' : 'eco'"), 'Adaptive Eco/Turbo telemetry sync must be wired');
    assert.ok(appSrc.includes('elapsedSinceSync >= 960000'), '16-minute Ultra-Eco heartbeat must stay inside 22-min offline threshold');
    assert.ok(appSrc.includes('const shouldSyncAttendance = Boolean(tA?.id && inBoundsChanged);'), 'Periodic attendance writes during shift must be eliminated');
    assert.ok(appSrc.includes('workerHistoryLimit'), 'Worker historical queries must be paginated');
    assert.ok(appSrc.includes("db.collection('announcements').limit(30)"), 'Announcements listener must be bounded');

    // Dashboard uses tab-scoped paginated listeners + server-side count() aggregation
    assert.ok(dashSrc.includes('refreshCloudCounts'), 'Dashboard server-side count() aggregation must exist');
    assert.ok(dashSrc.includes('dashLimits'), 'Dashboard collection pagination limits must exist');
    assert.ok(dashSrc.includes('loadMoreForCollection'), 'Dashboard load-more control must exist');
    assert.ok(!dashSrc.includes("db.collection('admins').onSnapshot("), 'Unbounded admins listener must be replaced with paginated limit()');
    assert.ok(!dashSrc.includes("db.collection('workers').onSnapshot("), 'Unbounded workers listener must be replaced with paginated limit()');

    // Worker UI must hide steps/effort/energy cards (contractor-only visibility) while preserving background sync & remote reset
    assert.ok(!appSrc.includes('قياس الجهد والنشاط المباشر'), 'Worker UI must not render Live Activity & Effort card');
    assert.ok(!appSrc.includes('setStepMetrics('), 'WorkerApp must not maintain stepMetrics UI state');
    assert.ok(appSrc.includes('remoteResetNonce'), 'WorkerApp must honor contractor remote resetNonce');
    assert.ok(appSrc.includes('setNativeStepSiteBounds'), 'WorkerApp must pause step counting when confirmed outside site');

    // Contractor privacy: WorkerApp must NEVER fetch all contractor projects (adminProjs) — only projects where worker is in workerIds
    assert.ok(!appSrc.includes('adminProjs'), 'WorkerApp must not maintain adminProjs or fetch unassigned contractor projects');
    assert.ok(!appSrc.includes("db.collection('projects').where('adminId', '==', lW.adminId)"), 'WorkerApp must not query all projects by lW.adminId');
    assert.ok(appSrc.includes("db.collection('projects').where('workerIds', 'array-contains', worker.id)"), 'WorkerApp must query strictly assigned projects via workerIds array-contains');

    // Store & Site Proximity accuracy: ignore fake isSavedLink coords, resolve short links, and match live GPS cleanly
    assert.ok(appSrc.includes('const extractRealCoords ='), 'extractRealCoords must reject fake isSavedLink Baghdad placeholder coordinates');
    assert.ok(appSrc.includes('resolvedGeoCache'), 'AdminApp must auto-resolve unresolved short Google Maps links for stores and projects');
    assert.ok(appSrc.includes('nearestProjToLiveGps'), 'AdminApp must compute nearest work site from live GPS accurately');
});

test('8. Phase 1 Security Hardening: Unified Cross-App Crypto, Dashboard Lock Gate, Secret Isolation, Rules, APK Cert Check & Full Ledger', () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'src/app-source.jsx'), 'utf8');
    const dashSrc = fs.readFileSync(path.join(ROOT, 'src/dashboard-source.jsx'), 'utf8');
    const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
    const updaterKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/AlOstaApkUpdater.kt'), 'utf8');
    const bgNotifierKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/AlOstaBackgroundNotifier.kt'), 'utf8');
    const manifestXml = fs.readFileSync(path.join(ROOT, 'app/src/main/AndroidManifest.xml'), 'utf8');

    const extractCrypto = (src) => {
        const start = src.indexOf('const AlOstaCrypto = (() => {');
        assert.ok(start >= 0, 'AlOstaCrypto declaration not found');
        const endMarker = 'buildSafeStoreContactPayload\n            };\n        })();';
        const end = src.indexOf(endMarker, start);
        assert.ok(end > start, 'AlOstaCrypto closing marker not found');
        const snippet = src.slice(start, end + endMarker.length) + '\nwindow.__crypto = AlOstaCrypto;';
        const sandbox = {
            window: {},
            console,
            Date,
            Math,
            Uint8Array,
            Uint32Array,
            DataView,
            TextEncoder,
            TextDecoder,
            crypto: globalThis.crypto,
            localStorage: { getItem: () => null, setItem: () => {} }
        };
        sandbox.globalThis = sandbox;
        vm.runInNewContext(snippet, sandbox);
        return sandbox.window.__crypto;
    };

    const AppCrypto = extractCrypto(appSrc);
    const DashCrypto = extractCrypto(dashSrc);

    // 1. Dashboard-created/reset password MUST verify cleanly in Main App without mismatch
    const dashCreds = DashCrypto.buildProtectedCredentials('Secret#2026', '07701234567', false);
    assert.ok(dashCreds.passwordHash.startsWith('v3$pbkdf2-sha256$'), 'Dashboard must output canonical v3 hash');
    const appVerifyDash = AppCrypto.verifyPassword('Secret#2026', dashCreds, '07701234567');
    assert.equal(appVerifyDash.valid, true, 'Main App must verify Dashboard-hashed password');
    assert.equal(appVerifyDash.needsUpgrade, false, 'Canonical Dashboard v3 hash should not require upgrade');
    const appVerifyWrong = AppCrypto.verifyPassword('WrongPass', dashCreds, '07701234567');
    assert.equal(appVerifyWrong.valid, false, 'Wrong password must fail verification');

    // 2. Main App-created password MUST verify cleanly in Dashboard
    const appCreds = AppCrypto.buildProtectedCredentials('Contractor!99', '07801112222', false);
    const dashVerifyApp = DashCrypto.verifyPassword('Contractor!99', appCreds, '07801112222');
    assert.equal(dashVerifyApp.valid, true, 'Dashboard must verify Main App-hashed password');

    // 3. Legacy broken Dashboard v3 format (`v3$pbkdf2-sha256$<iterations>$<saltHex>$<dkHex>`) MUST verify & auto-upgrade
    const nodeCrypto = require('node:crypto');
    const legacySalt = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const legacyPepper = 'ALOSTA_WAAD_2026_E2EE_PEPPER_V2_9F8A7B6C5D4E3F2A1B';
    const legacyRounds = 2500;
    const legacyDk = nodeCrypto.pbkdf2Sync(
        Buffer.from(`OldDashReset77::${legacyPepper}`, 'utf8'),
        Buffer.from(legacySalt, 'utf8'),
        legacyRounds,
        32,
        'sha256'
    ).toString('hex');
    const legacyDoc = { passwordHash: `v3$pbkdf2-sha256$${legacyRounds}$${legacySalt}$${legacyDk}`, password: AppCrypto.ENCRYPTED_MASK };
    const appVerifyLegacy = AppCrypto.verifyPassword('OldDashReset77', legacyDoc, '07700000000');
    assert.equal(appVerifyLegacy.valid, true, 'Main App must backward-verify legacy Dashboard v3 hash');
    assert.equal(appVerifyLegacy.needsUpgrade, true, 'Legacy Dashboard v3 hash must trigger auto-upgrade');

    // 4. Dashboard Admin Lock Gate & Push Secret Isolation
    assert.ok(dashSrc.includes("doc('dashboard_auth')"), 'Dashboard must persist admin lock hash in settings/dashboard_auth');
    assert.ok(dashSrc.includes("collection('platform_admins')"), 'Dashboard must register verified admin UID in platform_admins');
    assert.ok(dashSrc.includes("doc('push_secrets')"), 'Dashboard must isolate oneSignalRestKey in private settings/push_secrets');
    assert.ok(!appSrc.includes('oneSignalRestKey'), 'Main App must not reference or store oneSignalRestKey');
    assert.ok(appSrc.includes('alosta_ch_'), 'Main App ntfy topics must be SHA-256 hashed with alosta_ch_ prefix');
    assert.ok(bgNotifierKt.includes('alosta_ch_'), 'Android background notifier ntfy topics must match SHA-256 alosta_ch_ prefix');
    assert.ok(bgNotifierKt.includes('.remove(KEY_ONESIGNAL_REST_KEY)'), 'Android background notifier must scrub cached oneSignalRestKey');

    // 5. Hardened Firestore Rules
    assert.ok(rules.includes('function isPlatformAdmin()'), 'firestore.rules must define isPlatformAdmin()');
    assert.ok(rules.includes('function doesNotModifyProtectedPlanFields()'), 'firestore.rules must prevent non-admin self-upgrade to Pro/VIP');
    assert.ok(rules.includes('match /settings/push_secrets'), 'firestore.rules must lock down settings/push_secrets');
    assert.ok(rules.includes('match /settings/dashboard_auth'), 'firestore.rules must protect settings/dashboard_auth');
    assert.ok(rules.includes("!('oneSignalRestKey' in request.resource.data)"), 'firestore.rules must reject oneSignalRestKey in public app_config');

    // 6. APK Signature Verification & Manifest Hardening
    assert.ok(updaterKt.includes('verifySigningCertificatesMatch'), 'AlOstaApkUpdater.kt must verify APK signing certificates before install');
    assert.ok(!manifestXml.includes('trycloudflare.com'), 'AndroidManifest.xml must not contain dev Cloudflare tunnel host');
    assert.ok(!manifestXml.includes('ais-dev-'), 'AndroidManifest.xml must not contain dev ais-dev host');
    assert.ok(!manifestXml.includes('android:scheme="http"'), 'AndroidManifest.xml must not accept cleartext http deep links');

    // 7. Complete Financial Ledger Auto-Expansion (no silent 300-record truncation)
    assert.ok(appSrc.includes('const [dbQueryLimit, setDbQueryLimit] = useState(1000);'), 'Initial financial ledger query limit must be raised to 1000');
    assert.ok(appSrc.includes('ensureCompleteFinancialLedger'), 'Financial listeners must auto-expand archive if query cap is reached');
});

test('9. Phase 2 Reliability Hardening: Offline Sync Coalescing, Conflict Protection, WebView Recovery, Vault & Dashboard Backup', () => {
    const win = loadWindowModule('src/modules/indexeddb-vault.js');
    const vault = win.AlOstaIndexedVault;
    assert.ok(vault, 'AlOstaIndexedVault must be exported');

    // 1. Sentinel serialization turns non-cloneable DeleteField into plain JSON sentinel
    class FakeDeleteField {}
    const serialized = vault.serializePendingPatch({
        amount: 25000,
        oldField: new FakeDeleteField(),
        nested: { note: 'cement', obsolete: { __smartOp: 'DELETE_FIELD' } }
    });
    assert.equal(serialized.amount, 25000);
    assert.equal(serialized.oldField.__smartOp, 'DELETE_FIELD');
    assert.equal(serialized.nested.obsolete.__smartOp, 'DELETE_FIELD');

    // 2. Op coalescing merges repeated offline writes on the same doc without losing unrelated docs
    let queue = [];
    queue = vault.coalescePendingOps(queue, { type: 'set', colName: 'expenses', id: 'exp_1', merge: false, data: { cost: 10000, item: 'Paint' } });
    queue = vault.coalescePendingOps(queue, { type: 'set', colName: 'expenses', id: 'exp_2', merge: false, data: { cost: 5000, item: 'Tape' } });
    queue = vault.coalescePendingOps(queue, { type: 'update', colName: 'expenses', id: 'exp_1', merge: true, data: { cost: 15000, paid: true } });
    assert.equal(queue.length, 2, 'Coalescing must keep 1 merged op per doc');
    const mergedExp1 = queue.find((o) => o.id === 'exp_1');
    assert.equal(mergedExp1.type, 'set');
    assert.equal(mergedExp1.data.item, 'Paint');
    assert.equal(mergedExp1.data.cost, 15000);
    assert.equal(mergedExp1.data.paid, true);

    // Delete supersedes prior pending edits on the same doc
    queue = vault.coalescePendingOps(queue, { type: 'delete', colName: 'expenses', id: 'exp_2' });
    assert.equal(queue.length, 2);
    const delExp2 = queue.find((o) => o.id === 'exp_2');
    assert.equal(delExp2.type, 'delete');

    // 3. Error classification separates not_found, permanent, and transient errors cleanly
    assert.equal(vault.classifySyncError({ code: 'not-found' }), 'not_found');
    assert.equal(vault.classifySyncError({ code: 'permission-denied' }), 'permanent');
    assert.equal(vault.classifySyncError({ code: 'invalid-argument' }), 'permanent');
    assert.equal(vault.classifySyncError({ code: 'unavailable' }), 'transient');

    // 4. App, Dashboard, and Android native reliability wiring checks
    const appSrc = fs.readFileSync(path.join(ROOT, 'src/app-source.jsx'), 'utf8');
    const dashSrc = fs.readFileSync(path.join(ROOT, 'src/dashboard-source.jsx'), 'utf8');
    const mainKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/MainActivity.kt'), 'utf8');
    const vaultKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/AlOstaSecurityVault.kt'), 'utf8');
    const engineJs = fs.readFileSync(path.join(ROOT, 'vendor/alosta-engine.js'), 'utf8');

    assert.ok(appSrc.includes('hasPendingOpFor(colName, d.id)'), 'Snapshot reconciliation must protect locally pending unsynced docs');
    assert.ok(appSrc.includes('flushPendingOps: flushPendingCloudOps'), 'Smart DB must expose manual flushPendingOps trigger');
    assert.ok(appSrc.includes('visibilitychange'), 'Pending cloud ops must auto-flush when app returns to foreground');
    assert.ok(appSrc.includes('componentDidCatch'), 'Main App ErrorBoundary must log and recover cleanly');
    assert.ok(dashSrc.includes('class DashboardErrorBoundary'), 'Dashboard must be wrapped in DashboardErrorBoundary');
    assert.ok(dashSrc.includes('handleExportPlatformBackup'), 'Dashboard must provide sanitized JSON platform backup export');
    assert.ok(mainKt.includes('onRenderProcessGone'), 'MainActivity WebView must recover from Android renderer termination');
    assert.ok(mainKt.includes('webViewRecoveryNonce'), 'MainActivity must recreate WebView cleanly via Compose key nonce');
    assert.ok(vaultKt.includes('decodedLower.contains("component=")'), 'AlOstaSecurityVault must block intent:// component hijacking');
    assert.ok(engineJs.includes('coalescePendingOps'), 'Bundled vendor/alosta-engine.js must include Phase 2 sync queue upgrades');
});

test('10. Cybersecurity & Network Audit Hardening (v1.0.43): Server-Verified Admin Proof, Portal Server Defense, Fail-Closed WebView, TLS Pinning Policy, Redacted Relay & Proportional Back Button', () => {
    const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
    const dashSrc = fs.readFileSync(path.join(ROOT, 'src/dashboard-source.jsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT, 'src/app-source.jsx'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(ROOT, 'portal-server.js'), 'utf8');
    const mainKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/MainActivity.kt'), 'utf8');
    const vaultKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/AlOstaSecurityVault.kt'), 'utf8');
    const bgNotifierKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/AlOstaBackgroundNotifier.kt'), 'utf8');
    const manifestXml = fs.readFileSync(path.join(ROOT, 'app/src/main/AndroidManifest.xml'), 'utf8');
    const netSecXml = fs.readFileSync(path.join(ROOT, 'app/src/main/res/xml/network_security_config.xml'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

    // 1. Firestore rules seal anonymous self-promotion to platform_admins via server-side SHA-256 proof
    assert.ok(rules.includes('function isVerifiedAdminProof()'), 'firestore.rules must enforce server-side admin proof verification');
    assert.ok(rules.includes('hashing.sha256('), 'firestore.rules must hash submitted adminProof server-side');
    assert.ok(rules.includes('match /settings/dashboard_state'), 'firestore.rules must expose non-secret dashboard_state salt separately');
    assert.ok(rules.includes('adminProofVerifierHex'), 'firestore.rules must verify adminProofVerifierHex on platform_admins enrollment');

    // 2. Dashboard derives adminProof & seals dashboard_auth + dashboard_state
    assert.ok(dashSrc.includes('buildAdminProofPack'), 'Dashboard must derive cryptographic adminProof pack');
    assert.ok(dashSrc.includes("doc('dashboard_state')"), 'Dashboard must persist non-secret proofSalt in settings/dashboard_state');
    assert.ok(dashSrc.includes('adminProofVerifierHex'), 'Dashboard must store verifier hash for Firestore Rules');

    // 3. Portal server closes path traversal, restricts binary allowlist, validates Range, and locks CORS + headers
    assert.ok(serverSrc.includes('ASSETS_DIR + path.sep'), 'portal-server.js must enforce strict path-separator boundary check');
    assert.ok(serverSrc.includes('ALLOWED_BINARY_FILES'), 'portal-server.js must restrict root binary serving via allowlist');
    assert.ok(serverSrc.includes('416'), 'portal-server.js must return 416 for invalid HTTP Range headers');
    assert.ok(serverSrc.includes("res.setHeader('X-Frame-Options', 'SAMEORIGIN')"), 'portal-server.js must send X-Frame-Options header');
    assert.ok(!serverSrc.includes('trycloudflare\\.com$'), 'portal-server.js must not allow wildcard *.trycloudflare.com CORS');
    assert.ok(!serverSrc.includes('\\.run\\.app$'), 'portal-server.js must not allow wildcard *.run.app CORS');

    // 4. Android WebView fail-closed origin check, disabled third-party cookies & file access, strict Network Security Config
    assert.ok(vaultKt.includes('if (url.isNullOrBlank()) return false'), 'AlOstaSecurityVault.isTrustedWebViewOrigin must fail closed on null/blank');
    assert.ok(mainKt.includes('val wv = webViewProvider() ?: return false'), 'MainActivity.isTrustedCallerOrigin must fail closed when WebView is null');
    assert.ok(mainKt.includes('var trusted = false'), 'MainActivity.isTrustedCallerOrigin must initialize trusted=false');
    assert.ok(mainKt.includes('completed && trusted'), 'MainActivity.isTrustedCallerOrigin must reject on latch timeout');
    assert.ok(mainKt.includes('setAcceptThirdPartyCookies(this, false)'), 'WebView must disable third-party cookies');
    assert.ok(mainKt.includes('allowFileAccess = false'), 'WebView must disable arbitrary file:// access');
    assert.ok(manifestXml.includes('android:networkSecurityConfig="@xml/network_security_config"'), 'AndroidManifest must attach network_security_config');
    assert.ok(netSecXml.includes('cleartextTrafficPermitted="false"') && netSecXml.includes('<certificates src="system" />'), 'Network security config must enforce HTTPS and system-only CAs');

    // 5. Public ntfy.sh wake-up pings redacted (zero PII/financial metadata) & dead OneSignal HTTP block removed
    assert.ok(!bgNotifierKt.includes('onesignal.com/api/v1/notifications'), 'Dead client OneSignal HTTP block must be removed from AlOstaBackgroundNotifier.kt');
    assert.ok(bgNotifierKt.includes('افتح التطبيق لعرض التفاصيل الجديدة'), 'AlOstaBackgroundNotifier ntfy.sh relay must send redacted generic wake-up ping');
    assert.ok(appSrc.includes("message: 'افتح التطبيق لعرض التفاصيل الجديدة'"), 'Main App ntfy.sh relay must send redacted generic wake-up ping');

    // 6. Back button proportionally resized to match surrounding header/modal buttons
    assert.ok(indexHtml.includes('height: 36px;'), 'Back button height must be proportionally sized to 36px');
    assert.ok(indexHtml.includes('height: 34px;'), 'Modal back button height must be proportionally sized to 34px');
    assert.ok(appSrc.includes('size={15} />'), 'ProminentBackButton icon must be sized to 15px');
});

test('11. Audit Remediation & First-Run Setup Hardening (v1.0.45): Instant Admin Revocation, Sealed Rules, Worker Pro/Rating Guard, Overnight Shift Survival, Random Push Prefix, Cascading Deletes & Setup Diagnostics', () => {
    const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
    const dashSrc = fs.readFileSync(path.join(ROOT, 'src/dashboard-source.jsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT, 'src/app-source.jsx'), 'utf8');
    const syncKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/WorkerTelemetrySyncManager.kt'), 'utf8');
    const stepKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/WorkerStepTracker.kt'), 'utf8');

    // 1. Firestore rules enforce verifierEpoch revocation, remove unsealed legacy bypass, and block free Pro/rating forgery on create
    assert.ok(rules.includes('data.verifierEpoch =='), 'isPlatformAdmin must validate verifierEpoch against latest adminProofVerifierHex');
    assert.ok(!rules.includes("!('adminProofVerifierHex' in get("), 'Unsealed legacy admin takeover loophole must be removed from platform_admins');
    assert.ok(!rules.includes("!('adminProofVerifierHex' in resource.data)"), 'Unsealed legacy read bypass must be removed from settings/dashboard_auth');
    assert.ok(rules.includes('function hasNoProtectedPlanFieldsOnCreate()'), 'firestore.rules must block Pro/VIP/subscription forgery on create');
    assert.ok(rules.includes("request.resource.data.get('ratingScore', 0) == 0"), 'firestore.rules must block forged worker ratingScore on create');

    // 2. Dashboard enforces verifierEpoch rotation, random ntfy prefix generation, cascading deletes, and clean fresh-DB setup diagnostics
    assert.ok(dashSrc.includes('payload.verifierEpoch = verifierEpoch;'), 'Dashboard must store verifierEpoch on platform_admins/{uid}');
    assert.ok(dashSrc.includes('const generateSecureNtfyPrefix ='), 'Dashboard must generate high-entropy random ntfy prefixes');
    assert.ok(dashSrc.includes('const cascadeDeleteByField ='), 'Dashboard must cascade-delete related records when deleting contractors or workers');
    assert.ok(dashSrc.includes('let stateReadError = null;'), 'Dashboard startup must distinguish unpublished rules from fresh-DB setup cleanly');
    assert.ok(dashSrc.includes("let stepName = 'auth';"), 'Dashboard first-run setup must track stepName and report actionable error codes');

    // 3. Overnight night-shift survival across midnight in both Kotlin telemetry and step tracker
    assert.ok(syncKt.includes('fun isShiftActiveWindow('), 'WorkerTelemetrySyncManager must validate shift by elapsed window, not calendar date equality');
    assert.ok(!syncKt.includes('if (cfg.date != today)'), 'WorkerTelemetrySyncManager must NOT abort overnight shifts at midnight');
    assert.ok(stepKt.includes('KEY_GLOBAL_SHIFT_START_MS'), 'WorkerStepTracker must persist shift start timestamp across midnight');
    assert.ok(stepKt.includes('fun isShiftWindowValid('), 'WorkerStepTracker must validate overnight shift window across midnight');
    assert.ok(stepKt.includes('private fun resolveActiveShiftDate('), 'WorkerStepTracker must preserve shift start date bucket across midnight');

    // 4. Integrity check: main app source is intact (> 1MB)
    assert.ok(appSrc.length > 1_000_000, `src/app-source.jsx must be intact (>1MB), got ${appSrc.length} bytes`);
});

test('12. Deep Audit Hardening (v1.0.49): Full Bridge Origin Lockdown, Fail-Closed Vault, BootReceiver, Backup Rules, R8 Minify, Privacy Policy & Blaze Ownership Kit', () => {
    const mainKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/MainActivity.kt'), 'utf8');
    const vaultKt = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/example/AlOstaSecurityVault.kt'), 'utf8');
    const manifestXml = fs.readFileSync(path.join(ROOT, 'app/src/main/AndroidManifest.xml'), 'utf8');
    const extractXml = fs.readFileSync(path.join(ROOT, 'app/src/main/res/xml/data_extraction_rules.xml'), 'utf8');
    const backupXml = fs.readFileSync(path.join(ROOT, 'app/src/main/res/xml/backup_rules.xml'), 'utf8');
    const proguard = fs.readFileSync(path.join(ROOT, 'app/proguard-rules.pro'), 'utf8');
    const appGradle = fs.readFileSync(path.join(ROOT, 'app/build.gradle.kts'), 'utf8');
    const privacyHtml = fs.readFileSync(path.join(ROOT, 'privacy-policy.html'), 'utf8');
    const blazeRules = fs.readFileSync(path.join(ROOT, 'firebase-blaze-upgrade/firestore.ownership.rules'), 'utf8');
    const blazeFn = fs.readFileSync(path.join(ROOT, 'firebase-blaze-upgrade/functions/index.js'), 'utf8');
    const buildSh = fs.readFileSync(path.join(ROOT, 'scripts/build-web.sh'), 'utf8');

    // 1. Every single @JavascriptInterface method in AndroidAppBridge enforces isTrustedCallerOrigin()
    const bridgeStart = mainKt.indexOf('class AndroidAppBridge(');
    const bridgeEnd = mainKt.indexOf('@Composable\nfun AlOstaAppScreen(');
    assert.ok(bridgeStart > 0 && bridgeEnd > bridgeStart, 'AndroidAppBridge block must exist');
    const bridgeBlock = mainKt.slice(bridgeStart, bridgeEnd);
    const ifaceSegments = bridgeBlock.split('@JavascriptInterface').slice(1);
    assert.ok(ifaceSegments.length >= 30, `Expected >=30 @JavascriptInterface methods, found ${ifaceSegments.length}`);
    for (const seg of ifaceSegments) {
        const fnHeader = (seg.match(/fun\s+\w+\s*\([^)]*\)/) || ['unknown'])[0];
        assert.ok(seg.includes('isTrustedCallerOrigin()'), `Unguarded @JavascriptInterface method detected: ${fnHeader}`);
    }
    assert.ok(!mainKt.includes('class DashboardActivity'), 'Unused undeclared DashboardActivity must be removed');

    // 2. Fail-closed AES-GCM encryption at rest (no silent plaintext fallback)
    assert.ok(vaultKt.includes('val secretKey = getOrCreateAesKey() ?: return ""'), 'encryptAtRest must fail closed when Keystore key is unavailable');
    assert.ok(!vaultKt.includes('getOrCreateAesKey() ?: return plainText'), 'encryptAtRest must never silently return plaintext');
    assert.ok(mainKt.includes('if (encrypted.isBlank()) return@execute'), 'saveLocalDb must skip disk write if encryption fails');

    // 3. Manifest BootReceiver exported=false, real backup exclusions, R8 minification + ProGuard rules
    assert.ok(manifestXml.includes('android:name=".AlOstaBootReceiver"\n            android:enabled="true"\n            android:exported="false"'), 'AlOstaBootReceiver must be exported="false"');
    assert.ok(!manifestXml.includes('QUICKBOOT_POWERON'), 'Unprotected QUICKBOOT_POWERON action must be removed');
    assert.ok(extractXml.includes('<exclude domain="sharedpref" path="." />') && extractXml.includes('<device-transfer>'), 'data_extraction_rules.xml must explicitly exclude sensitive domains');
    assert.ok(backupXml.includes('<exclude domain="sharedpref" path="." />'), 'backup_rules.xml must explicitly exclude sensitive domains');
    assert.ok(appGradle.includes('isMinifyEnabled = true'), 'Release build must enable R8 minification');
    assert.ok(proguard.includes('class com.example.AndroidAppBridge'), 'proguard-rules.pro must preserve AndroidAppBridge @JavascriptInterface methods');

    // 4. Privacy Policy, reproducible build script, and Firebase Blaze Ownership Migration Kit
    assert.ok(privacyHtml.includes('سياسة الخصوصية وحماية البيانات') && privacyHtml.includes('AES-256-GCM'), 'privacy-policy.html must document location, sensors, encryption, and deletion');
    assert.ok(fs.existsSync(path.join(ROOT, 'app/src/main/assets/privacy-policy.html')), 'privacy-policy.html must be synced to Android assets');
    assert.ok(blazeRules.includes('request.auth.token.adminId == adminId') && !blazeRules.includes('allow read: if isAuthenticated()'), 'Blaze ownership rules must strictly isolate tenants by Custom Claims');
    assert.ok(blazeFn.includes('authenticateAlOstaUser') && blazeFn.includes('deleteContractorCascade') && blazeFn.includes('sendPrivatePushAlert'), 'Blaze Cloud Functions kit must cover scrypt auth, cascade delete, and FCM');
    assert.ok(buildSh.includes('esbuild src/app-source.jsx') && buildSh.includes('privacy-policy.html'), 'scripts/build-web.sh must build and sync all web assets');
});







