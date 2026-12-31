// Local frontend acceptance: one selected entry, observed runtime, served build and loaded browser assets.
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { statSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backendSources, frontendSources, sha256 } from '../web/buildIdentity.ts';

const project = resolve(import.meta.dirname, '../..');
const targetFile = join(project, '.raqs-dev/frontend-acceptance-target.json');
const run = promisify(execFile);

export function localOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) throw Error('Frontend acceptance must use an explicit loopback HTTP entry.');
  return url.origin;
}

export function entryAssets(html, origin) {
  const result = [];
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/gi) ?? []) {
    const attributes = Object.fromEntries([...tag.matchAll(/([\w-]+)\s*=\s*["']([^"']*)["']/g)].map((match) => [match[1].toLowerCase(), match[2]]));
    const path = /^<script/i.test(tag) ? attributes.src : ['stylesheet', 'modulepreload'].includes(attributes.rel) ? attributes.href : undefined;
    if (!path) continue;
    const url = new URL(path, origin);
    if (url.origin !== origin) throw Error('The entry names an asset outside its local origin.');
    result.push(url.pathname + url.search);
  }
  if (!result.some((path) => /\.js(?:\?|$)/.test(path))) throw Error('This entry does not expose a built frontend.');
  return [...new Set(result)].sort();
}

function runtimeAt(origin) {
  const port = new URL(origin).port || '80';
  const pids = [...new Set(execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' }).trim().split(/\s+/))];
  if (pids.length !== 1 || !/^\d+$/.test(pids[0])) throw Error('The entry must have exactly one identifiable listening process.');
  const pid = Number(pids[0]);
  const cwd = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).split('\n').find((line) => line.startsWith('n'))?.slice(1);
  const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  const startedAt = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim();
  const root = command.match(/(?:^|\s)--root\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const runtimeProject = cwd?.endsWith('/studio') && /(?:^|\s)src\/main\.ts(?:\s|$)/.test(command) ? dirname(cwd) : null;
  return { pid, startedAt, cwd: cwd ?? null, runtimeProject, dataRoot: root && cwd ? resolve(cwd, root[1] ?? root[2] ?? root[3]) : null };
}

async function readLocal(url) {
  const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000) });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, text: new TextDecoder().decode(bytes), sha256: sha256(bytes) };
}

export async function inspectTarget(value) {
  const origin = localOrigin(value), runtime = runtimeAt(origin);
  const index = await readLocal(origin + '/');
  if (index.status !== 200) throw Error(`Entry returned HTTP ${index.status}.`);
  const entries = entryAssets(index.text, origin);
  const metadata = await readLocal(origin + '/ui-build.json');
  let build = null;
  try { const parsed = JSON.parse(metadata.text); if (metadata.status === 200 && parsed.schema === 1 && typeof parsed.sourceDigest === 'string' && Array.isArray(parsed.assets)) build = parsed; } catch { /* A legacy SPA can return index.html for an unknown route. */ }
  const paths = [...new Set([...entries, ...(build?.assets ?? []).map((asset) => asset.path)])].sort();
  const assets = await Promise.all(paths.map(async (path) => {
    const url = new URL(path, origin);
    if (url.origin !== origin) throw Error('Build metadata names an external asset.');
    const response = await readLocal(url);
    if (response.status !== 200) throw Error(`Asset ${path} returned HTTP ${response.status}.`);
    const declared = build?.assets.find((asset) => asset.path === path);
    if (declared && declared.sha256 !== response.sha256) throw Error(`Build identity disagrees with served asset ${path}.`);
    return { path, sha256: response.sha256 };
  }));
  const [after, afterRuntime] = await Promise.all([readLocal(origin + '/'), Promise.resolve().then(() => runtimeAt(origin))]);
  if (index.sha256 !== after.sha256 || JSON.stringify(runtime) !== JSON.stringify(afterRuntime)) throw Error('The runtime changed while its identity was being read; restart this round.');
  const sourceDigest = frontendSources(project).digest;
  const backend = runtime.runtimeProject ? backendSources(runtime.runtimeProject) : null;
  const backendDigest = backend?.digest ?? null;
  const started = Date.parse(runtime.startedAt);
  const backendChangedAfterStart = backend && Number.isFinite(started) ? backend.files.some((file) => statSync(join(runtime.runtimeProject, file.path)).mtimeMs > started + 2000) : null;
  const currentBackendDigest = backendSources(project).digest;
  const identity = { origin, ...runtime, backendDigest, htmlSha256: index.sha256, assets, buildId: build?.buildId ?? null, sourceDigest: build?.sourceDigest ?? null };
  return { ...identity, fingerprint: sha256(JSON.stringify(identity)), entryAssets: entries, currentSourceDigest: sourceDigest, sourceMatches: build?.sourceDigest === sourceDigest, currentBackendDigest, backendMatches: backendDigest === currentBackendDigest, backendChangedAfterStart, builtAt: build?.builtAt ?? null };
}

