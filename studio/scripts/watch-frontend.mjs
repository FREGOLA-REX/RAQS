// Local compilation and checked static delivery only. Does not refresh tabs or run product acceptance.
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { watchFile, unwatchFile } from 'node:fs';
import { resolve, join } from 'node:path';
import { build } from 'vite';
import { logger, errorFields } from '../src/log.ts';
import { sha256 } from '../web/buildIdentity.ts';
import { publishBuiltFrontend } from './frontend-target.mjs';

const project = resolve(import.meta.dirname, '../..');
const directory = join(project, '.raqs-dev/frontend-watch-build');
const lock = join(project, '.raqs-dev/frontend-watch.lock');
const state = join(project, '.raqs-dev/frontend-watch-state.json');
const pointer = join(project, '.raqs-dev/frontend-acceptance-target.json');
const configuration = ['studio/web/vite.config.ts', 'studio/web/buildIdentity.ts', 'studio/package.json', 'studio/package-lock.json', 'studio/scripts/watch-frontend.mjs', 'studio/scripts/frontend-target.mjs'].map((path) => join(project, path));
const log = logger('frontend-watch');
const digest = async () => sha256(Buffer.concat(await Promise.all(configuration.map((path) => readFile(path)))));
const record = async (status, fields = {}) => writeFile(state, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), status, ...fields }, null, 2) + '\n');
await mkdir(join(project, '.raqs-dev'), { recursive: true });
try {
  await writeFile(lock, String(process.pid), { flag: 'wx' });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  const owner = Number(await readFile(lock, 'utf8'));
  if (!Number.isInteger(owner) || owner <= 0) throw Error('Inspect the frontend watcher lock before starting another watcher.');
  try { process.kill(owner, 0); throw Error(`Frontend watcher ${owner} is already active.`); }
  catch (check) { if (check.code !== 'ESRCH') throw check; }
  await unlink(lock);
  await writeFile(lock, String(process.pid), { flag: 'wx' });
}

let watcher, stopping = false, publishing = false, queued = false, building = false;
const originalConfiguration = await digest();
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  unwatchFile(pointer);
  for (const file of configuration) unwatchFile(file);
  await watcher?.close();
  while (publishing) await new Promise((done) => setTimeout(done, 50));
  if (await readFile(lock, 'utf8').catch(() => '') === String(process.pid)) await unlink(lock);
  await record('stopped', { code });
  process.exitCode = code;
}
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());

async function publishLatest() {
  queued = true;
  if (publishing || building || stopping) return;
  publishing = true;
  try {
    while (queued && !building && !stopping) {
      queued = false;
      if (await digest() !== originalConfiguration) {
        log.error('Build configuration changed; restart this watcher before publishing again.');
        // Release the publication loop before closing the watcher.
        setTimeout(() => void stop(1), 0);
        break;
      }
      try {
        const metadata = JSON.parse(await readFile(join(directory, 'ui-build.json'), 'utf8'));
        const result = await publishBuiltFrontend(directory, metadata.buildId);
        await record(result.skipped ? 'current' : 'published', { buildId: metadata.buildId, origin: (result.after ?? result.target).origin, receipt: result.receipt ?? null });
        log.info(result.skipped ? 'Selected frontend is current.' : 'Checked frontend delivered.', { buildId: metadata.buildId, origin: (result.after ?? result.target).origin });
      } catch (error) {
        await record('waiting', errorFields(error));
        log.warn('Frontend was not published; source, type check or target needs attention.', errorFields(error));
      }
    }
  } finally { publishing = false; }
}

try {
  watcher = await build({ configFile: join(project, 'studio/web/vite.config.ts'), build: { outDir: directory, emptyOutDir: true, watch: {} } });
  watcher.on('event', (event) => {
    if (event.code === 'START') building = true;
    if (event.code === 'ERROR') { building = false; void record('build-failed', errorFields(event.error)); log.error('Frontend build failed.', errorFields(event.error)); }
    if (event.code === 'BUNDLE_END') void event.result.close();
    if (event.code === 'END') { building = false; void publishLatest(); }
  });
  watchFile(pointer, { interval: 1000 }, () => void publishLatest());
  for (const file of configuration) watchFile(file, { interval: 1000 }, () => void publishLatest());
  await record('watching', { directory });
  log.info('Watching frontend source and the selected local entry. Tabs and backend processes remain under their current owners.');
} catch (error) {
  log.error('Could not start frontend watch.', errorFields(error));
  await stop(1);
}
