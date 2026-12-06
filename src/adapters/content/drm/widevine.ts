import { join } from 'node:path';
import { clientFilesDir } from '@/shared/paths';
import { createPrivateKey } from 'node:crypto';
import { Widevine } from 'widevine';
import protobuf from 'protobufjs';
import { ensureDir, readFileBuffer, resolveDataDir } from '@/shared/utils/file';

/**
 * Where a CDM can come from, in the order it is looked for.
 *
 * `uploaded` is the set the user put there through the admin screen; it lives in the data
 * directory, so it survives an image update. `bundled` is the set the installation came with,
 * which is what lets Apple Music and Amazon Music play without anyone having to find a CDM of
 * their own: beside the code when the deployment put it there, otherwise from the client-files
 * package. Never under `data/`, which is a volume and would hide it.
 */
export type WidevineSource = 'uploaded' | 'bundled';

export type WidevineCdmDirs = Record<WidevineSource, string>;

const PRIVATE_KEY_FILE = 'private_key.pem';
const CLIENT_ID_FILE = 'client_id.bin';

export function defaultWidevineCdmDirs(): WidevineCdmDirs {
  return {
    uploaded: resolveDataDir('widevine_cdm'),
    bundled: clientFilesDir('widevine_cdm'),
  };
}

type WidevineArtifacts = {
  privateKey: Buffer;
  clientIdBlob: Buffer;
  source: WidevineSource;
};

let cachedArtifacts: WidevineArtifacts | null = null;

export function invalidateWidevineArtifactsCache(): void {
  cachedArtifacts = null;
}

export class WidevineArtifactsError extends Error {
  public readonly code: 'missing' | 'invalid';
  public readonly details: string[];

  constructor(code: 'missing' | 'invalid', message: string, details: string[]) {
    super(message);
    this.name = 'WidevineArtifactsError';
    this.code = code;
    this.details = details;
  }
}