export function assertSameTarget(before, after) {
  if (before.fingerprint !== after.fingerprint) throw Error('Acceptance invalidated: origin, process, data directory or served frontend changed. Keep the evidence and restart on the current target.');
}

export function assertCurrentSource(target) {
  if (!target.sourceDigest) throw Error('This running build has no source identity. It can be observed, but cannot verify a new frontend fix.');
  if (!target.sourceMatches) throw Error('The running frontend differs from the current source. A local build is not proof that the selected product entry serves it.');
  assertCurrentBackend(target);
}

export function assertCurrentBackend(target) {
  if (!target.runtimeProject) return;
  if (target.backendMatches !== true) throw Error('The selected runtime backend differs from the current workspace or is unverified. Re-align the integrated baseline before publishing or claiming product acceptance.');
  if (target.backendChangedAfterStart === true) throw Error('Backend source was edited after this process started; disk files do not prove the resident runtime is current.');
  if (target.backendChangedAfterStart !== false) throw Error('The backend start/source identity is unverified. Keep the checked frontend staged until the selected runtime is aligned.');
}

export function assertSelectedRuntime(selected, target) {
  if (selected.origin !== target.origin || selected.dataRoot !== target.dataRoot || selected.runtimeProject !== target.runtimeProject) throw Error('The selected entry now serves a different runtime/data directory. Its owner must select the new entry before acceptance.');
}

export function assertLoadedAssets(target, loaded) {
  const allowed = new Set(target.assets.map((asset) => { const url = new URL(asset.path, target.origin); return url.pathname + url.search; }));
  const paths = loaded.assets.map((asset) => {
    const url = new URL(asset, target.origin);
    if (url.origin !== target.origin) throw Error('The browser loaded an asset outside the selected entry.');
    return url.pathname + url.search;
  });
  if (loaded.origin !== target.origin || target.entryAssets.some((path) => !paths.includes(path)) || paths.some((path) => !allowed.has(path))) throw Error('The browser loaded another entry or build; this page is not accepted.');
}

export function assertFrontendReview(target, build, review) {
  const fields = ['origin', 'pid', 'startedAt', 'runtimeProject', 'dataRoot', 'backendDigest'];
  if (!target.runtimeProject || !target.backendDigest || target.backendChangedAfterStart !== false || fields.some((field) => review[field] !== target[field]) || review.buildId !== build.buildId || review.sourceDigest !== build.sourceDigest || !review.reason?.trim() || typeof review.evidence !== 'string' || !review.evidence.trim()) throw Error('Frontend-only review must identify this exact stable published backend and checked frontend.');
}

