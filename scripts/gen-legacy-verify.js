// Regenerates firebase-blaze-upgrade/functions/legacy-verify.js from the AlOstaCrypto block in src/app-source.jsx
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'src/app-source.jsx'), 'utf8');
const start = src.indexOf('        const AlOstaCrypto = (() => {');
const endMarker = '\n        })();\n';
const end = src.indexOf(endMarker, start);
if (start < 0 || end < 0) throw new Error('AlOstaCrypto block not found');
const body = src.slice(start, end + endMarker.length);
const out = `/* AUTO-GENERATED from src/app-source.jsx (AlOstaCrypto) by scripts/gen-legacy-verify.js.
 * Server-side copy of the legacy client password verifiers, used ONLY to migrate
 * existing accounts to server-side scrypt credentials. Do not edit by hand. */
'use strict';
const window = {};
const firebase = undefined;
const localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
${body}
module.exports = AlOstaCrypto;
`;
fs.writeFileSync(path.join(ROOT, 'firebase-blaze-upgrade/functions/legacy-verify.js'), out);
console.log('legacy-verify.js regenerated');
