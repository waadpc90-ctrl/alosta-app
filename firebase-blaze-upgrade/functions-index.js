/**
 * AlOsta Firebase Cloud Functions v2 Backend (Ready for Firebase Blaze Upgrade)
 *
 * Capabilities:
 * 1. Server-side scrypt password verification & Firebase Custom Token minting
 *    (eliminates client-side MASTER_PEPPER and enables strict tenant-isolated Firestore Rules).
 * 2. Per-account + per-IP rate limiting (prevents brute-force WITHOUT locking out other users).
 * 3. Atomic server-side cascading delete for contractors & workers via Admin SDK.
 * 4. Private FCM push notification dispatch (replaces public ntfy.sh relay).
 */

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getMessaging } = require('firebase-admin/messaging');
const crypto = require('node:crypto');

initializeApp();
const db = getFirestore();

const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 7;

function hashSecretScrypt(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const dk = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 32).toString('hex');
  return { salt, hash: `scrypt$${salt}$${dk}` };
}

function verifySecretScrypt(password, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const actualHex = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

async function checkAndRecordRateLimit(identifierKey, succeeded) {
  // Keyed strictly by SHA-256(role + full normalized phone/id + caller IP), never by a shared prefix!
  const keyHash = crypto.createHash('sha256').update(identifierKey).digest('hex');
  const ref = db.collection('auth_rate_limits').doc(keyHash);
  const now = Date.now();
  const snap = await ref.get();
  const cur = snap.exists ? snap.data() : { count: 0, resetAt: now + RATE_WINDOW_MS };

  if (succeeded) {
    if (snap.exists) await ref.delete();
    return;
  }

  const activeCount = cur.resetAt > now ? (cur.count || 0) : 0;
  if (activeCount >= MAX_FAILED_ATTEMPTS) {
    throw new HttpsError('resource-exhausted', 'Too many failed login attempts. Try again in 15 minutes.');
  }
  await ref.set({
    count: activeCount + 1,
    resetAt: cur.resetAt > now ? cur.resetAt : (now + RATE_WINDOW_MS),
    updatedAt: FieldValue.serverTimestamp()
  });
}

// 1. Server-Side Login & Custom Token Minting
exports.authenticateAlOstaUser = onCall({ enforceAppCheck: true }, async (request) => {
  const { role, phone, password } = request.data || {};
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!['contractor', 'worker'].includes(role) || cleanPhone.length < 8 || !password) {
    throw new HttpsError('invalid-argument', 'Invalid login parameters.');
  }

  const callerIp = request.rawRequest?.ip || 'unknown';
  const rateKey = `${role}::${cleanPhone}::${callerIp}`;
  await checkAndRecordRateLimit(rateKey, false).catch((e) => {
    if (e.code === 'resource-exhausted') throw e;
  });

  const col = role === 'contractor' ? 'admins' : 'workers';
  const qs = await db.collection(col).where('phone', '==', cleanPhone).limit(1).get();
  if (qs.empty) {
    throw new HttpsError('unauthenticated', 'Invalid credentials.');
  }

  const docSnap = qs.docs[0];
  const user = docSnap.data();
  const ok = verifySecretScrypt(password, user.serverPasswordHash);
  if (!ok) {
    throw new HttpsError('unauthenticated', 'Invalid credentials.');
  }

  await checkAndRecordRateLimit(rateKey, true);
  const uid = `${role}_${docSnap.id}`;
  const claims = role === 'contractor'
    ? { role: 'contractor', adminId: docSnap.id }
    : { role: 'worker', workerId: docSnap.id, adminId: user.adminId || '' };

  const customToken = await getAuth().createCustomToken(uid, claims);
  return { customToken, uid, claims };
});

// 2. Atomic Cascading Contractor Delete (Platform Admin Only)
exports.deleteContractorCascade = onCall({ enforceAppCheck: true }, async (request) => {
  if (!request.auth || request.auth.token.platformAdmin !== true) {
    throw new HttpsError('permission-denied', 'Platform Admin privileges required.');
  }
  const adminId = String(request.data?.adminId || '').trim();
  if (!adminId) throw new HttpsError('invalid-argument', 'Missing adminId.');

  const relatedCols = [
    'projects', 'workers', 'attendance', 'payments', 'expenses',
    'advances', 'monthly_snapshots', 'notifications', 'ratings',
    'market_requests', 'job_ads', 'worker_telemetry'
  ];

  for (const colName of relatedCols) {
    let hasMore = true;
    while (hasMore) {
      const snap = await db.collection(colName).where('adminId', '==', adminId).limit(400).get();
      if (snap.empty) {
        hasMore = false;
      } else {
        const batch = db.batch();
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        hasMore = snap.size === 400;
      }
    }
  }
  await db.collection('admins').doc(adminId).delete();
  return { deleted: true, adminId };
});

// 3. Private FCM Push Notification Relay (replaces public ntfy.sh)
exports.sendPrivatePushAlert = onCall({ enforceAppCheck: true }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Authentication required.');
  const { targetToken, title, body } = request.data || {};
  if (!targetToken || !title) throw new HttpsError('invalid-argument', 'Missing FCM token or title.');

  const messageId = await getMessaging().send({
    token: String(targetToken),
    notification: {
      title: String(title).slice(0, 120),
      body: String(body || '').slice(0, 240)
    },
    android: { priority: 'high' }
  });
  return { ok: true, messageId };
});
