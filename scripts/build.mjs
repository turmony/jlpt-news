import {chmod, cp, mkdir, readdir, rm, stat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {buildNewsClient} from './build-news-client.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = resolve(process.argv[2] || resolve(root, 'dist'));

await mkdir(output, {recursive: true});
await cp(resolve(root, 'web'), output, {recursive: true});

// The userscript's main script, served by GET /api/news/client.js. A client.js left by an earlier
// build must not outlive a failed one, so it goes first and the build must put a new file there.
const client = resolve(output, 'news-script/client.js');
await rm(client, {force: true});
try {
  await buildNewsClient(client);
  if (!(await stat(client)).isFile()) throw new Error('not a file');
} catch (error) {
  await rm(client, {force: true});
  console.error(`news-script/client.js was not built: ${error.message}`);
  process.exit(1);
}

// Caddy runs as its own user. Deployment may inherit a restrictive umask;
// generated static files need the same read access as the existing web assets.
async function staticPermissions(directory) {
  await chmod(directory, 0o755);
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await staticPermissions(path);
    else if (entry.isFile()) await chmod(path, 0o644);
  }
}

await staticPermissions(output);
console.log(`Built jlpt-news static assets -> ${output}`);
