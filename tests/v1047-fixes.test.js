// Behavioural tests for the v1.0.47 fixes (not just string checks).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

function loadEngine(file) {
    const sandbox = { console, Date, Math, Map, Set, JSON, Promise, Number, String, Array, Object, Boolean,
        navigator: { userAgent: 'test', onLine: true }, screen: { width: 1, height: 1 },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } };
    sandbox.window = sandbox; sandbox.globalThis = sandbox;
    vm.runInContext(read(file), vm.createContext(sandbox), { filename: file });
    return sandbox.AlOstaLedgerEngine;
}

const calcWage = (status, wage) => {
    const w = parseFloat(wage);
    return isNaN(w) ? 0 : status === 'full' ? w : status === 'half' ? w / 2 : 0;
};
const getWage = (w) => parseFloat(w.contractorWage ?? w.wage) || 0;

for (const file of ['vendor/alosta-engine.js', 'src/modules/financial-index-archiver.js']) {
    test(`Wage history is frozen per attendance record (${file})`, () => {
        const engine = loadEngine(file);
        const data = {
            projects: [{ id: 'p1', amount: 1000000 }],
            // the worker's wage was raised from 25,000 to 40,000 AFTER the first two days
            workers: [{ id: 'w1', wage: 40000 }],
            payments: [], expenses: [], advances: [],
            attendance: [
                { id: 'a1', workerId: 'w1', projectId: 'p1', date: '2026-12-01', status: 'full', wageAtEntry: 25000 },
                { id: 'a2', workerId: 'w1', projectId: 'p1', date: '2026-12-02', status: 'half', wageAtEntry: 25000 },
                { id: 'a3', workerId: 'w1', projectId: 'p1', date: '2026-12-03', status: 'full', wageAtEntry: 40000 },
                { id: 'a4', workerId: 'w1', projectId: 'p1', date: '2026-12-04', status: 'full' } // legacy record
            ]
        };
        const ledger = engine.buildIndexedLedger(data, (a) => a.projectId, getWage, calcWage);
        const expected = 25000 + 12500 + 40000 + 40000;
        assert.equal(ledger.getWorkerStats('w1').wageEarned, expected);
    });
}

test('Client never auto-deletes attendance records', () => {
    const src = read('src/app-source.jsx');
    const start = src.indexOf('const dedupeAttendanceByWorkerDay');
    const end = src.indexOf('const copyToClipboard', start);
    const block = src.slice(start, end);
    assert.ok(start > 0 && end > start);
    assert.ok(!/\.delete\(\)/.test(block), 'dedupe must not delete documents');
});

test('Sync layer does not resurrect server-deleted documents', () => {
    const src = read('src/app-source.jsx');
    assert.ok(!src.includes("if (classify(updErr) === 'not_found') {\n                                        await ref.set("));
    assert.ok(src.includes("errKind === 'not_found'"));
});

test('Logout signs out the server session and clears the per-device cache', () => {
    const src = read('src/app-source.jsx');
    assert.ok(src.includes('AlOstaServerAuth.signOut()'));
    assert.ok(src.includes('db.resetLocalCache(false)'));
    assert.ok(read('vendor/alosta-engine.js').includes('clearSnapshotAsync'));
});

test('Server legacy verifier is an exact copy of the client one and verifies all legacy formats', () => {
    const C = require(path.join(ROOT, 'firebase-blaze-upgrade/functions/legacy-verify.js'));
    const v3 = C.hashPasswordV3('pass1234');
    assert.equal(C.verifyPassword('pass1234', { passwordHash: v3 }, 'x').valid, true);
    assert.equal(C.verifyPassword('nope', { passwordHash: v3 }, 'x').valid, false);
    const v2 = C.hashPassword('pw99', '07701234567');
    assert.equal(C.verifyPassword('pw99', { passwordHash: v2 }, '07701234567').valid, true);
    assert.equal(C.verifyPassword('pw99', { passwordCipher: C.encryptSecret('pw99', 'ctx') }, 'ctx').valid, true);
    assert.equal(C.verifyPassword('plain', { password: 'plain' }, '').valid, true);
});

test('Rules: dashboard_auth cannot be created by clients, numeric strings validated, server-only collections denied', () => {
    const rules = read('firestore.rules');
    const authBlock = rules.slice(rules.indexOf('match /settings/dashboard_auth'), rules.indexOf('match /settings/push_secrets'));
    assert.ok(authBlock.includes('allow create: if false;'));
    assert.ok(rules.includes(".matches('^[0-9]+([.][0-9]+)?$')"));
    assert.ok(rules.includes('match /credentials/{credId}'));
    const blaze = read('firebase-blaze-upgrade/firestore.ownership.rules');
    assert.ok(blaze.includes('resource.data.isAvailable == true'), 'labor market must match the field the app queries');
});

test('Distribution: no empty download archives', () => {
    for (const f of ['public/AlOsta_All_APKs.zip', 'AlOsta_All_APKs.zip']) {
        if (fs.existsSync(path.join(ROOT, f))) {
            assert.ok(fs.statSync(path.join(ROOT, f)).size > 0, `${f} must not be empty`);
        }
    }
});

test('Dedupe keeps same-day attendance in two different projects', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/app-source.jsx'), 'utf8');
    const start = src.indexOf('const dedupeAttendanceByWorkerDay');
    const end = src.indexOf('const copyToClipboard', start);
    const fnSrc = src.slice(start, end).replace('const dedupeAttendanceByWorkerDay =', 'return');
    const dedupe = new Function('db', 'console', fnSrc)(undefined, { warn() {} });
    const out = dedupe([
        { id: 'a', workerId: 'w1', date: '2026-12-01', projectId: 'p1', status: 'half' },
        { id: 'b', workerId: 'w1', date: '2026-12-01', projectId: 'p2', status: 'half' },
        { id: 'c', workerId: 'w1', date: '2026-12-01', projectId: 'p1', status: 'full', settled: true }
    ], true);
    assert.equal(out.length, 2, 'two projects on the same day must stay as two records');
    assert.ok(out.find(r => r.projectId === 'p1').settled, 'true duplicate in same project is merged keeping settled');
});

test('Server login re-verifies after an in-app password change (sourceHash)', () => {
    const fn = fs.readFileSync(path.join(ROOT, 'firebase-blaze-upgrade/functions/index.js'), 'utf8');
    assert.ok(fn.includes('sourceHash: currentLegacyHash'), 'credential must record the legacy hash it was migrated from');
    assert.ok(fn.includes('legacyChangedSinceMigration'), 'changed legacy hash must trigger re-verification');
});
