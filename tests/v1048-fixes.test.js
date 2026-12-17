// Tests for the v1.0.48 fixes. The Cloud Function is executed for real against an in-memory Firestore mock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ---------- in-memory Firebase mocks for functions/index.js
function loadFunctionsWithMock() {
    const store = new Map();
    const docRef = (col, id) => ({
        id,
        get: async () => { const d = store.get(col + '/' + id); return { exists: !!d, id, data: () => d, ref: docRef(col, id) }; },
        set: async (v, o) => { store.set(col + '/' + id, o && o.merge ? { ...(store.get(col + '/' + id) || {}), ...v } : v); },
        delete: async () => store.delete(col + '/' + id)
    });
    const db = {
        collection: (c) => ({
            doc: (id) => docRef(c, id),
            where: (f, _op, v) => ({ limit: () => ({ get: async () => {
                const docs = [...store].filter(([k, d]) => k.startsWith(c + '/') && d[f] === v)
                    .map(([k, d]) => { const id = k.slice(c.length + 1); return { id, data: () => d, ref: docRef(c, id) }; });
                return { size: docs.length, docs, empty: docs.length === 0 };
            } }) })
        }),
        runTransaction: async (fn) => fn({ get: (r) => r.get(), set: (r, v) => r.set(v) })
    };
    class HttpsError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
    const fakes = {
        'firebase-functions/v2/https': { onCall: (_o, h) => h, HttpsError },
        'firebase-admin/app': { initializeApp() {} },
        'firebase-admin/firestore': { getFirestore: () => db, FieldValue: { serverTimestamp: () => 0, delete: () => null } },
        'firebase-admin/auth': { getAuth: () => ({ createCustomToken: async (u) => 'tok_' + u, setCustomUserClaims: async () => {} }) },
        'firebase-admin/messaging': { getMessaging: () => ({ send: async () => 'mid' }) }
    };
    const fnPath = path.join(ROOT, 'firebase-blaze-upgrade/functions/index.js');
    const origLoad = Module._load;
    Module._load = function (req, ...rest) { return fakes[req] || origLoad.call(this, req, ...rest); };
    try {
        delete require.cache[require.resolve(fnPath)];
        const fns = require(fnPath);
        const legacy = require(path.join(ROOT, 'firebase-blaze-upgrade/functions/legacy-verify.js'));
        return { fns, legacy, store };
    } finally {
        Module._load = origLoad;
    }
}

test('Server login: password change after migration, purge, per-IP and per-account limits', async () => {
    const { fns, legacy, store } = loadFunctionsWithMock();
    let ip = '1';
    const call = (pwd) => fns.authenticateAlOstaUser({ data: { role: 'contractor', login: 'أبو علي', password: pwd }, rawRequest: { ip } })
        .then(() => 'OK', (e) => e.code);
    store.set('admins/أبو علي', { phone: '07701234567', passwordHash: legacy.hashPasswordV3('pass1111') });
    assert.equal(await call('pass1111'), 'OK');
    store.get('admins/أبو علي').passwordHash = legacy.hashPasswordV3('newpass22');
    assert.equal(await call('newpass22'), 'OK', 'new password set in the app must work');
    assert.equal(await call('pass1111'), 'unauthenticated', 'old password must stop working');
    delete store.get('admins/أبو علي').passwordHash;
    assert.equal(await call('newpass22'), 'OK', 'login must still work after legacy secrets are purged');

    ip = 'same';
    let last;
    for (let i = 0; i < 8; i++) last = await call('wrong' + i + 'xx');
    assert.equal(last, 'resource-exhausted', 'per-IP limit');
    for (let i = 0; i < 30; i++) { ip = 'rot' + i; last = await call('wrong' + i + 'yy'); }
    assert.equal(last, 'resource-exhausted', 'account-wide limit must stop rotating IPs');
});

