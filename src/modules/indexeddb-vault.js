/**
 * Module 04: Al-Osta Differential IndexedDB Vault, Sync Queue State Tracker & Financial Audit Logger
 * Solves: 5MB localStorage ceiling, full-DB JSON.stringify jank on every write, silent cloud drops, and audit trail.
 * Stores each Firestore collection under its own IndexedDB record key (`col_<name>`) so mutations persist O(1) per dirty collection.
 */
(function (global) {
    'use strict';

    const DB_NAME = 'alosta_vault_db_v1';
    const STORE_NAME = 'kv_store';
    const LEGACY_RECORD_KEY = 'smart_db_snapshot';
    const COL_INDEX_KEY = 'smart_db_col_index_v2';
    const COL_PREFIX = 'col_v2_';
    const MEDIA_BLOB_PREFIX = 'media_v2_';
    const PENDING_QUEUE_KEY = 'smart_db_pending_ops';
    const DEAD_LETTER_KEY = 'smart_db_dead_letter_ops';

    let idbPromise = null;
    const syncState = {
        status: 'synced', // 'synced' | 'syncing' | 'offline' | 'pending'
        pendingCount: 0,
        deadLetterCount: 0,
        lastSyncedAt: Date.now(),
        lastError: ''
    };

    const emitSyncState = () => {
        try {
            if (typeof global.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                global.dispatchEvent(new CustomEvent('alosta-sync-state', { detail: { ...syncState } }));
            }
        } catch (e) {}
    };

    const isFirestoreDeleteSentinel = (v) => {
        if (!v || typeof v !== 'object') return false;
        if (v.__smartOp === 'DELETE_FIELD') return true;
        if (v.constructor && /DeleteField/i.test(String(v.constructor.name || ''))) return true;
        try {
            if (typeof v.isEqual === 'function' && global.firebase && global.firebase.firestore && global.firebase.firestore.FieldValue && typeof global.firebase.firestore.FieldValue.delete === 'function') {
                return v.isEqual(global.firebase.firestore.FieldValue.delete());
            }
        } catch (e) {}
        return false;
    };

    /**
     * Converts a mutation payload containing Firestore FieldValue sentinels into a pure structured-cloneable object
     * safe for IndexedDB persistence across offline reloads.
     */
    const serializePendingPatch = (val) => {
        if (val === undefined) return undefined;
        if (val === null || typeof val !== 'object') return val;
        if (isFirestoreDeleteSentinel(val)) return { __smartOp: 'DELETE_FIELD' };
        if (val.__smartOp === 'ARRAY_REMOVE') return { __smartOp: 'ARRAY_REMOVE', val: val.val };
        if (Array.isArray(val)) {
            return val.map((item) => serializePendingPatch(item)).filter((item) => item !== undefined);
        }
        if (val instanceof Date) return val.toISOString();
        const proto = Object.getPrototypeOf(val);
        const isPlain = proto === null || proto === Object.prototype || (proto.constructor && proto.constructor.name === 'Object');
        if (!isPlain) {
            return String(val);
        }
        const out = {};
        Object.keys(val).forEach((k) => {
            const clean = serializePendingPatch(val[k]);
            if (clean !== undefined) out[k] = clean;
        });
        return out;
    };

    const mergeSerializedData = (baseObj, patchObj) => {
        const out = { ...(baseObj && typeof baseObj === 'object' ? baseObj : {}) };
        Object.keys(patchObj || {}).forEach((k) => {
            const v = patchObj[k];
            if (v === undefined) return;
            if (v && typeof v === 'object' && v.__smartOp) {
                out[k] = v;
            } else if (
                v && typeof v === 'object' && !Array.isArray(v) &&
                out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) && !out[k].__smartOp
            ) {
                out[k] = mergeSerializedData(out[k], v);
            } else {
                out[k] = v;
            }
        });
        return out;
    };

    /**
     * Coalesces offline operations targeting the same `(colName, id)` so rapid edits merge cleanly
     * without duplicating slots or evicting unrelated financial records from the pending queue.
     */
    const coalescePendingOps = (existingOps, incomingOp, maxOps = 500) => {
        const list = Array.isArray(existingOps) ? existingOps.slice() : [];
        if (!incomingOp || !incomingOp.colName || !incomingOp.id) return list.slice(-maxOps);

        const colName = String(incomingOp.colName);
        const id = String(incomingOp.id);
        const cleanOp = {
            type: incomingOp.type || 'set',
            colName,
            id,
            merge: Boolean(incomingOp.merge),
            data: incomingOp.type === 'delete' ? null : serializePendingPatch(incomingOp.data || {}),
            queuedAt: Number(incomingOp.queuedAt) || Date.now(),
            attempts: Number(incomingOp.attempts) || 0
        };

        const idx = list.findIndex((op) => op && op.colName === colName && op.id === id);
        if (idx === -1) {
            list.push(cleanOp);
            return list.length > maxOps ? list.slice(-maxOps) : list;
        }

        const prev = list[idx];
        if (cleanOp.type === 'delete') {
            list.splice(idx, 1);
            list.push(cleanOp);
        } else if (cleanOp.type === 'set' && !cleanOp.merge) {
            list[idx] = cleanOp;
        } else if (prev.type === 'delete') {
            list[idx] = { ...cleanOp, type: 'set', merge: true };
        } else {
            // Merge update or set(merge: true) into prior pending set/update
            list[idx] = {
                ...prev,
                type: prev.type === 'set' ? 'set' : cleanOp.type,
                merge: prev.type === 'set' ? prev.merge : true,
                data: mergeSerializedData(prev.data, cleanOp.data),
                queuedAt: cleanOp.queuedAt,
                attempts: 0
            };
        }
        return list.length > maxOps ? list.slice(-maxOps) : list;
    };

    const classifySyncError = (err) => {
        const code = String((err && err.code) || '').toLowerCase();
        const msg = String((err && err.message) || '');
        if (code === 'not-found' || /no document to update/i.test(msg)) {
            return 'not_found';
        }
        if (
            code === 'permission-denied' ||
            code === 'invalid-argument' ||
            code === 'out-of-range' ||
            code === 'data-loss' ||
            /missing or insufficient permissions/i.test(msg)
        ) {
            return 'permanent';
        }
        return 'transient';
    };

    const openDb = () => {
        if (idbPromise) return idbPromise;
        if (typeof global.indexedDB === 'undefined') {
            return Promise.resolve(null);
        }
        idbPromise = new Promise((resolve) => {
            try {
                const req = global.indexedDB.open(DB_NAME, 1);
                req.onupgradeneeded = (ev) => {
                    try {
                        const db = ev.target.result;
                        if (!db.objectStoreNames.contains(STORE_NAME)) {
                            db.createObjectStore(STORE_NAME);
                        }
                    } catch (e) {}
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch (e) {
                resolve(null);
            }
        });
        return idbPromise;
    };

    const idbGet = async (key) => {
        const db = await openDb();
        if (!db) return null;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const req = tx.objectStore(STORE_NAME).get(key);
                req.onsuccess = () => resolve(req.result !== undefined ? req.result : null);
                req.onerror = () => resolve(null);
            } catch (e) {
                resolve(null);
            }
        });
    };

    const idbSet = async (key, value) => {
        const db = await openDb();
        if (!db) return false;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).put(value, key);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
            } catch (e) {
                resolve(false);
            }
        });
    };

    /**
     * Differential per-collection write: persists ONLY modified collections in a single IndexedDB transaction.
     * Avoids serializing & rewriting megabytes of unchanged collections on every tick.
     */
    const saveCollectionsAsync = async (dirtyCollectionsMap, allKnownColNames = null) => {
        const db = await openDb();
        if (!db || !dirtyCollectionsMap || typeof dirtyCollectionsMap !== 'object') return false;
        const dirtyKeys = Object.keys(dirtyCollectionsMap);
        if (dirtyKeys.length === 0) return true;
        try {
            let colIndex = await idbGet(COL_INDEX_KEY);
            const colSet = new Set(Array.isArray(colIndex) ? colIndex : []);
            if (Array.isArray(allKnownColNames)) {
                allKnownColNames.forEach(c => colSet.add(c));
            }
            dirtyKeys.forEach(c => colSet.add(c));
            const nextIndex = Array.from(colSet);

            return await new Promise((resolve) => {
                try {
                    const tx = db.transaction(STORE_NAME, 'readwrite');
                    const objStore = tx.objectStore(STORE_NAME);
                    dirtyKeys.forEach((colName) => {
                        objStore.put(dirtyCollectionsMap[colName] || {}, COL_PREFIX + colName);
                    });
                    objStore.put(nextIndex, COL_INDEX_KEY);
                    tx.oncomplete = () => resolve(true);
                    tx.onerror = () => resolve(false);
                } catch (e) {
                    resolve(false);
                }
            });
        } catch (e) {
            return false;
        }
    };

    /**
     * Hydrates all per-collection records from IndexedDB (with automatic fallback to legacy monolithic snapshot).
     */
    const loadSnapshotAsync = async () => {
        try {
            const colIndex = await idbGet(COL_INDEX_KEY);
            if (Array.isArray(colIndex) && colIndex.length > 0) {
                const db = await openDb();
                if (!db) return null;
                const hydrated = {};
                await Promise.all(colIndex.map(async (colName) => {
                    const data = await idbGet(COL_PREFIX + colName);
                    if (data && typeof data === 'object') {
                        hydrated[colName] = data;
                    }
                }));
                if (Object.keys(hydrated).length > 0) {
                    return hydrated;
                }
            }
            // Fallback to legacy single-blob snapshot if user upgrades from v1.0.16
            const val = await idbGet(LEGACY_RECORD_KEY);
            if (val && typeof val === 'object') {
                // Migrate lazily to per-collection keys in background
                saveCollectionsAsync(val, Object.keys(val)).catch(() => {});
                return val;
            }
            if (typeof val === 'string' && val.startsWith('{')) {
                const parsed = JSON.parse(val);
                saveCollectionsAsync(parsed, Object.keys(parsed)).catch(() => {});
                return parsed;
            }
            return null;
        } catch (e) {
            return null;
        }
    };

    // v1.0.47: remove every cached collection (called on logout)
    const clearSnapshotAsync = async () => {
        const db = await openDb();
        if (!db) return false;
        try {
            const colIndex = await idbGet(COL_INDEX_KEY);
            const names = Array.isArray(colIndex) ? colIndex : [];
            return await new Promise((resolve) => {
                try {
                    const tx = db.transaction(STORE_NAME, 'readwrite');
                    const objStore = tx.objectStore(STORE_NAME);
                    names.forEach((c) => objStore.delete(COL_PREFIX + c));
                    objStore.delete(COL_INDEX_KEY);
                    objStore.delete(LEGACY_RECORD_KEY);
                    tx.oncomplete = () => resolve(true);
                    tx.onerror = () => resolve(false);
                } catch (e) {
                    resolve(false);
                }
            });
        } catch (e) {
            return false;
        }
    };

    const saveSnapshotAsync = async (storeObj) => {
        if (!storeObj || typeof storeObj !== 'object') return false;
        return await saveCollectionsAsync(storeObj, Object.keys(storeObj));
    };

    // Dedicated IndexedDB cache for decoupled media blobs (`blob://media_...`)
    const getMediaBlobAsync = async (blobId) => {
        if (!blobId) return null;
        const val = await idbGet(MEDIA_BLOB_PREFIX + blobId);
        return typeof val === 'string' && val.length > 0 ? val : null;
    };

    const saveMediaBlobAsync = async (blobId, dataUrl) => {
        if (!blobId || !dataUrl) return false;
        return await idbSet(MEDIA_BLOB_PREFIX + blobId, String(dataUrl));
    };

    const loadPendingOpsAsync = async () => {
        try {
            const ops = await idbGet(PENDING_QUEUE_KEY);
            const list = Array.isArray(ops) ? ops : [];
            syncState.pendingCount = list.length;
            return list;
        } catch (e) {
            return [];
        }
    };

    const savePendingOpsAsync = async (ops) => {
        try {
            const safeOps = Array.isArray(ops) ? ops.slice(-500) : [];
            syncState.pendingCount = safeOps.length;
            syncState.status = safeOps.length > 0
                ? (global.navigator && global.navigator.onLine === false ? 'offline' : 'pending')
                : 'synced';
            emitSyncState();
            return await idbSet(PENDING_QUEUE_KEY, safeOps);
        } catch (e) {
            return false;
        }
    };

    const loadDeadLetterOpsAsync = async () => {
        try {
            const ops = await idbGet(DEAD_LETTER_KEY);
            const list = Array.isArray(ops) ? ops : [];
            syncState.deadLetterCount = list.length;
            return list;
        } catch (e) {
            return [];
        }
    };

    const saveDeadLetterOpsAsync = async (ops) => {
        try {
            const safeOps = Array.isArray(ops) ? ops.slice(-50) : [];
            syncState.deadLetterCount = safeOps.length;
            emitSyncState();
            return await idbSet(DEAD_LETTER_KEY, safeOps);
        } catch (e) {
            return false;
        }
    };

    const updateSyncStatus = (patch) => {
        Object.assign(syncState, patch || {});
        if (syncState.status === 'synced') {
            syncState.lastSyncedAt = Date.now();
            syncState.lastError = '';
        }
        emitSyncState();
    };

    const getSyncStatus = () => ({ ...syncState });

    const logAuditEvent = async (db, adminId, action, targetCollection, targetId, summary = {}) => {
        if (!db || !adminId || !action) return;
        try {
            await db.collection('audit_logs').add({
                adminId: String(adminId),
                action: String(action).slice(0, 64),
                targetCollection: String(targetCollection || '').slice(0, 48),
                targetId: String(targetId || '').slice(0, 128),
                summary: typeof summary === 'object' && summary !== null ? summary : { note: String(summary || '') },
                timestamp: Date.now(),
                date: new Date().toISOString().slice(0, 10)
            });
        } catch (e) {}
    };

    global.AlOstaIndexedVault = Object.freeze({
        loadSnapshotAsync,
        saveSnapshotAsync,
        clearSnapshotAsync,
        saveCollectionsAsync,
        getMediaBlobAsync,
        saveMediaBlobAsync,
        loadPendingOpsAsync,
        savePendingOpsAsync,
        loadDeadLetterOpsAsync,
        saveDeadLetterOpsAsync,
        serializePendingPatch,
        coalescePendingOps,
        classifySyncError,
        updateSyncStatus,
        getSyncStatus
    });

    global.AlOstaAuditLogger = Object.freeze({
        logEvent: logAuditEvent
    });
})(typeof window !== 'undefined' ? window : globalThis);
