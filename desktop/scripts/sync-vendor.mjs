import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'node_modules', 'three', 'build');
const destDir = path.join(root, 'public', 'vendor', 'three');

const files = ['three.module.js', 'three.core.js'];

await fs.mkdir(destDir, { recursive: true });
for (const file of files) {
  await fs.copyFile(path.join(srcDir, file), path.join(destDir, file));
}
console.log(`Synced Three.js runtime (${files.join(', ')}) to ${destDir}`);
