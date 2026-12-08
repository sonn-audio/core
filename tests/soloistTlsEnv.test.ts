import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { test } from './testHarness';
import { caBundleEnvFor } from '../src/adapters/inputs/spotify/soloist/soloistProcess';

// A slim image without ca-certificates: Soloist failed every request with curl error 77 and said
// "login failed: make sure the API key is valid", so pairing and every play failed under a good key.

function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'soloist-tls-'));
}

test('a host without CA certificates hands soloist the roots node carries', () => {
  const dir = scratch();
  const file = path.join(dir, 'soloist', 'ca-certificates.pem');
  const env = caBundleEnvFor([path.join(dir, 'missing.crt')], file, {});
  assert.deepEqual(env, { SSL_CERT_FILE: file });
  const written = fs.readFileSync(file, 'utf8');
  assert.equal(written.split('BEGIN CERTIFICATE').length - 1, tls.rootCertificates.length);
});

test('a host with a CA bundle of its own leaves soloist to it', () => {
  const dir = scratch();
  const bundle = path.join(dir, 'ca-certificates.crt');
  fs.writeFileSync(bundle, tls.rootCertificates[0] ?? 'x');
  const file = path.join(dir, 'out.pem');
  assert.deepEqual(caBundleEnvFor([bundle], file, {}), {});
  assert.equal(fs.existsSync(file), false);
});

test('an empty bundle is no bundle', () => {
  const dir = scratch();
  const bundle = path.join(dir, 'ca-certificates.crt');
  fs.writeFileSync(bundle, '');
  const file = path.join(dir, 'out.pem');
  assert.deepEqual(caBundleEnvFor([bundle], file, {}), { SSL_CERT_FILE: file });
});

test('an SSL_CERT_FILE already set is left as it is', () => {
  const dir = scratch();
  const file = path.join(dir, 'out.pem');
  assert.deepEqual(caBundleEnvFor([path.join(dir, 'missing.crt')], file, { SSL_CERT_FILE: '/own.pem' }), {});
});
