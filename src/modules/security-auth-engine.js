/**
 * Module 01: Al-Osta Enterprise Security, Auth UID Session Binding, Brute-Force Guard & Shared Config Bus
 * Solves: Client-side session tampering, refresh-bypass on login lockouts, duplicate app_config listeners.
 */
(function (global) {
    'use strict';

    const LOCKOUT_STORAGE_KEY = 'alosta_sec_lockout_v2';
    const DEVICE_FP_KEY = 'alosta_sec_dev_fp_v2';

    const getDeviceFingerprint = () => {
        try {
            let fp = localStorage.getItem(DEVICE_FP_KEY);
            if (!fp) {
                const raw = [
                    navigator.userAgent || '',
                    navigator.language || '',
                    (global.screen ? (global.screen.width + 'x' + global.screen.height) : '0x0'),
                    Date.now().toString(36),
                    Math.random().toString(36).substring(2, 10)
                ].join('|');
                fp = 'fp_' + btoa(unescape(encodeURIComponent(raw))).replace(/[^A-Za-z0-9]/g, '').slice(0, 28);
                localStorage.setItem(DEVICE_FP_KEY, fp);
            }
            return fp;
        } catch (e) {
            return 'fp_fallback_device';
        }
    };

    const waitForInitialAuthUser = (auth, timeoutMs = 2500) => {
        if (auth.currentUser) return Promise.resolve(auth.currentUser);
        if (typeof auth.onAuthStateChanged !== 'function') return Promise.resolve(null);
        return new Promise((resolve) => {
            let settled = false;
            let unsub = () => {};
            const done = (u) => {
                if (settled) return;
                settled = true;
                try { unsub(); } catch (e) {}
                clearTimeout(timer);
                resolve(u || null);
            };
            const timer = setTimeout(() => done(auth.currentUser || null), timeoutMs);
            try {
                unsub = auth.onAuthStateChanged((u) => done(u));
            } catch (e) {
                done(auth.currentUser || null);
            }
        });
    };

    const ensureFirebaseAuthUid = async () => {
        try {
            if (!global.firebase || !global.firebase.auth) return null;
            const auth = global.firebase.auth();
            const existing = await waitForInitialAuthUser(auth);
            if (existing && existing.uid) {
                return existing.uid;
            }
            const cred = await auth.signInAnonymously();
            return cred && cred.user ? cred.user.uid : null;
        } catch (e) {
            return null;
        }
    };

    const getLockoutState = () => {
        try {
            const raw = localStorage.getItem(LOCKOUT_STORAGE_KEY);
            if (!raw) return { count: 0, lockUntil: 0 };
            const parsed = JSON.parse(raw);
            return {
                count: Number(parsed.count) || 0,
                lockUntil: Number(parsed.lockUntil) || 0
            };
        } catch (e) {
            return { count: 0, lockUntil: 0 };
        }
    };

    const recordFailedLoginAttempt = () => {
        const cur = getLockoutState();
        const nextCount = cur.count + 1;
        // Exponential backoff after 5 attempts: 20s, 40s, 80s, max 300s
        let lockUntil = cur.lockUntil;
        if (nextCount >= 5) {
            const penaltySec = Math.min(300, 20 * Math.pow(2, nextCount - 5));
            lockUntil = Date.now() + penaltySec * 1000;
        }
        const nextState = { count: nextCount, lockUntil };
        try {
            localStorage.setItem(LOCKOUT_STORAGE_KEY, JSON.stringify(nextState));
        } catch (e) {}
        return nextState;
    };

    const resetLoginAttempts = () => {
        try {
            localStorage.removeItem(LOCKOUT_STORAGE_KEY);
        } catch (e) {}
        return { count: 0, lockUntil: 0 };
    };

    const bindSessionToAuthUid = async (db, roleType, accountId) => {
        try {
            const fp = getDeviceFingerprint();
            if (!accountId || !global.firebase || !global.firebase.auth) return { uid: null, fp };
            const auth = global.firebase.auth();
            const user = await waitForInitialAuthUser(auth, 3500);
            // Never overwrite or queue a partial skeleton doc in SmartDB before a real non-anonymous user is active
            if (!user || !user.uid || user.isAnonymous) return { uid: user ? user.uid : null, fp };
            const col = roleType === 'admin' ? 'admins' : roleType === 'worker' ? 'workers' : null;
            if (col && typeof global.firebase.firestore === 'function' && (!global.navigator || global.navigator.onLine !== false)) {
                try {
                    await global.firebase.firestore().collection(col).doc(String(accountId)).update({
                        boundAuthUid: user.uid,
                        boundDeviceFp: fp,
                        lastSecureLoginAt: new Date().toISOString()
                    });
                } catch (e) {}
            }
            return { uid: user.uid, fp };
        } catch (e) {
            return { uid: null, fp: getDeviceFingerprint() };
        }
    };

    /**
     * Singleton AppConfig Bus: shares ONE Firestore listener for `settings/app_config`
     * across AdminApp, UpdateChecker, and StoreOwnerPortal (cuts config reads by ~66%).
     */
    const createAppConfigBus = () => {
        let activeDb = null;
        let activeUnsub = null;
        let latestConfig = null;
        const listeners = new Set();

        const notifyAll = () => {
            if (!latestConfig) return;
            const snapshot = { ...latestConfig };
            listeners.forEach((cb) => {
                try { cb(snapshot); } catch (e) {}
            });
        };

        const subscribe = (db, cb) => {
            if (typeof cb !== 'function') return () => {};
            listeners.add(cb);
            if (latestConfig) {
                try { cb({ ...latestConfig }); } catch (e) {}
            }
            if (db && (!activeUnsub || activeDb !== db)) {
                if (activeUnsub) {
                    try { activeUnsub(); } catch (e) {}
                }
                activeDb = db;
                try {
                    activeUnsub = db.collection('settings').doc('app_config').onSnapshot((docSnap) => {
                        if (docSnap && docSnap.exists) {
                            latestConfig = { ...(docSnap.data() || {}) };
                            notifyAll();
                        }
                    });
                } catch (e) {
                    activeUnsub = null;
                }
            }
            return () => {
                listeners.delete(cb);
                if (listeners.size === 0 && activeUnsub) {
                    try { activeUnsub(); } catch (e) {}
                    activeUnsub = null;
                    activeDb = null;
                }
            };
        };

        const getLatest = () => (latestConfig ? { ...latestConfig } : null);

        return Object.freeze({ subscribe, getLatest });
    };

    global.AlOstaSecurityGuard = Object.freeze({
        getDeviceFingerprint,
        ensureFirebaseAuthUid,
        getLockoutState,
        recordFailedLoginAttempt,
        resetLoginAttempts,
        bindSessionToAuthUid
    });

    global.AlOstaAppConfigBus = createAppConfigBus();
})(typeof window !== 'undefined' ? window : globalThis);
