/**
 * AlOsta Free Auth Engine (v1.0.49) — Firebase Authentication (Email/Password) on the FREE Spark plan.
 *
 * - Every contractor/worker gets a Firebase Auth account with a random, non-guessable synthetic email
 *   (users never see it; they keep logging in with name/phone + password).
 * - Google stores and checks the password (no hashes in readable Firestore documents) and throttles guessing.
 * - `login_index/{sha256(key)}` maps a phone / contractor name / worker code to the account (get-only, no listing).
 * - `auth_links/{uid}` maps the Firebase uid to { role, accountId } so security rules can find "my" account.
 * - Existing accounts migrate transparently on their next successful legacy login (`migrateLegacyAccount`).
 * - New accounts for OTHER people (contractor adds a worker, dashboard resets a password) are created on a
 *   secondary Firebase app instance so the current user is never signed out.
 */
(function (global) {
    'use strict';

    const EMAIL_DOMAIN = 'users.alosta.app';
    const PROVISION_APP = 'alosta-provision';
    let cfg = { sha256Hex: null, firebaseConfig: null };

    const configure = (opts = {}) => { cfg = { ...cfg, ...opts }; };

    const sha = (s) => {
        if (typeof cfg.sha256Hex !== 'function') throw new Error('AlOstaFreeAuth not configured (sha256Hex)');
        return cfg.sha256Hex(String(s));
    };

    // Firebase Auth requires >= 6 characters; the app allows 4. A fixed prefix keeps old 4-5 char passwords valid.
    const authSecret = (pwd) => `alosta::${String(pwd || '').trim()}`;

    const randomHex = (bytes = 12) => {
        const arr = new Uint8Array(bytes);
        (global.crypto || global.msCrypto).getRandomValues(arr);
        return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
    };

    const roleCode = (role) => (role === 'admin' || role === 'contractor' ? 'c' : 'w');
    const newEmail = (role) => `${roleCode(role)}_${randomHex(12)}@${EMAIL_DOMAIN}`;

    const normalizePhone = (raw) => {
        const ar = '٠١٢٣٤٥٦٧٨٩';
        let d = String(raw || '').replace(/[٠-٩]/g, (c) => String(ar.indexOf(c))).replace(/\D/g, '');
        if (d.startsWith('00964')) d = d.slice(5);
        else if (d.startsWith('964')) d = d.slice(3);
        if (d.length === 10 && d.startsWith('7')) d = '0' + d;
        return d;
    };

    // login_index document ids (hashed so the collection reveals nothing by itself)
    const indexKey = (kind, value) => sha(`alosta_idx::${kind}::${String(value || '').trim()}`);
    const keysForAccount = (role, accountId, data = {}) => {
        const keys = [];
        const phone = normalizePhone(data.phone || '');
        if (roleCode(role) === 'c') {
            keys.push(indexKey('c_name', accountId));
            if (/^07\d{9}$/.test(phone)) keys.push(indexKey('c_phone', phone));
        } else {
            if (/^07\d{9}$/.test(phone)) keys.push(indexKey('w_phone', phone));
            if (data.loginCode) keys.push(indexKey('w_code', String(data.loginCode).trim().toUpperCase()));
        }
        return keys;
    };

    const fs = () => global.firebase.firestore();
    const auth = () => global.firebase.auth();
    const colFor = (role) => (roleCode(role) === 'c' ? 'admins' : 'workers');
    const deleteField = () => {
        const v = global.firebase.firestore.FieldValue.delete();
        return (v && typeof v === 'object' && v.__smartOp === 'DELETE_FIELD' && v._raw !== undefined) ? v._raw : v;
    };

    const LEGACY_SECRET_FIELDS = ['passwordHash', 'password', 'passwordCipher', 'passwordSalt'];

    // ---------- lookups
    const getIndex = async (kind, value) => {
        try {
            const snap = await fs().collection('login_index').doc(indexKey(kind, value)).get({ source: 'server' });
            return snap.exists ? snap.data() : null;
        } catch (e) {
            return null;
        }
    };

    // Contractor types a name or a phone; worker types a phone. Returns { role, accountId, email } or null.
    const lookupLogin = async (role, input) => {
        const raw = String(input || '').trim();
        if (roleCode(role) === 'c') {
            const byName = await getIndex('c_name', raw);
            if (byName) return byName;
            const phone = normalizePhone(raw);
            return /^07\d{9}$/.test(phone) ? getIndex('c_phone', phone) : null;
        }
        const phone = normalizePhone(raw);
        return /^07\d{9}$/.test(phone) ? getIndex('w_phone', phone) : null;
    };

    const isPhoneTaken = async (role, phone) => {
        const p = normalizePhone(phone);
        if (!/^07\d{9}$/.test(p)) return false;
        return Boolean(await getIndex(roleCode(role) === 'c' ? 'c_phone' : 'w_phone', p));
    };

    // ---------- links & index writes
    const ensureLink = async (role, accountId) => {
        const u = auth().currentUser;
        if (!u || u.isAnonymous) return false;
        try {
            await fs().collection('auth_links').doc(u.uid).set({
                role: roleCode(role) === 'c' ? 'admin' : 'worker',
                accountId: String(accountId),
                updatedAt: new Date().toISOString()
            });
            return true;
        } catch (e) {
            return false;
        }
    };

    const writeIndexes = async (role, accountId, data, email) => {
        const keys = keysForAccount(role, accountId, data);
        const payload = {
            role: roleCode(role) === 'c' ? 'admin' : 'worker',
            accountId: String(accountId),
            email,
            updatedAt: new Date().toISOString()
        };
        const results = await Promise.allSettled(keys.map((k) => fs().collection('login_index').doc(k).set(payload)));
        return results.filter((r) => r.status === 'fulfilled').length;
    };

    // ---------- sign in
    const signIn = async (email, password) => {
        const cred = await auth().signInWithEmailAndPassword(email, authSecret(password));
        return cred.user.uid;
    };

    const isWrongPasswordError = (e) => {
        const c = String((e && e.code) || '');
        return c === 'auth/wrong-password' || c === 'auth/invalid-credential' || c === 'auth/user-not-found' ||
            c === 'auth/invalid-login-credentials' || c === 'auth/invalid-email';
    };

    // Signs in via the index; returns { ok, accountId, reason }
    const signInWithLogin = async (role, input, password) => {
        const idx = await lookupLogin(role, input);
        if (!idx || !idx.email) return { ok: false, reason: 'not_indexed' };
        try {
            await signIn(idx.email, password);
            await ensureLink(role, idx.accountId);
            return { ok: true, accountId: idx.accountId };
        } catch (e) {
            if (String(e && e.code) === 'auth/too-many-requests') return { ok: false, reason: 'throttled' };
            if (isWrongPasswordError(e)) return { ok: false, reason: 'wrong_password' };
            return { ok: false, reason: 'error', error: e };
        }
    };

    // ---------- migration of an existing (legacy-verified) account, or claiming an unregistered worker doc
    // Precondition: the caller already verified the legacy password (or the worker activation code).
    const claimAccount = async (role, accountId, data, password, extraFields = {}) => {
        const email = data.authEmail || newEmail(role);
        let uid;
        try {
            uid = (await auth().createUserWithEmailAndPassword(email, authSecret(password))).user.uid;
        } catch (e) {
            if (String(e && e.code) !== 'auth/email-already-in-use') throw e;
            // a previous attempt created the auth user but did not finish the claim
            uid = await signIn(email, password);
        }
        const patch = { ...extraFields, ownerUid: uid, authEmail: email, securityVersion: 4, authMigratedAt: new Date().toISOString() };
        LEGACY_SECRET_FIELDS.forEach((f) => { patch[f] = deleteField(); });
        await fs().collection(colFor(role)).doc(String(accountId)).update(patch);
        await ensureLink(role, accountId);
        await writeIndexes(role, accountId, { ...data, ...extraFields }, email);
        return { uid, email };
    };

    // ---------- brand-new self-registered account (contractor or independent worker)
    // For contractors pass accountId (the name); for workers pass null and a new doc id is generated.
    const registerAccount = async (role, accountId, docData, password) => {
        const email = newEmail(role);
        const uid = (await auth().createUserWithEmailAndPassword(email, authSecret(password))).user.uid;
        const col = fs().collection(colFor(role));
        const ref = accountId ? col.doc(String(accountId)) : col.doc();
        const full = { ...docData, ownerUid: uid, authEmail: email, securityVersion: 4 };
        await ref.set(full);
        await ensureLink(role, ref.id);
        await writeIndexes(role, ref.id, full, email);
        return { uid, email, accountId: ref.id, data: full };
    };

    // ---------- create an auth account for SOMEONE ELSE without signing the current user out
    const provisionApp = () => {
        const existing = (global.firebase.apps || []).find((a) => a.name === PROVISION_APP);
        if (existing) return existing;
        const app = global.firebase.initializeApp(cfg.firebaseConfig || global.firebase.app().options, PROVISION_APP);
        try { app.auth().setPersistence(global.firebase.auth.Auth.Persistence.NONE); } catch (e) {}
        return app;
    };

    const provisionAuthUser = async (role, password) => {
        const email = newEmail(role);
        const app = provisionApp();
        const cred = await app.auth().createUserWithEmailAndPassword(email, authSecret(password));
        const uid = cred.user.uid;
        try { await app.auth().signOut(); } catch (e) {}
        return { uid, email };
    };

    // Contractor adds a worker / platform admin resets a password: new auth user + point the doc & index to it.
    // `docPatch` is merged into the account document together with ownerUid/authEmail.
    const assignNewCredentials = async (role, accountId, docData, password) => {
        const { uid, email } = await provisionAuthUser(role, password);
        const patch = { ownerUid: uid, authEmail: email, securityVersion: 4, authResetAt: new Date().toISOString() };
        LEGACY_SECRET_FIELDS.forEach((f) => { patch[f] = deleteField(); });
        await fs().collection(colFor(role)).doc(String(accountId)).set(patch, { merge: true });
        await writeIndexes(role, accountId, docData, email);
        return { uid, email };
    };

    // The signed-in user changes his own password
    const changeOwnPassword = async (newPassword) => {
        const u = auth().currentUser;
        if (!u || u.isAnonymous) return { ok: false, reason: 'not_signed_in' };
        try {
            await u.updatePassword(authSecret(newPassword));
            return { ok: true };
        } catch (e) {
            return { ok: false, reason: String(e && e.code) === 'auth/requires-recent-login' ? 'relogin' : 'error', error: e };
        }
    };

    const currentUid = () => {
        const u = global.firebase && global.firebase.auth ? auth().currentUser : null;
        return u && !u.isAnonymous ? u.uid : null;
    };

    const api = Object.freeze({
        configure,
        authSecret,
        newEmail,
        normalizePhone,
        indexKey,
        keysForAccount,
        lookupLogin,
        isPhoneTaken,
        getIndex,
        ensureLink,
        writeIndexes,
        signIn,
        signInWithLogin,
        claimAccount,
        registerAccount,
        provisionAuthUser,
        assignNewCredentials,
        changeOwnPassword,
        currentUid,
        isWrongPasswordError,
        LEGACY_SECRET_FIELDS
    });
    if (global) global.AlOstaFreeAuth = api;
})(typeof window !== 'undefined' ? window : globalThis);
