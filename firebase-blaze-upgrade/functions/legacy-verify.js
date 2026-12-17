/* AUTO-GENERATED from src/app-source.jsx (AlOstaCrypto) by scripts/gen-legacy-verify.js.
 * Server-side copy of the legacy client password verifiers, used ONLY to migrate
 * existing accounts to server-side scrypt credentials. Do not edit by hand. */
'use strict';
const window = {};
const firebase = undefined;
const localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
        const AlOstaCrypto = (() => {
            const MASTER_PEPPER = 'ALOSTA_WAAD_2026_E2EE_PEPPER_V2_9F8A7B6C5D4E3F2A1B';
            const ENCRYPTED_MASK = '🔒 [ENCRYPTED-SHA256]';

            const utf8ToBytes = (str) => {
                const s = unescape(encodeURIComponent(String(str || '')));
                const arr = new Uint8Array(s.length);
                for (let i = 0; i < s.length; i++) arr[i] = s.charCodeAt(i);
                return arr;
            };

            const bytesToUtf8 = (bytes) => {
                let s = '';
                for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
                try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
            };

            const bytesToHex = (bytes) => {
                let hex = '';
                for (let i = 0; i < bytes.length; i++) {
                    hex += (bytes[i] >>> 4).toString(16) + (bytes[i] & 0x0f).toString(16);
                }
                return hex;
            };

            const hexToBytes = (hex) => {
                const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
                const out = new Uint8Array(Math.floor(clean.length / 2));
                for (let i = 0; i < out.length; i++) {
                    out[i] = parseInt(clean.substr(i * 2, 2), 16);
                }
                return out;
            };

            const K = new Uint32Array([
                0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
                0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
                0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
                0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
                0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
                0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
                0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
                0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
            ]);

            const rotr = (n, x) => (x >>> n) | (x << (32 - n));

            const sha256Bytes = (msgBytes) => {
                const l = msgBytes.length;
                const bitLenHi = Math.floor((l * 8) / 0x100000000);
                const bitLenLo = (l * 8) >>> 0;
                const padLen = ((l + 9 + 63) & ~63);
                const padded = new Uint8Array(padLen);
                padded.set(msgBytes);
                padded[l] = 0x80;
                const dv = new DataView(padded.buffer);
                dv.setUint32(padLen - 8, bitLenHi, false);
                dv.setUint32(padLen - 4, bitLenLo, false);

                let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
                let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
                const W = new Uint32Array(64);

                for (let offset = 0; offset < padLen; offset += 64) {
                    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(offset + i * 4, false);
                    for (let i = 16; i < 64; i++) {
                        const s0 = rotr(7, W[i - 15]) ^ rotr(18, W[i - 15]) ^ (W[i - 15] >>> 3);
                        const s1 = rotr(17, W[i - 2]) ^ rotr(19, W[i - 2]) ^ (W[i - 2] >>> 10);
                        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
                    }
                    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
                    for (let i = 0; i < 64; i++) {
                        const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
                        const ch = (e & f) ^ (~e & g);
                        const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
                        const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
                        const maj = (a & b) ^ (a & c) ^ (b & c);
                        const temp2 = (S0 + maj) >>> 0;
                        h = g; g = f; f = e; e = (d + temp1) >>> 0;
                        d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
                    }
                    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
                    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
                }

                const out = new Uint8Array(32);
                const outDv = new DataView(out.buffer);
                outDv.setUint32(0, h0, false); outDv.setUint32(4, h1, false);
                outDv.setUint32(8, h2, false); outDv.setUint32(12, h3, false);
                outDv.setUint32(16, h4, false); outDv.setUint32(20, h5, false);
                outDv.setUint32(24, h6, false); outDv.setUint32(28, h7, false);
                return out;
            };

            const sha256Hex = (str) => bytesToHex(sha256Bytes(utf8ToBytes(str)));

            const hmacSha256Bytes = (keyBytes, msgBytes) => {
                let k = keyBytes;
                if (k.length > 64) k = sha256Bytes(k);
                const ipad = new Uint8Array(64);
                const opad = new Uint8Array(64);
                for (let i = 0; i < 64; i++) {
                    const b = i < k.length ? k[i] : 0;
                    ipad[i] = b ^ 0x36;
                    opad[i] = b ^ 0x5c;
                }
                const inner = new Uint8Array(64 + msgBytes.length);
                inner.set(ipad);
                inner.set(msgBytes, 64);
                const innerHash = sha256Bytes(inner);
                const outer = new Uint8Array(64 + 32);
                outer.set(opad);
                outer.set(innerHash, 64);
                return sha256Bytes(outer);
            };

            const hmacSha256Hex = (keyStr, msgStr) =>
                bytesToHex(hmacSha256Bytes(utf8ToBytes(keyStr), utf8ToBytes(msgStr)));

            const constantTimeEqual = (a, b) => {
                const sa = String(a || '');
                const sb = String(b || '');
                if (sa.length !== sb.length) return false;
                let diff = 0;
                for (let i = 0; i < sa.length; i++) {
                    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
                }
                return diff === 0;
            };

            const generateRandomSaltHex = (byteLen = 16) => {
                const bytes = new Uint8Array(byteLen);
                if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
                    crypto.getRandomValues(bytes);
                } else {
                    for (let i = 0; i < byteLen; i++) bytes[i] = Math.floor(Math.random() * 256);
                }
                return bytesToHex(bytes);
            };

            // V3 One-Way Salted Key Derivation (unique 128-bit random salt per password, 2048 HMAC-SHA256 rounds, ZERO hardcoded pepper)
            const hashPasswordV3 = (rawPassword, existingSaltHex = '', iterations = 2048) => {
                const pwd = String(rawPassword || '').trim();
                const saltHex = (existingSaltHex && /^[0-9a-fA-F]{16,64}$/.test(existingSaltHex))
                    ? existingSaltHex.toLowerCase()
                    : generateRandomSaltHex(16);
                const rounds = Math.max(512, Math.min(8192, parseInt(iterations, 10) || 2048));
                const keyBytes = utf8ToBytes(`alosta_v3::${saltHex}`);
                let state = utf8ToBytes(`${pwd}::${saltHex}`);
                for (let r = 0; r < rounds; r++) {
                    state = hmacSha256Bytes(keyBytes, state);
                }
                return `v3$pbkdf2-sha256$${saltHex}$${rounds}$${bytesToHex(state)}`;
            };

            // Legacy V2 verifier only (retained strictly to migrate existing accounts transparently on next login)
            const hashPassword = (rawPassword, saltContext = '') => {
                const pwd = String(rawPassword || '').trim();
                const normSalt = String(saltContext || 'default').trim().toLowerCase();
                const saltHex = sha256Hex(`salt::${MASTER_PEPPER}::${normSalt}`).substring(0, 24);
                const keyBytes = utf8ToBytes(`${MASTER_PEPPER}::${saltHex}::${normSalt}`);
                let state = utf8ToBytes(`${pwd}::${saltHex}`);
                for (let r = 0; r < 128; r++) {
                    state = hmacSha256Bytes(keyBytes, state);
                }
                return `v2$sha256$${saltHex}$${bytesToHex(state)}`;
            };

            const encryptSecret = (plainText, contextKey = '') => {
                const text = String(plainText || '');
                if (!text || text.startsWith('enc2$')) return text;
                const normCtx = String(contextKey || 'global').trim().toLowerCase();
                const ivSeed = `${Date.now()}_${Math.random()}_${text.length}`;
                const ivHex = sha256Hex(ivSeed).substring(0, 24);
                const plainBytes = utf8ToBytes(text);
                const cipherBytes = new Uint8Array(plainBytes.length);
                const encKeyStr = `enc::${MASTER_PEPPER}::${normCtx}`;

                for (let offset = 0; offset < plainBytes.length; offset += 32) {
                    const blockIdx = Math.floor(offset / 32);
                    const keystream = hmacSha256Bytes(utf8ToBytes(encKeyStr), utf8ToBytes(`${ivHex}::${blockIdx}`));
                    const chunkLen = Math.min(32, plainBytes.length - offset);
                    for (let j = 0; j < chunkLen; j++) {
                        cipherBytes[offset + j] = plainBytes[offset + j] ^ keystream[j];
                    }
                }
                const cipherHex = bytesToHex(cipherBytes);
                const macHex = hmacSha256Hex(`mac::${MASTER_PEPPER}::${normCtx}`, `${ivHex}$${cipherHex}`).substring(0, 32);
                return `enc2$${ivHex}$${cipherHex}$${macHex}`;
            };

            const decryptSecret = (cipherEnvelope, contextKey = '') => {
                const env = String(cipherEnvelope || '');
                if (!env.startsWith('enc2$')) return env;
                const parts = env.split('$');
                if (parts.length !== 4) return '';
                const [, ivHex, cipherHex, macHex] = parts;
                const normCtx = String(contextKey || 'global').trim().toLowerCase();
                const expectedMac = hmacSha256Hex(`mac::${MASTER_PEPPER}::${normCtx}`, `${ivHex}$${cipherHex}`).substring(0, 32);
                if (!constantTimeEqual(macHex, expectedMac)) return '';

                const cipherBytes = hexToBytes(cipherHex);
                const plainBytes = new Uint8Array(cipherBytes.length);
                const encKeyStr = `enc::${MASTER_PEPPER}::${normCtx}`;

                for (let offset = 0; offset < cipherBytes.length; offset += 32) {
                    const blockIdx = Math.floor(offset / 32);
                    const keystream = hmacSha256Bytes(utf8ToBytes(encKeyStr), utf8ToBytes(`${ivHex}::${blockIdx}`));
                    const chunkLen = Math.min(32, cipherBytes.length - offset);
                    for (let j = 0; j < chunkLen; j++) {
                        plainBytes[offset + j] = cipherBytes[offset + j] ^ keystream[j];
                    }
                }
                return bytesToUtf8(plainBytes);
            };

            const buildProtectedCredentials = (rawPassword, saltContext = '', forUpdate = false) => {
                const clean = String(rawPassword || '').trim();
                const creds = {
                    passwordHash: hashPasswordV3(clean),
                    password: ENCRYPTED_MASK,
                    securityVersion: 3,
                    securityUpdatedAt: new Date().toISOString()
                };
                if (forUpdate) {
                    if (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue && firebase.firestore.FieldValue.delete) {
                        creds.passwordCipher = firebase.firestore.FieldValue.delete();
                    } else {
                        creds.passwordCipher = '';
                    }
                }
                return creds;
            };

            // Backward-compatibility verifier for legacy Dashboard v3 hashes (`v3$pbkdf2-sha256$<iterations>$<saltHex>$<dkHex>`)
            const computeLegacyDashboardPbkdf2Hex = (passwordStr, saltHex, iterations = 2500) => {
                const rounds = Math.max(500, Math.min(10000, parseInt(iterations, 10) || 2500));
                const pwdBytes = utf8ToBytes(`${passwordStr}::${MASTER_PEPPER}`);
                const saltBytes = utf8ToBytes(saltHex);
                const saltWithBlock = new Uint8Array(saltBytes.length + 4);
                saltWithBlock.set(saltBytes);
                saltWithBlock[saltBytes.length + 3] = 1;
                let u = hmacSha256Bytes(pwdBytes, saltWithBlock);
                const t = new Uint8Array(u);
                for (let i = 1; i < rounds; i++) {
                    u = hmacSha256Bytes(pwdBytes, u);
                    for (let j = 0; j < 32; j++) t[j] ^= u[j];
                }
                return bytesToHex(t);
            };

            const verifyPassword = (inputPassword, docData, saltContext = '') => {
                if (!docData) return { valid: false, needsUpgrade: false };
                const cleanInput = String(inputPassword || '').trim();
                if (!cleanInput) return { valid: false, needsUpgrade: false };

                if (docData.passwordHash && String(docData.passwordHash).startsWith('v3$pbkdf2-sha256$')) {
                    const parts = String(docData.passwordHash).split('$');
                    if (parts.length === 5) {
                        // Canonical v3 format: v3$pbkdf2-sha256$<saltHex>$<rounds>$<dkHex>
                        if (/^[0-9a-fA-F]{16,64}$/.test(parts[2]) && /^\d+$/.test(parts[3])) {
                            const saltHex = parts[2];
                            const rounds = parseInt(parts[3], 10) || 2048;
                            const computedV3 = hashPasswordV3(cleanInput, saltHex, rounds);
                            if (constantTimeEqual(computedV3, docData.passwordHash)) {
                                const hasLegacySecrets = Boolean((docData.password && docData.password !== ENCRYPTED_MASK) || docData.passwordCipher);
                                return { valid: true, needsUpgrade: hasLegacySecrets };
                            }
                        }
                        // Legacy Dashboard v3 format: v3$pbkdf2-sha256$<iterations>$<saltHex>$<dkHex> -> verify & auto-upgrade
                        if (/^\d+$/.test(parts[2]) && /^[0-9a-fA-F]{16,64}$/.test(parts[3])) {
                            const legacyRounds = parseInt(parts[2], 10) || 2500;
                            const legacySalt = parts[3];
                            const expectedDk = parts[4];
                            const computedLegacy = computeLegacyDashboardPbkdf2Hex(cleanInput, legacySalt, legacyRounds);
                            if (constantTimeEqual(computedLegacy, expectedDk)) {
                                return { valid: true, needsUpgrade: true };
                            }
                        }
                    }
                }
                if (docData.passwordHash && String(docData.passwordHash).startsWith('v2$')) {
                    const computed = hashPassword(cleanInput, saltContext);
                    if (constantTimeEqual(computed, docData.passwordHash)) {
                        return { valid: true, needsUpgrade: true };
                    }
                }
                if (docData.passwordCipher) {
                    const dec = decryptSecret(docData.passwordCipher, saltContext);
                    if (dec && constantTimeEqual(dec, cleanInput)) {
                        return { valid: true, needsUpgrade: true };
                    }
                }
                if (docData.password && docData.password !== ENCRYPTED_MASK) {
                    if (constantTimeEqual(String(docData.password).trim(), cleanInput)) {
                        return { valid: true, needsUpgrade: true };
                    }
                }
                return { valid: false, needsUpgrade: false };
            };

            const saveSecureSession = (storageKey, sessionObj) => {
                try {
                    const rawJson = JSON.stringify(sessionObj);
                    let sealed = encryptSecret(rawJson, `session::${storageKey}`);
                    if (window.AndroidApp && typeof window.AndroidApp.encryptVaultPayload === 'function') {
                        const hw = window.AndroidApp.encryptVaultPayload(sealed);
                        if (hw) sealed = hw;
                    }
                    localStorage.setItem(storageKey, sealed);
                } catch (e) {}
            };

            const loadSecureSession = (storageKey) => {
                try {
                    let stored = localStorage.getItem(storageKey);
                    if (!stored) return null;
                    if (stored.startsWith('{')) {
                        const parsedLegacy = JSON.parse(stored);
                        if (!parsedLegacy || typeof parsedLegacy !== 'object' || Object.keys(parsedLegacy).length === 0) return null;
                        saveSecureSession(storageKey, parsedLegacy);
                        return parsedLegacy;
                    }
                    if (stored.startsWith('ENC_GCM_V2:') && window.AndroidApp && typeof window.AndroidApp.decryptVaultPayload === 'function') {
                        stored = window.AndroidApp.decryptVaultPayload(stored) || '';
                    }
                    if (!stored) return null;
                    const jsonStr = stored.startsWith('enc2$') ? decryptSecret(stored, `session::${storageKey}`) : stored;
                    if (!jsonStr) return null;
                    const parsed = JSON.parse(jsonStr);
                    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) return null;
                    return parsed;
                } catch (e) {
                    return null;
                }
            };

            const sanitizeText = (val, maxLen = 300) => {
                return String(val || '')
                    .replace(/<\s*\/?\s*script[^>]*>/gi, '')
                    .replace(/javascript\s*:/gi, '')
                    .replace(/vbscript\s*:/gi, '')
                    .replace(/on\w+\s*=/gi, '')
                    .trim()
                    .slice(0, maxLen);
            };

            const sanitizeImageUrl = (rawUrl) => {
                const s = String(rawUrl || '').trim();
                if (!s) return '';
                if (s.startsWith('blob://media_')) return s;
                if (s.startsWith('data:image/')) return s;
                if (/^https?:\/\//i.test(s) && !/javascript\s*:/i.test(s)) return s;
                return '';
            };

            const buildSafeStoreContactPayload = (inputObj = {}, fallbackStore = {}) => {
                // Strictly whitelist contact & delivery fields only.
                // Financial fields (paymentMethod, paymentAccountNumber, paymentAccountHolder, paymentQrImage)
                // and administrative fields (portalCode, isVipStore) can NEVER be included here.
                const safePhone = sanitizeText(inputObj.phone, 30).replace(/[^\d+\-\s()]/g, '').trim();
                const safeGov = sanitizeText(inputObj.gov || fallbackStore.gov || 'بغداد', 40) || 'بغداد';
                const safeAddress = sanitizeText(inputObj.address, 200);
                const safeWorkHours = sanitizeText(inputObj.workHours, 80) || '8:00 ص - 8:00 م';
                const safeDelivery = inputObj.hasDelivery !== undefined ? Boolean(inputObj.hasDelivery) : Boolean(fallbackStore.hasDelivery);
                return Object.freeze({
                    phone: safePhone,
                    gov: safeGov,
                    address: safeAddress,
                    workHours: safeWorkHours,
                    hasDelivery: safeDelivery,
                    updatedAt: new Date().toISOString()
                });
            };

            return {
                ENCRYPTED_MASK,
                constantTimeEqual,
                sha256Hex,
                hmacSha256Hex,
                hashPassword,
                hashPasswordV3,
                encryptSecret,
                decryptSecret,
                buildProtectedCredentials,
                verifyPassword,
                saveSecureSession,
                loadSecureSession,
                sanitizeText,
                sanitizeImageUrl,
                buildSafeStoreContactPayload
            };
        })();

module.exports = AlOstaCrypto;
