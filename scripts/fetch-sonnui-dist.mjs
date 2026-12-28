import { createWriteStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import https from 'node:https';
import { assertBundleFitsCore, readCoreVersion, resolveBundleUrl } from './bundleCompat.mjs';

const repo = 'sonn-audio/sonnui';
const assetName = 'sonnui-dist.tgz';
// Not simply `releases/latest`: the bundle repos move on, so a core built from an older
// branch asks for the newest release it can actually serve. Pins and a full URL still win,
// and a checkout with no `dist/` yet falls back to exactly what this used to do.
const { distUrl } = await resolveBundleUrl({
  cwd: process.cwd(),
  repo,
  assetName,
  releaseEnv: 'SONNUI_RELEASE',
  distUrlEnv: 'SONNUI_DIST_URL',
  label: 'sonn ui',
});

const targetDir = join(process.cwd(), 'public', 'ui');
// Where the player was built into before Sonn UI replaced it. Nothing serves it any more, and a
// checkout keeps it, ignored by git, until a build takes it away.
const retiredPlayerDir = join(process.cwd(), 'public', 'player');
const archivePath = join(tmpdir(), `sonnui-dist-${Date.now()}.tgz`);
const localSonnUiDir = join(process.cwd(), 'data', 'module_code', 'sonnui');
const localSonnUiPackageJson = join(localSonnUiDir, 'package.json');
const localSonnUiDist = join(localSonnUiDir, 'dist');

async function download(url, dest, redirects = 0) {
  if (redirects > 5) {
    throw new Error(`Too many redirects while downloading ${url}`);
  }

  await new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { 'User-Agent': 'sonn-core-sonnui-fetch' } },
      (response) => {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.resume();
          resolve(download(response.headers.location, dest, redirects + 1));
          return;
        }

        if (status !== 200) {
          response.resume();
          reject(new Error(`Failed to download sonn ui dist (${status}) from ${url}`));
          return;
        }

        pipeline(response, createWriteStream(dest)).then(resolve).catch(reject);
      },
    );

    request.on('error', reject);
  });
}

async function extract(archive, dest) {
  await new Promise((resolve, reject) => {
    const proc = spawn('tar', ['-xzf', archive, '-C', dest], { stdio: 'inherit' });
    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`tar exited with code ${code}`));
      }
    });
    proc.on('error', reject);
  });
}

async function run(cmd, args, options = {}) {
  await new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: 'inherit', ...options });
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with code ${code}`))));
    proc.on('error', reject);
  });
}

async function hasLocalSonnUi() {
  if (process.env.SONNUI_SOURCE?.toLowerCase() === 'remote') return false;
  if (process.env.SONNUI_SOURCE?.toLowerCase() === 'local') return true;
  try {
    await fs.stat(localSonnUiPackageJson);
    return true;
  } catch {
    return false;
  }
}

async function buildLocalSonnUi(destDir) {
  // Build the checkout in data/module_code/sonnui instead of downloading a release tarball.
  await run('npm', ['ci'], { cwd: localSonnUiDir });
  await run('npm', ['run', 'build'], { cwd: localSonnUiDir });
  await fs.cp(localSonnUiDist, destDir, { recursive: true });
}

await fs.rm(retiredPlayerDir, { recursive: true, force: true });
await fs.rm(targetDir, { recursive: true, force: true });
await fs.mkdir(targetDir, { recursive: true });

if (await hasLocalSonnUi()) {
  await buildLocalSonnUi(targetDir);
} else {
  await download(distUrl, archivePath);
  await extract(archivePath, targetDir);
  await fs.rm(archivePath, { force: true });
}

// After both paths, because a checked-in UI can outrun this core exactly as a downloaded
// one can — and the local build is the case where it happens during development.
await assertBundleFitsCore(targetDir, await readCoreVersion(process.cwd()), 'sonn ui');
