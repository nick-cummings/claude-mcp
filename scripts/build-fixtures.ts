import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixtureNames, getFixture, sha256 } from '../src/fixtures.js';

// Vercel serves these from its static CDN, avoiding the function response limit.
// These are public synthetic fixtures, never user-uploaded artifacts.
const directory = resolve('public/fixtures');
await mkdir(directory, { recursive: true });
const manifest = [];
for (const name of fixtureNames) {
  const fixture = getFixture(name);
  if (!fixture) throw new Error(`Unknown fixture: ${name}`);
  await writeFile(resolve(directory, name), fixture.data);
  manifest.push({ name, bytes: fixture.data.length, sha256: sha256(fixture.data), mime_type: fixture.mimeType });
}
await writeFile(resolve(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Built ${manifest.length} synthetic public fixtures.`);
