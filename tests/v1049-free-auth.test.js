// v1.0.49 — free Firebase Authentication (Email/Password). The engine runs for real against an in-memory Firebase.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const DELETE = { __delete: true };

function makeFirebase() {
    const docs = new Map();      // "col/id" -> data
    const users = new Map();     // email -> { uid, password }
    let uidSeq = 0;
    const apps = [];

    const applyPatch = (base, patch) => {
        const out = { ...(base || {}) };
        for (const [k, v] of Object.entries(patch)) {
            if (v === DELETE) delete out[k]; else out[k] = v;
        }
        return out;
    };
    const docRef = (col, id) => ({
        id,
        get: async () => { const d = docs.get(`${col}/${id}`); return { exists: !!d, id, data: () => d && { ...d } }; },
        set: async (data, opts) => {
            const key = `${col}/${id}`;
            docs.set(key, opts && opts.merge ? applyPatch(docs.get(key), data) : applyPatch({}, data));
        },
        update: async (patch) => {
            const key = `${col}/${id}`;
            if (!docs.has(key)) { const e = new Error('not found'); e.code = 'not-found'; throw e; }
            docs.set(key, applyPatch(docs.get(key), patch));
        },
        delete: async () => { docs.delete(`${col}/${id}`); }
    });
    let autoId = 0;
    const firestoreInst = { collection: (col) => ({ doc: (id) => docRef(col, id || `auto${++autoId}`) }) };

    const makeAuth = () => {
        const a = {
            currentUser: { uid: 'anon1', isAnonymous: true },
            async createUserWithEmailAndPassword(email, pwd) {
                if (users.has(email)) { const e = new Error('in use'); e.code = 'auth/email-already-in-use'; throw e; }
                if (String(pwd).length < 6) { const e = new Error('weak'); e.code = 'auth/weak-password'; throw e; }
                const u = { uid: `uid${++uidSeq}`, password: pwd };
                users.set(email, u);
                a.currentUser = { uid: u.uid, isAnonymous: false, async updatePassword(np) { u.password = np; } };
                return { user: a.currentUser };
            },
            async signInWithEmailAndPassword(email, pwd) {
                const u = users.get(email);
                if (!u || u.password !== pwd) { const e = new Error('bad'); e.code = 'auth/invalid-credential'; throw e; }
                a.currentUser = { uid: u.uid, isAnonymous: false, async updatePassword(np) { u.password = np; } };
                return { user: a.currentUser };
            },
            async signOut() { a.currentUser = null; },
            setPersistence() {}
        };
        return a;
    };
    const primaryAuth = makeAuth();
    const firebase = {
        apps,
        firestore: Object.assign(() => firestoreInst, { FieldValue: { delete: () => DELETE } }),
        auth: Object.assign(() => primaryAuth, { Auth: { Persistence: { NONE: 'none' } } }),
        app: () => ({ options: {} }),
        initializeApp: (_cfg, name) => { const app = { name, auth: (() => { const x = makeAuth(); return () => x; })() }; apps.push(app); return app; }
    };
    return { firebase, docs, users, primaryAuth };
}

function loadEngine(firebase) {
    const ctx = { firebase, crypto: crypto.webcrypto, console };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(read('src/modules/free-auth-engine.js'), ctx);
    const F = ctx.AlOstaFreeAuth;
    F.configure({ sha256Hex: (s) => crypto.createHash('sha256').update(s).digest('hex'), firebaseConfig: {} });
    return F;
}

test('Engine module in vendor bundle is identical to the source module', () => {
    assert.ok(read('vendor/alosta-engine.js').includes(read('src/modules/free-auth-engine.js')));
});

test('Legacy contractor migrates: auth account created, secrets removed, link + login index written', async () => {
    const { firebase, docs } = makeFirebase();
    const F = loadEngine(firebase);
    docs.set('admins/أبو علي', { name: 'أبو علي', phone: '07701234567', passwordHash: 'v3$...', password: 'x', passwordCipher: 'y' });

    const r = await F.claimAccount('admin', 'أبو علي', docs.get('admins/أبو علي'), '1234'); // 4-char password still works
    const doc = docs.get('admins/أبو علي');
    assert.equal(doc.ownerUid, r.uid);
    assert.match(doc.authEmail, /^c_[0-9a-f]{24}@users\.alosta\.app$/, 'email must be random, not derived from name/phone');
    for (const f of ['passwordHash', 'password', 'passwordCipher']) assert.ok(!(f in doc), `${f} must be deleted`);
    assert.deepEqual({ ...docs.get(`auth_links/${r.uid}`), updatedAt: 0 }, { role: 'admin', accountId: 'أبو علي', updatedAt: 0 });
    const byName = docs.get(`login_index/${F.indexKey('c_name', 'أبو علي')}`);
    const byPhone = docs.get(`login_index/${F.indexKey('c_phone', '07701234567')}`);
    assert.equal(byName.email, doc.authEmail);
    assert.equal(byPhone.accountId, 'أبو علي');

    // next login goes through Firebase Auth via the index (by name OR phone)
    assert.equal((await F.signInWithLogin('admin', 'أبو علي', '1234')).ok, true);
    assert.equal((await F.signInWithLogin('admin', '٠٧٧٠١٢٣٤٥٦٧', '1234')).accountId, 'أبو علي');
    assert.equal((await F.signInWithLogin('admin', 'أبو علي', 'wrong')).reason, 'wrong_password');
    assert.equal((await F.signInWithLogin('admin', 'غير موجود', '1234')).reason, 'not_indexed');
});