/** Publish a checked build to the selected local frontend only. No backend process, source or data is modified. */
export async function publishBuiltFrontend(directory = join(project, 'studio/web/dist'), expectedBuild, frontendReview) {
  const [source, workspace, selectedText] = await Promise.all([realpath(directory), realpath(project), readFile(targetFile, 'utf8')]);
  if (!source.startsWith(workspace + sep)) throw Error('The UI build must remain inside this workspace.');
  const selected = JSON.parse(selectedText), before = await inspectTarget(selected.origin);
  assertSelectedRuntime(selected, before);
  if (!before.runtimeProject) throw Error('Identify the local runtime before updating its frontend.');
  if (!frontendReview) assertCurrentBackend(before);
  const destination = await realpath(join(before.runtimeProject, 'studio/web/dist'));
  if (!destination.startsWith(workspace + sep)) throw Error('The frontend destination is outside this workspace.');
  const [metadata, index] = await Promise.all([readFile(join(source, 'ui-build.json')), readFile(join(source, 'index.html'))]);
  const build = JSON.parse(metadata.toString());
  if (build.schema !== 1 || (expectedBuild && build.buildId !== expectedBuild) || build.sourceDigest !== frontendSources(project).digest) throw Error('The built frontend no longer matches the checked source.');
  let review = null;
  if (frontendReview) {
    assertFrontendReview(before, build, frontendReview);
    const evidence = await realpath(resolve(project, frontendReview.evidence));
    if (!evidence.startsWith(workspace + sep)) throw Error('Frontend compatibility evidence must remain inside this workspace.');
    review = { ...frontendReview, evidence, evidenceSha256: sha256(await readFile(evidence)), scope: 'Frontend compatibility with this published backend only; not current-workspace backend or whole-product acceptance' };
  }
  await run(process.execPath, [join(project, 'studio/node_modules/typescript/bin/tsc'), '--noEmit', '-p', join(project, 'studio/web/tsconfig.json')]);
  if (build.sourceDigest !== frontendSources(project).digest) throw Error('Frontend source changed during the type check.');
  const known = new Set(build.assets.map((asset) => asset.path));
  if (entryAssets(index.toString(), selected.origin).some((path) => !known.has(path))) throw Error('The build entry and asset identity disagree.');
  const assets = await Promise.all(build.assets.map(async (asset) => {
    if (!asset.path.startsWith('/assets/') || asset.path.includes('..') || asset.path.includes('?') || asset.path.includes('#')) throw Error('A build asset must stay inside its assets directory.');
    const bytes = await readFile(join(source, asset.path));
    if (sha256(bytes) !== asset.sha256) throw Error('A built asset changed before publication.');
    return { ...asset, bytes };
  }));
  if (source === destination) return { skipped: true, target: before, reason: 'The selected runtime serves this build directory directly.' };
  if (before.buildId === build.buildId && before.sourceMatches) return { skipped: true, target: before };
  const receipt = join(project, '.raqs-dev/frontend-updates', `${new Date().toISOString().replaceAll(':', '-')}-${build.buildId.slice(0, 12)}`);
  await mkdir(receipt, { recursive: true });
  await copyFile(join(destination, 'index.html'), join(receipt, 'index-before.html'));
  if (before.buildId) await copyFile(join(destination, 'ui-build.json'), join(receipt, 'identity-before.json'));
  for (const asset of assets) {
    const path = join(destination, asset.path);
    await mkdir(dirname(path), { recursive: true });
    const previous = await readFile(path).catch((error) => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (previous && sha256(previous) !== asset.sha256) throw Error('Refusing to overwrite an existing executing asset with different bytes.');
    if (!previous) await writeFile(path, asset.bytes, { flag: 'wx' });
  }
  for (const item of await readdir(join(source, 'assets'), { withFileTypes: true })) {
    if (item.isFile() && item.name.endsWith('.map')) await copyFile(join(source, 'assets', item.name), join(destination, 'assets', item.name));
  }
  const current = await inspectTarget(selected.origin);
  assertSameTarget(before, current);
  if (selectedText !== await readFile(targetFile, 'utf8') || build.sourceDigest !== frontendSources(project).digest) throw Error('The selected target or source changed before publication.');
  for (const [name, bytes] of [['ui-build.json', metadata], ['index.html', index]]) {
    await writeFile(join(destination, name + '.frontend-next'), bytes);
    await rename(join(destination, name + '.frontend-next'), join(destination, name));
  }
  const after = await inspectTarget(selected.origin);
  if (before.pid !== after.pid || before.startedAt !== after.startedAt || before.backendDigest !== after.backendDigest || before.dataRoot !== after.dataRoot || after.buildId !== build.buildId) throw Error('Runtime identity changed while the frontend was updated.');
  const proof = { before, after, receipt, ...(review ? { frontendReview: review } : {}), scope: 'Only local frontend assets/entry/source maps; old executing assets retained; no backend/data/process writes' };
  await writeFile(join(receipt, 'proof.json'), JSON.stringify(proof, null, 2) + '\n');
  return proof;
}

const loadedAssets = (page) => page.evaluate(() => ({ origin: location.origin, assets: [...document.querySelectorAll('script[src],link[rel=stylesheet],link[rel=modulepreload]')].map((element) => new URL(element.getAttribute('src') ?? element.getAttribute('href'), location.href).href) }));

export async function selectPrimary(origin, selectedBy) {
  const target = await inspectTarget(origin);
  if (!target.dataRoot || !target.runtimeProject) throw Error('Identify the runtime source and data root before selecting this process as primary.');
  const record = { schema: 1, origin: target.origin, selectedBy, selectedAt: new Date().toISOString(), runtimeProject: target.runtimeProject, dataRoot: target.dataRoot };
  await mkdir(dirname(targetFile), { recursive: true });
  await writeFile(targetFile, JSON.stringify(record, null, 2) + '\n');
  return record;
}

export async function beginFrontendAcceptance(page, { path = '/', verifyFix = true, scope = 'primary', origin } = {}) {
  if (!['primary', 'isolated'].includes(scope)) throw Error('Unknown acceptance scope.');
  let selected;
  if (scope === 'primary') {
    selected = JSON.parse(await readFile(targetFile, 'utf8'));
    if (origin && localOrigin(origin) !== selected.origin) throw Error('A secondary entry cannot substitute for the selected primary target.');
    origin = selected.origin;
  } else if (!origin) throw Error('An isolated module run must name its entry explicitly.');
  const target = await inspectTarget(origin);
  if (selected) assertSelectedRuntime(selected, target);
  if (verifyFix) assertCurrentSource(target);
  const url = new URL(path, target.origin);
  if (url.origin !== target.origin) throw Error('The page must remain inside the selected entry.');
  await page.cdp('Network.enable');
  await page.cdp('Network.setCacheDisabled', { cacheDisabled: true });
  try {
    await page.goto(url.href);
    assertLoadedAssets(target, await loadedAssets(page));
    return { target, scope, verifyFix, selected, startedAt: new Date().toISOString() };
  } catch (error) { await page.cdp('Network.setCacheDisabled', { cacheDisabled: false }); throw error; }
}

export async function endFrontendAcceptance(page, round) {
  try {
    const after = await inspectTarget(round.target.origin);
    assertSameTarget(round.target, after);
    if (round.verifyFix) assertCurrentSource(after);
    assertLoadedAssets(after, await loadedAssets(page));
    if (round.scope === 'primary') {
      const selected = JSON.parse(await readFile(targetFile, 'utf8'));
      if (JSON.stringify(selected) !== JSON.stringify(round.selected)) throw Error('The primary entry changed during this round.');
    }
    return { scope: round.scope, fixVerified: round.verifyFix, frontendSourceVerified: after.sourceMatches, backendSourceVerified: after.backendMatches && after.backendChangedAfterStart === false, productAcceptance: round.scope === 'primary' && round.verifyFix, observedOnly: !round.verifyFix, startedAt: round.startedAt, finishedAt: new Date().toISOString(), target: after };
  } finally { await page.cdp('Network.setCacheDisabled', { cacheDisabled: false }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, value] = process.argv.slice(2);
    if (command === 'inspect') console.log(JSON.stringify(await inspectTarget(value), null, 2));
    else if (command === 'select') console.log(JSON.stringify(await selectPrimary(value, process.argv[4] ?? 'runtime owner'), null, 2));
    else if (command === 'publish') console.log(JSON.stringify(await publishBuiltFrontend(value), null, 2));
    else if (command === 'check') { const selected = JSON.parse(await readFile(targetFile, 'utf8')); const target = await inspectTarget(selected.origin); assertSelectedRuntime(selected, target); assertCurrentSource(target); console.log(JSON.stringify(target, null, 2)); }
    else throw Error('Usage: node studio/scripts/frontend-target.mjs inspect <origin> | select <origin> <owner> | publish [build-directory] | check');
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
