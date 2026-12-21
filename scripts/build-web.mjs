// Copies the Nym SDK into docs/vendor so the page is fully static (no bundler, no CDN).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = path.join(root, 'node_modules', '@nymproject');
const out = path.join(root, 'docs', 'vendor');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'mix-fetch'), { recursive: true });
fs.mkdirSync(path.join(out, 'mix-tunnel'), { recursive: true });
for (const f of ['index.js', 'request.js']) {
  const src = fs.readFileSync(path.join(nm, 'mix-fetch', 'dist', f), 'utf8')
    .replace(/from '@nymproject\/mix-tunnel'/g, "from '../mix-tunnel/index.js'")
    .replace(/\/\/# sourceMappingURL=.*$/m, '');
  fs.writeFileSync(path.join(out, 'mix-fetch', f), src);
}
fs.copyFileSync(path.join(nm, 'mix-tunnel', 'dist', 'esm', 'index.js'), path.join(out, 'mix-tunnel', 'index.js'));
const v = (p) => JSON.parse(fs.readFileSync(path.join(nm, p, 'package.json'), 'utf8')).version;
fs.writeFileSync(path.join(out, 'VERSIONS.txt'), `@nymproject/mix-fetch ${v('mix-fetch')} (Apache-2.0)\n@nymproject/mix-tunnel ${v('mix-tunnel')} (Apache-2.0)\nSource: https://github.com/nymtech/nym\n`);
console.log('docs/vendor written');
