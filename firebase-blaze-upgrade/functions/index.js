/**
 * AlOsta Cloud Functions (Firebase Blaze) — v1.0.47
 *
 * المرحلة (أ) — تُنشر الآن، ولا تكسر أي نسخة قديمة:
 *   - authenticateAlOstaUser : تحقق كلمة المرور على الخادم (يدعم كل الصيغ القديمة v3/v2/مشفّر/نص)
 *                              ثم ينقل الحساب إلى scrypt في مجموعة خاصة `credentials` ويصدر Custom Token
 *                              يحمل claims (role, adminId, workerId).
 *   - claimPlatformAdmin     : يمنح claim المدير العام بعد التحقق من إثبات لوحة التحكم على الخادم.
 *
 * المرحلة (ب) — بعد ترحيل أغلب المستخدمين (راجع MIGRATION.md):
 *   - purgeLegacySecrets     : يمسح بصمات كلمات المرور القديمة من الوثائق المقروءة.
 *   - deleteContractorCascade, sendPrivatePushAlert
 */
'use strict';

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getMessaging } = require('firebase-admin/messaging');
const crypto = require('node:crypto');
const LegacyCrypto = require('./legacy-verify');

initializeApp();
const db = getFirestore();

// فعّل App Check فقط بعد إضافته في التطبيق (Play Integrity / reCAPTCHA): ALOSTA_ENFORCE_APPCHECK=true
const ENFORCE_APP_CHECK = String(process.env.ALOSTA_ENFORCE_APPCHECK || '').toLowerCase() === 'true';
const CALL_OPTS = { enforceAppCheck: ENFORCE_APP_CHECK, region: 'europe-west1' };

const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 7;
// v1.0.48: a second, account-wide limit (any IP) stops password guessing from rotating IPs.
// It is higher than the per-IP limit so one attacker cannot easily lock the real owner out.
const MAX_FAILED_ATTEMPTS_PER_ACCOUNT = 25;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