test('Private push is restricted to the platform admin', async () => {
    const { fns } = loadFunctionsWithMock();
    const asWorker = await fns.sendPrivatePushAlert({ auth: { token: { role: 'worker' } }, data: { targetToken: 't', title: 'x' } })
        .then(() => 'OK', (e) => e.code);
    assert.equal(asWorker, 'permission-denied');
    const asAdmin = await fns.sendPrivatePushAlert({ auth: { token: { platformAdmin: true } }, data: { targetToken: 't', title: 'x' } })
        .then(() => 'OK', (e) => e.code);
    assert.equal(asAdmin, 'OK');
});

test('No lockout after legacy hashes are removed: the login never depends on the local hash first', () => {
    // v1.0.49 replaced the Blaze server-first login with free Firebase Authentication (see v1049-free-auth.test.js)
    const src = read('src/app-source.jsx');
    assert.ok(src.indexOf("FreeAuth.signInWithLogin('admin'") < src.indexOf('AlOstaCrypto.verifyPassword(d.p, adminData'));
    assert.ok(src.indexOf("FreeAuth.signInWithLogin('worker'") < src.indexOf('AlOstaCrypto.verifyPassword(d.p, wData'));
});

test('Logout uploads pending changes and clears the cache BEFORE dropping the server session', () => {
    const src = read('src/app-source.jsx');
    const start = src.indexOf('const out = async () =>');
    assert.ok(start > 0, 'logout must be async');
    const body = src.slice(start, src.indexOf('setS(null);', start));
    assert.ok(body.indexOf('resetLocalCache(false)') < body.indexOf('AlOstaServerAuth.signOut()'));
    assert.ok(body.includes('await AlOstaServerAuth.signOut()'));
});

test('Ownership rules: worker cannot raise own wage, forge employer, or edit settled/status on attendance', () => {
    const r = read('firebase-blaze-upgrade/firestore.ownership.rules');
    assert.ok(/isWorker\(workerId\) && isValidPayloadSize\(\) && doesNotModifyProtectedPlanFields\(\) && workerSelfUpdateIsSafe\(\)/.test(r));
    assert.ok(r.includes("(!changed.hasAny(['wage', 'contractorWage']) || wasIndependent)"));
    assert.ok(r.includes(".data.status == 'invited'") && r.includes('joinedViaRequestId'));
    assert.ok(r.includes("isWorker(resource.data.workerId) && workerAttendanceUpdateIsSafe()"));
    assert.ok(r.includes("'settled', 'settledDate', 'wageAtEntry'"));
    assert.ok(/function isWorkerOfAdmin[\s\S]*?get\(\/databases\/\$\(database\)\/documents\/workers\//.test(r), 'worker->contractor link must be read live');
    assert.ok(r.includes("request.resource.data.get('status', '') != 'invited'"), 'worker cannot forge an invitation');
    assert.ok(!/match \/notifications[\s\S]*?allow create: if isSignedIn\(\)/.test(r), 'anonymous users cannot create notifications');
    assert.equal((r.match(/\{/g) || []).length, (r.match(/\}/g) || []).length);
    const app = read('src/app-source.jsx');
    assert.ok(app.includes('joinedViaRequestId: req.id'), 'accepting an invitation must reference the request');
});

test('Contractor can re-apply a corrected wage to unsettled days only', () => {
    const src = read('src/app-source.jsx');
    assert.ok(/!a\.settled &&\s*Number\(a\.wageAtEntry\) > 0 && Number\(a\.wageAtEntry\) !== approvedWage/.test(src));
    assert.ok(src.includes("wageBatch.update(db.collection('attendance').doc(a.id), { wageAtEntry: approvedWage })"));
});

test('Versions are consistent (no stale v1.0.4x labels on the download page)', () => {
    const dl = read('download.html');
    assert.ok(!/v1\.0\.4[0-8]\b/.test(dl), 'download.html still shows an old version');
    assert.ok(read('src/app-source.jsx').includes('const APP_VERSION = "1.0.49";'));
});
