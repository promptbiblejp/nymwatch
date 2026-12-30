// Copies the Nym SDK into docs/vendor so the page is fully static (no bundler, no CDN).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = path.join(root, 'node_modules', '@nymproject');
const out = path.join(root, 'docs', 'vendor');
// The Apache-2.0 text travels with the copies; keep it across a rebuild.
const LICENSE_FILE = 'LICENSE-APACHE-2.0.txt';
const license = fs.readFileSync(path.join(out, LICENSE_FILE), 'utf8');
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
fs.writeFileSync(path.join(out, 'VERSIONS.txt'), `@nymproject/mix-fetch ${v('mix-fetch')} (Apache-2.0)\n@nymproject/mix-tunnel ${v('mix-tunnel')} (Apache-2.0)\nSource: https://github.com/nymtech/nym\nLicense text: LICENSE-APACHE-2.0.txt\nChanges made here: in mix-fetch/index.js and mix-fetch/request.js the import of '@nymproject/mix-tunnel' points at ../mix-tunnel/index.js and the source-map comment is removed. mix-tunnel/index.js is byte for byte the published file.\n`);
fs.writeFileSync(path.join(out, LICENSE_FILE), license);
console.log('docs/vendor written');
