// The published package carries the lockfile it was built and tested with.
//
// npm ignores a `package-lock.json` inside a package it installs and resolves every dependency
// afresh, so an installation would run on versions no build ever ran on. `npm-shrinkwrap.json`
// is the same file under the name npm does honour there. It exists only inside the tarball:
// written before the pack and removed after it, so the checkout keeps one lockfile.
import { copyFileSync, existsSync, rmSync } from 'node:fs';

const [action] = process.argv.slice(2);

if (action === 'write') {
  for (const required of ['dist/launch.js', 'dist/server.js', 'public/admin/index.html', 'public/player/index.html']) {
    if (!existsSync(required)) {
      console.error(`cannot pack: ${required} is missing, run "npm run build" first`);
      process.exit(1);
    }
  }
  copyFileSync('package-lock.json', 'npm-shrinkwrap.json');
} else if (action === 'remove') {
  rmSync('npm-shrinkwrap.json', { force: true });
} else {
  console.error('usage: pack-lockfile.mjs write|remove');
  process.exit(1);
}