test('Interrupted migration resumes (auth user exists, claim not finished)', async () => {
    const { firebase, docs } = makeFirebase();
    const F = loadEngine(firebase);
    docs.set('workers/w1', { name: 'علي', phone: '07801112233', passwordHash: 'v3$' });
    const first = await F.claimAccount('worker', 'w1', docs.get('workers/w1'), 'pass99');
    // simulate the doc still carrying the authEmail but the claim must be repeatable
    const again = await F.claimAccount('worker', 'w1', docs.get('workers/w1'), 'pass99');
    assert.equal(first.uid, again.uid);
});

test('Wrapped Smart DB FieldValue.delete() is unwrapped to raw top-level sentinel on claimAccount and assignNewCredentials', async () => {
    const { firebase, docs } = makeFirebase();
    const rawDelete = firebase.firestore.FieldValue.delete;
    // Simulate app-source.jsx Smart DB monkey-patching firebase.firestore.FieldValue.delete
    firebase.firestore.FieldValue.delete = () => ({ __smartOp: 'DELETE_FIELD', _raw: rawDelete() });
    // Enforce Firestore's rule that DELETE sentinel may only appear at top level (never nested in ._raw)
    const origCollection = firebase.firestore().collection;
    const assertNoNestedDelete = (obj, prefix = '') => {
        for (const [k, v] of Object.entries(obj || {})) {
            if (v === DELETE) continue;
            if (v && typeof v === 'object') {
                for (const [nk, nv] of Object.entries(v)) {
                    if (nv === DELETE) throw new Error(`FieldValue.delete() found nested at ${prefix}${k}.${nk}`);
                }
            }
        }
    };
    firebase.firestore().collection = (col) => {
        const c = origCollection(col);
        return {
            doc: (id) => {
                const d = c.doc(id);
                return {
                    ...d,
                    update: async (patch) => { assertNoNestedDelete(patch); return d.update(patch); },
                    set: async (data, opts) => { assertNoNestedDelete(data); return d.set(data, opts); }
                };
            }
        };
    };

    const F = loadEngine(firebase);
    docs.set('admins/وعد بزيع', { name: 'وعد بزيع', phone: '07701112233', passwordHash: 'v3$abc', passwordCipher: 'old' });
    const res = await F.claimAccount('admin', 'وعد بزيع', docs.get('admins/وعد بزيع'), '123456');
    const migrated = docs.get('admins/وعد بزيع');
    assert.equal(migrated.ownerUid, res.uid);
    assert.equal('passwordHash' in migrated, false);
    assert.equal('passwordCipher' in migrated, false);

    await F.assignNewCredentials('admin', 'وعد بزيع', migrated, '654321');
    assert.equal('passwordHash' in docs.get('admins/وعد بزيع'), false);
});

test('Contractor provisions a worker account WITHOUT being signed out', async () => {
    const { firebase, primaryAuth } = makeFirebase();
    const F = loadEngine(firebase);
    await primaryAuth.createUserWithEmailAndPassword('contractor@x', 'alosta::1111');
    const contractorUid = primaryAuth.currentUser.uid;
    const prov = await F.provisionAuthUser('worker', '5555');
    assert.notEqual(prov.uid, contractorUid);
    assert.equal(primaryAuth.currentUser.uid, contractorUid, 'contractor session must stay');
});

test('Self-registration creates an owned document with no password hash', async () => {
    const { firebase, docs } = makeFirebase();
    const F = loadEngine(firebase);
    const r = await F.registerAccount('worker', null, { name: 'حسن', phone: '07901234567', loginCode: 'ABC123' }, '7777');
    const doc = docs.get(`workers/${r.accountId}`);
    assert.equal(doc.ownerUid, r.uid);
    assert.ok(!('passwordHash' in doc));
    assert.ok(await F.isPhoneTaken('worker', '07901234567'));
    assert.ok(docs.get(`login_index/${F.indexKey('w_code', 'ABC123')}`), 'activation code indexed');
});

