import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(root, 'public');
const output = resolve(root, 'dist');
const mode = process.argv[2];

if (!['dev', 'deploy'].includes(mode)) throw new Error('Usage: node scripts/stage.mjs <dev|deploy>');
if (output !== resolve(root, 'dist') || output === root) throw new Error('Invalid staging directory');

await rm(output, { recursive: true, force: true });
await cp(source, output, { recursive: true });

if (mode === 'deploy') {
  const indexPath = resolve(output, 'index.html');
  const bundlePath = resolve(output, 'app/bundle.js');
  const html = await readFile(indexPath, 'utf8');
  const sourceTag = '<script type="module" src="app/main.js"></script>';
  if (!html.includes(sourceTag)) throw new Error('Could not find source entry script in public/index.html');
  await readFile(bundlePath); // Fail before deployment if the client bundle was not built.
  await writeFile(indexPath, html.replace(sourceTag, '<script src="app/bundle.js"></script>'));
}
