// Copies non-TS assets (the Lua script) next to the compiled JS.
const fs = require('node:fs');
const path = require('node:path');
const src = path.join(__dirname, '..', 'src', 'rate-limiter', 'lua');
const dst = path.join(__dirname, '..', 'dist', 'rate-limiter', 'lua');
fs.mkdirSync(dst, { recursive: true });
for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
console.log(`copied Lua assets -> ${dst}`);