test('Own password change goes to Firebase Auth', async () => {
    const { firebase } = makeFirebase();
    const F = loadEngine(firebase);
    await F.registerAccount('admin', 'مقاول', { name: 'مقاول', phone: '07711111111' }, 'old1');
    assert.equal((await F.changeOwnPassword('new2')).ok, true);
    assert.equal((await F.signInWithLogin('admin', 'مقاول', 'new2')).ok, true);
    assert.equal((await F.signInWithLogin('admin', 'مقاول', 'old1')).ok, false);
});

test('App: Firebase Auth is tried first, legacy check only migrates; code login cannot bypass the password', () => {
    const src = read('src/app-source.jsx');
    const fa = src.indexOf("FreeAuth.signInWithLogin('admin', rawInput, d.p)");
    const legacy = src.indexOf('AlOstaCrypto.verifyPassword(d.p, adminData, targetAdminId)');
    assert.ok(fa > 0 && fa < legacy);
    const wfa = src.indexOf("FreeAuth.signInWithLogin('worker', cleanPhone, d.p)");
    const wlegacy = src.indexOf('AlOstaCrypto.verifyPassword(d.p, wData, cleanPhone)');
    assert.ok(wfa > 0 && wfa < wlegacy);
    assert.ok(src.includes("await claimOrExplain('admin', targetAdminId, adminData, d.p)"));
    assert.ok(src.includes("await claimOrExplain('worker', docSnap.id, wData, d.p)"));
    assert.ok(src.includes('if (FreeAuth && isWorkerProfileRegistered(wData))'), 'registered worker must use phone + password');
    assert.ok(src.includes("FreeAuth.registerAccount('admin', username, newAdminDoc, d.p)"));
    assert.ok(src.includes("FreeAuth.provisionAuthUser('worker', pwdVal)"), 'contractor-added workers get their own account');
    assert.ok(!src.includes('AlOstaServerAuth.signIn('), 'no Blaze-only server sign-in in the login flow');
    assert.ok(read('firestore.rules').includes('myLink().accountId in resource.data.workerIds'), 'assigned-project query must be provable by the rules');
    assert.ok(src.includes(".where('adminId', '==', cleanAdminId) // v1.0.49"), 'inbox query must be provable by the rules');
});

test('Dashboard password resets create a new Firebase Auth account (no hash in the document)', () => {
    const dash = read('src/dashboard-source.jsx');
    assert.ok(dash.includes("FreeAuth.assignNewCredentials('admin', targetId"));
    assert.ok(dash.includes("FreeAuth.assignNewCredentials('worker', targetId"));
    assert.ok(dash.includes('(newPwd.length >= 4 && !FreeAuth)'));
});

test('Rules: progressive ownership, login index, auth links, legacy switch', () => {
    const r = read('firestore.rules');
    assert.equal((r.match(/\{/g) || []).length, (r.match(/\}/g) || []).length);
    assert.equal((r.match(/\(/g) || []).length, (r.match(/\)/g) || []).length);
    // every called helper is defined
    const defined = new Set([...r.matchAll(/function\s+([A-Za-z0-9_]+)\s*\(/g)].map(m => m[1]));
    const builtins = new Set(['get', 'exists', 'getAfter', 'existsAfter', 'size', 'keys', 'hasAny', 'hasOnly', 'diff', 'affectedKeys',
        'matches', 'toUtf8', 'toHexString', 'lower', 'sha256', 'function', 'if', 'string', 'number', 'list', 'map', 'in', 'is', 'return']);
    const code = r.replace(/\/\/[^\n]*/g, '');
    for (const m of code.matchAll(/(?<![.\w$])([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
        const name = m[1];
        if (builtins.has(name)) continue;
        assert.ok(defined.has(name), `rules call undefined function ${name}()`);
    }
    assert.ok(r.includes('match /login_index/{key}') && r.includes('allow list: if false;'));
    assert.ok(r.includes('match /auth_links/{uid}'));
    assert.ok(r.includes("get('legacyMigrationOpen', true) != false"));
    assert.ok(/function adminAccess[\s\S]*?adminOwnerUid\(adminId\) == request\.auth\.uid/.test(r));
    assert.ok(r.includes('workerAccess(resource.data.workerId) && workerAttendanceUpdateIsSafe()'));
    assert.ok(r.includes('allow update, delete: if false;'), 'audit log stays append-only');
    assert.ok(read('rules-backup/firestore.v1.0.48.rules').length > 1000, 'rollback copy of the previous rules');
});