// ---------------------------------------------------------------- helpers
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function hashSecretScrypt(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const dk = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 32, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${salt}$${dk}`;
}

function verifySecretScrypt(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const actual = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 32, SCRYPT_PARAMS);
  const expected = Buffer.from(expectedHex, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}

function normalizeIraqiPhone(raw) {
  const ar = '٠١٢٣٤٥٦٧٨٩';
  let d = String(raw || '').replace(/[٠-٩]/g, (c) => String(ar.indexOf(c))).replace(/\D/g, '');
  if (d.startsWith('00964')) d = d.slice(5);
  else if (d.startsWith('964')) d = d.slice(3);
  if (d.length === 10 && d.startsWith('7')) d = '0' + d;
  return d;
}

// Firebase uid آمن وثابت (معرّفات المقاولين قد تكون أسماء عربية)
const uidFor = (role, docId) => `${role === 'contractor' ? 'c' : 'w'}_${sha256(`${role}::${docId}`).slice(0, 40)}`;

async function assertNotRateLimited(key, maxAttempts = MAX_FAILED_ATTEMPTS) {
  const snap = await db.collection('auth_rate_limits').doc(sha256(key)).get();
  if (!snap.exists) return;
  const { count = 0, resetAt = 0 } = snap.data();
  if (resetAt > Date.now() && count >= maxAttempts) {
    throw new HttpsError('resource-exhausted', 'محاولات كثيرة. حاول بعد 15 دقيقة.');
  }
}

async function recordAttempt(key, succeeded) {
  const ref = db.collection('auth_rate_limits').doc(sha256(key));
  if (succeeded) { await ref.delete().catch(() => {}); return; }
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const cur = snap.exists ? snap.data() : {};
    const active = (cur.resetAt || 0) > now;
    tx.set(ref, {
      count: active ? (cur.count || 0) + 1 : 1,
      resetAt: active ? cur.resetAt : now + RATE_WINDOW_MS,
      updatedAt: FieldValue.serverTimestamp()
    });
  });
}

async function findAccount(role, login) {
  const col = role === 'contractor' ? 'admins' : 'workers';
  const raw = String(login || '').trim();
  const phone = normalizeIraqiPhone(raw);
  if (role === 'contractor' && raw && raw.length <= 200 && !raw.includes('/') && raw !== '.' && raw !== '..' && !/^__.*__$/.test(raw)) {
    const direct = await db.collection(col).doc(raw).get();
    if (direct.exists) return direct;
  }
  if (/^07\d{9}$/.test(phone)) {
    const qs = await db.collection(col).where('phone', '==', phone).limit(2).get();
    if (qs.size === 1) return qs.docs[0];
  }
  return null;
}

// ------------------------------------------------- 1) Server-side login
exports.authenticateAlOstaUser = onCall(CALL_OPTS, async (request) => {
  const { role, login, password } = request.data || {};
  if (!['contractor', 'worker'].includes(role) || !login || typeof password !== 'string' || !password.trim()) {
    throw new HttpsError('invalid-argument', 'بيانات الدخول غير مكتملة.');
  }
  const callerIp = request.rawRequest?.ip || 'unknown';
  const rateKey = `${role}::${String(login).trim().toLowerCase()}::${callerIp}`;
  const accountKey = `${role}::${String(login).trim().toLowerCase()}::ALL`;
  await assertNotRateLimited(rateKey);
  await assertNotRateLimited(accountKey, MAX_FAILED_ATTEMPTS_PER_ACCOUNT);

  const docSnap = await findAccount(role, login);
  if (!docSnap) {
    await recordAttempt(rateKey, false);
    await recordAttempt(accountKey, false);
    throw new HttpsError('unauthenticated', 'بيانات الدخول غير صحيحة.');
  }
  const profile = docSnap.data() || {};
  const credRef = db.collection('credentials').doc(`${role}_${docSnap.id}`);
  const credSnap = await credRef.get();

  let ok = false;
  // إذا غيّر المستخدم كلمة المرور من التطبيق بعد الترحيل، تتغير passwordHash في وثيقته؛
  // عندها نعيد التحقق بالصيغة القديمة ونحدّث scrypt بدل رفض كلمة المرور الجديدة.
  const currentLegacyHash = String(profile.passwordHash || '');
  const credData = credSnap.exists ? credSnap.data() : null;
  const legacyChangedSinceMigration = Boolean(credData && currentLegacyHash && credData.sourceHash !== currentLegacyHash);
  if (credData && credData.hash && !legacyChangedSinceMigration) {
    ok = verifySecretScrypt(password.trim(), credData.hash);
  } else {
    // ترحيل: نفس سياق الملح المستخدم في التطبيق (المقاول = معرّف الوثيقة، العامل = رقم الهاتف)
    const saltCtx = role === 'contractor' ? docSnap.id : normalizeIraqiPhone(profile.phone || '');
    ok = LegacyCrypto.verifyPassword(password, profile, saltCtx).valid === true;
    if (ok) {
      await credRef.set({
        hash: hashSecretScrypt(password.trim()),
        role,
        accountId: docSnap.id,
        migratedFrom: currentLegacyHash.split('$')[0] || 'legacy',
        sourceHash: currentLegacyHash,
        updatedAt: FieldValue.serverTimestamp()
      });
    }
  }

  await recordAttempt(rateKey, ok);
  await recordAttempt(accountKey, ok);
  if (!ok) throw new HttpsError('unauthenticated', 'بيانات الدخول غير صحيحة.');

  const claims = role === 'contractor'
    ? { role: 'contractor', adminId: docSnap.id }
    : { role: 'worker', workerId: docSnap.id, adminId: String(profile.adminId || '') };
  const uid = uidFor(role, docSnap.id);
  const customToken = await getAuth().createCustomToken(uid, claims);

  await docSnap.ref.set({ authUid: uid, serverAuthAt: FieldValue.serverTimestamp() }, { merge: true });
  return { customToken, uid, claims, accountId: docSnap.id };
});

// ------------------------------------------- 2) Platform admin claim
exports.claimPlatformAdmin = onCall(CALL_OPTS, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'سجّل الدخول أولاً.');
  const proof = String(request.data?.adminProof || '');
  const rateKey = `platform::${request.rawRequest?.ip || 'unknown'}`;
  await assertNotRateLimited(rateKey);
  const authDoc = await db.collection('settings').doc('dashboard_auth').get();
  const verifier = authDoc.exists ? String(authDoc.data().adminProofVerifierHex || '') : '';
  const ok = verifier.length === 64 && proof.length >= 16 &&
    crypto.timingSafeEqual(Buffer.from(sha256(proof)), Buffer.from(verifier.toLowerCase()));
  await recordAttempt(rateKey, ok);
  if (!ok) throw new HttpsError('permission-denied', 'إثبات المدير غير صحيح.');
  await getAuth().setCustomUserClaims(request.auth.uid, { role: 'platform_admin', platformAdmin: true, verifierEpoch: verifier });
  return { ok: true };
});

// ---------------------- 3) Stage B: purge legacy secrets (platform admin)
exports.purgeLegacySecrets = onCall({ ...CALL_OPTS, timeoutSeconds: 540 }, async (request) => {
  if (request.auth?.token?.platformAdmin !== true) throw new HttpsError('permission-denied', 'للمدير العام فقط.');
  const onlyMigrated = request.data?.onlyMigrated !== false;
  let purged = 0;
  for (const [col, role] of [['admins', 'contractor'], ['workers', 'worker']]) {
    let last = null;
    for (;;) {
      let q = db.collection(col).orderBy('__name__').limit(300);
      if (last) q = q.startAfter(last);
      const snap = await q.get();
      if (snap.empty) break;
      const batch = db.batch();
      for (const d of snap.docs) {
        const data = d.data();
        if (!data.passwordHash && !data.password && !data.passwordCipher && !data.loginCode) continue;
        if (onlyMigrated) {
          const cred = await db.collection('credentials').doc(`${role}_${d.id}`).get();
          if (!cred.exists) continue;
        }
        batch.update(d.ref, {
          passwordHash: FieldValue.delete(),
          password: FieldValue.delete(),
          passwordCipher: FieldValue.delete(),
          loginCode: FieldValue.delete()
        });
        purged++;
      }
      await batch.commit();
      last = snap.docs[snap.docs.length - 1];
    }
  }
  return { purged };
});

// ------------------- 4) Cascading contractor delete (platform admin)
exports.deleteContractorCascade = onCall({ ...CALL_OPTS, timeoutSeconds: 540 }, async (request) => {
  if (request.auth?.token?.platformAdmin !== true) throw new HttpsError('permission-denied', 'للمدير العام فقط.');
  const adminId = String(request.data?.adminId || '').trim();
  if (!adminId) throw new HttpsError('invalid-argument', 'adminId مفقود.');

  const deleteCols = ['projects', 'attendance', 'payments', 'expenses', 'advances', 'monthly_snapshots',
    'notifications', 'ratings', 'market_requests', 'job_ads', 'worker_telemetry'];
  for (const colName of deleteCols) {
    for (;;) {
      const snap = await db.collection(colName).where('adminId', '==', adminId).limit(400).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      if (snap.size < 400) break;
    }
  }
  // العمال يرجعون لسوق العمل بدل حذف حساباتهم (مثل سلوك لوحة التحكم)
  for (;;) {
    const ws = await db.collection('workers').where('adminId', '==', adminId).limit(400).get();
    if (ws.empty) break;
    const batch = db.batch();
    ws.docs.forEach((d) => batch.update(d.ref, { adminId: '', isAvailable: true }));
    await batch.commit();
    if (ws.size < 400) break;
  }
  await db.collection('credentials').doc(`contractor_${adminId}`).delete().catch(() => {});
  await db.collection('admins').doc(adminId).delete();
  return { deleted: true, adminId };
});

// ----------------------------- 5) Private FCM push (platform admin only)
// v1.0.48: was open to any contractor/worker with a free-text title/body to ANY device token
// (a phishing/spam channel). The app does not use FCM yet, so it is restricted to the platform admin.
exports.sendPrivatePushAlert = onCall(CALL_OPTS, async (request) => {
  if (request.auth?.token?.platformAdmin !== true) {
    throw new HttpsError('permission-denied', 'للمدير العام فقط.');
  }
  const { targetToken, title, body } = request.data || {};
  if (!targetToken || !title) throw new HttpsError('invalid-argument', 'بيانات ناقصة.');
  const messageId = await getMessaging().send({
    token: String(targetToken),
    notification: { title: String(title).slice(0, 120), body: String(body || '').slice(0, 240) },
    android: { priority: 'high' }
  });
  return { ok: true, messageId };
});