async function readIfPresent(filePath: string): Promise<Buffer | null> {
  try {
    return await readFileBuffer(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

type CdmFiles = { privateKey: Buffer | null; clientIdBlob: Buffer | null };

async function readCdmFiles(dir: string): Promise<CdmFiles> {
  const [privateKey, clientIdBlob] = await Promise.all([
    readIfPresent(join(dir, PRIVATE_KEY_FILE)),
    readIfPresent(join(dir, CLIENT_ID_FILE)),
  ]);
  return { privateKey, clientIdBlob };
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Throws unless the pair is one the widevine library will actually open a session with. */
function assertUsable(privateKey: Buffer, clientIdBlob: Buffer): void {
  const issues: string[] = [];
  if (!privateKey.length) {
    issues.push('private_key.pem empty');
  } else {
    const keyText = privateKey.toString('utf-8');
    if (!/-----BEGIN [A-Z ]+-----/.test(keyText)) {
      issues.push('private_key.pem invalid');
    }
  }
  if (!clientIdBlob.length) {
    issues.push('client_id.bin empty');
  }
  // Basic sanity: real client_id blobs are larger than a few bytes. This catches placeholder files.
  if (clientIdBlob.length > 0 && clientIdBlob.length < 64) {
    issues.push('client_id.bin too small');
  }
  if (issues.length) {
    throw new WidevineArtifactsError('invalid', 'Widevine artifacts missing or invalid', issues);
  }

  // Strong validation: ensure the private key is parseable and that the widevine library accepts the pair.
  // The library's own reason goes along: "widevine init failed" alone left a client id that had
  // been mangled into text looking the same as any other broken set (#490).
  const strongIssues: string[] = [];
  try {
    createPrivateKey(privateKey);
  } catch (err) {
    strongIssues.push(`private_key.pem parse failed: ${reasonOf(err)}`);
  }
  if (strongIssues.length === 0) {
    try {
      Widevine.init(clientIdBlob, privateKey);
    } catch (err) {
      strongIssues.push(`widevine init failed: ${reasonOf(err)}`);
    }
  }
  if (strongIssues.length) {
    throw new WidevineArtifactsError('invalid', 'Widevine artifacts missing or invalid', strongIssues);
  }
}

/**
 * Reads the CDM from the given directories without touching the cache.
 *
 * An upload wins as soon as either of its files exists, and is then judged on its own: someone
 * who uploads a set means to use it, so half a set or a broken one is reported as that instead of
 * being papered over by the bundled one — the screen would otherwise call a bad upload valid.
 * The bundled set is only reached when nothing was uploaded at all.
 */
export async function readWidevineArtifacts(dirs: WidevineCdmDirs): Promise<WidevineArtifacts> {
  await ensureDir(dirs.uploaded);

  const uploaded = await readCdmFiles(dirs.uploaded);
  const hasUpload = uploaded.privateKey !== null || uploaded.clientIdBlob !== null;
  const source: WidevineSource = hasUpload ? 'uploaded' : 'bundled';
  const { privateKey, clientIdBlob } = hasUpload ? uploaded : await readCdmFiles(dirs.bundled);

  if (privateKey === null || clientIdBlob === null) {
    const missing: string[] = [];
    if (privateKey === null) missing.push('private_key.pem missing');
    if (clientIdBlob === null) missing.push('client_id.bin missing');
    throw new WidevineArtifactsError('missing', 'Widevine artifacts missing', missing);
  }

  assertUsable(privateKey, clientIdBlob);
  return { privateKey, clientIdBlob, source };
}

export async function loadWidevineArtifacts(): Promise<WidevineArtifacts> {
  if (cachedArtifacts) {
    return cachedArtifacts;
  }
  cachedArtifacts = await readWidevineArtifacts(defaultWidevineCdmDirs());
  return cachedArtifacts;
}

/* -------------------------------------------------------------------------- */
/* Pure PSSH / key-id parsing helpers for Apple Music key URIs                */
/* -------------------------------------------------------------------------- */

const WIDEVINE_PSSH_PROTO = `
syntax = "proto2";

message WidevinePsshData {
  optional uint32 algorithm = 1;
  repeated bytes key_ids = 2;
}
`;

const WidevinePsshDataMsg = (() => {
  const parsed = protobuf.parse(WIDEVINE_PSSH_PROTO);
  return parsed.root.lookupType('WidevinePsshData');
})();

/** Normalize a (possibly URL-safe / unpadded) base64 string to standard padded base64. */
export function normalizeBase64(value: string): string {
  const trimmed = value.trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = trimmed.length % 4;
  if (pad === 0) return trimmed;
  return trimmed + '='.repeat(4 - pad);
}

/** Build a Widevine PSSH box from a raw 16-byte key id. */
export function buildWidevinePsshFromKid(kid: Buffer): Buffer {
  const initData = WidevinePsshDataMsg.encode({ algorithm: 1, keyIds: [kid] }).finish();
  const systemId = Buffer.from('edef8ba979d64acea3c827dcd51d21ed', 'hex');
  const totalSize = 32 + initData.length;
  const pssh = Buffer.alloc(totalSize);
  let offset = 0;
  pssh.writeUInt32BE(totalSize, offset); offset += 4;
  pssh.write('pssh', offset); offset += 4;
  pssh.writeUInt32BE(0, offset); offset += 4;
  systemId.copy(pssh, offset); offset += 16;
  pssh.writeUInt32BE(initData.length, offset); offset += 4;
  Buffer.from(initData).copy(pssh, offset);
  return pssh;
}

/** Coerce arbitrary key-uri payload bytes into a PSSH box (passthrough, or build from a 16-byte kid). */
export function coercePssh(data: Buffer): Buffer | null {
  if (data.length >= 32 && data.subarray(4, 8).toString('ascii') === 'pssh') {
    return data;
  }
  if (data.length === 16) {
    return buildWidevinePsshFromKid(data);
  }
  return null;
}

/** Extract a PSSH box from an EXT-X-KEY URI (data:...;base64,... or bare base64). */
export function extractPsshFromKeyUri(keyUri: string): Buffer | null {
  const trimmed = keyUri.trim();
  if (/^skd:\/\//i.test(trimmed)) return null;
  const base64Index = trimmed.indexOf('base64,');
  if (base64Index !== -1) {
    const payload = trimmed.slice(base64Index + 'base64,'.length).trim();
    if (!payload) return null;
    return coercePssh(Buffer.from(payload, 'base64'));
  }
  if (/^[A-Za-z0-9+/=]+$/.test(trimmed) && trimmed.length >= 16) {
    try {
      return coercePssh(Buffer.from(trimmed, 'base64'));
    } catch {
      return null;
    }
  }
  return null;
}

/** Read the first key id from a PSSH box's WidevinePsshData payload. */
export function extractKidFromPssh(pssh: Buffer): Buffer | null {
  if (!pssh || pssh.length < 32) return null;
  if (pssh.subarray(4, 8).toString('ascii') !== 'pssh') return null;
  try {
    const decoded = WidevinePsshDataMsg.decode(pssh.subarray(32)) as { keyIds?: Buffer[] };
    const keyId = decoded?.keyIds?.[0];
    return Buffer.isBuffer(keyId) ? keyId : keyId ? Buffer.from(keyId) : null;
  } catch {
    return null;
  }
}

/** Determine the expected content key id for a key URI (direct 16-byte payload or via PSSH). */
export function extractKidFromKeyUri(keyUri: string, pssh?: Buffer | null): Buffer | null {
  const trimmed = keyUri.trim();
  if (/^skd:\/\//i.test(trimmed)) return null;
  const base64Index = trimmed.indexOf('base64,');
  const payload = base64Index !== -1 ? trimmed.slice(base64Index + 'base64,'.length).trim() : trimmed;
  if (payload && /^[A-Za-z0-9+/=]+$/.test(payload)) {
    try {
      const decoded = Buffer.from(payload, 'base64');
      if (decoded.length === 16) return decoded;
    } catch {
      // ignore
    }
  }
  if (pssh) {
    return extractKidFromPssh(pssh);
  }
  return null;
}
