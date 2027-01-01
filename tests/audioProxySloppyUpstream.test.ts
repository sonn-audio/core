import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { test } from './testHarness';
import { AudioProxyHandler } from '../src/adapters/http/streams/audioProxyHandler';

// A radio server whose status line ends in a bare `\n` instead of `\r\n` (RADIO BOB! via
// streamabc). `fetch` refuses the reply; curl and ffmpeg play it, so the proxy should too.

async function startSloppyStation(payload: Buffer): Promise<{ url: string; close: () => Promise<void> }> {
  const server = net.createServer((socket) => {
    socket.once('data', (request) => {
      const path = request.toString('latin1').split(' ')[1] ?? '/';
      if (path === '/tag') {
        // The first hop is well-formed and sends the client on, as the real one does.
        socket.end('HTTP/1.1 302 Found\r\nLocation: /stream\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      socket.write('HTTP/1.1 200 OK\nContent-Type: audio/mpeg\r\nAccept-Ranges: none\r\nConnection: close\r\n\r\n');
      socket.end(payload);
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/tag`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('audio proxy: a station whose status line lacks its CR still plays', async () => {
  const payload = Buffer.alloc(64 * 1024, 0x41);
  const station = await startSloppyStation(payload);
  const zoneManager = { inputs: { updateRadioMetadata: () => undefined } };
  const handler = new AudioProxyHandler(zoneManager as never);
  const proxy = http.createServer((req, res) => void handler.handle(req, res));
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const port = (proxy.address() as AddressInfo).port;
  try {
    const res = await new Promise<{ status: number; type?: string; body: Buffer }>((resolve, reject) => {
      const path = `/streams/proxy?u=${encodeURIComponent(station.url)}`;
      const req = http.get({ host: '127.0.0.1', port, path }, (reply) => {
        const chunks: Buffer[] = [];
        let received = 0;
        reply.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          received += chunk.length;
          if (received >= payload.length) {
            req.destroy();
            resolve({ status: reply.statusCode ?? 0, type: reply.headers['content-type'], body: Buffer.concat(chunks) });
          }
        });
        // A refused reply (the 502 this used to be) ends without the payload: finish on it too.
        reply.on('end', () =>
          resolve({ status: reply.statusCode ?? 0, type: reply.headers['content-type'], body: Buffer.concat(chunks) }),
        );
        reply.on('error', () => undefined);
      });
      req.on('error', reject);
    });
    assert.equal(res.status, 200);
    assert.equal(res.type, 'audio/mpeg');
    assert.ok(res.body.subarray(0, payload.length).equals(payload));
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await station.close();
  }
});
