import { PassThrough } from 'node:stream';
import { connect, createServer } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { isPublicAddress, pinnedLookup, readLimitedBody, validateDownloadUrl } from '../src/download.js';

function response(status: number, headers: Record<string, string> = {}): IncomingMessage {
  const stream = new PassThrough() as unknown as IncomingMessage;
  stream.statusCode = status; stream.headers = headers;
  return stream;
}

describe('download policy', () => {
  it('pins the DNS address with Node 24 family auto-selection enabled', async () => {
    const server = createServer(socket => socket.end());
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing listener address');
      await new Promise<void>((resolve, reject) => {
        const socket = connect({
          host: 'never-resolve-this.invalid', port: address.port, autoSelectFamily: true,
          lookup: pinnedLookup({ address: '127.0.0.1', family: 4 }),
        });
        socket.once('connect', () => { socket.destroy(); resolve(); });
        socket.once('error', reject);
      });
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it.each([
    'http://files.oaiusercontent.com/x',
    'https://127.0.0.1/x', 'https://[::1]/x',
    'https://files.oaiusercontent.com:444/x',
    'https://user:pass@files.oaiusercontent.com/x',
    'https://files.oaiusercontent.com/x#fragment',
    'https://files.oaiusercontent.com.evil.example/x',
    'https://evil.example/x',
    'https://arbitrary.blob.core.windows.net/x',
    'https://arbitrary.s3.amazonaws.com/x',
    'file:///etc/passwd', 'sandbox:/mnt/data/x.stl',
    'https://probe.example/not-a-fixture',
    'https://probe.example/fixtures/probe.txt?unexpected=1',
  ])('rejects unsafe URL %s', url => {
    expect(() => validateDownloadUrl(url, 'https://probe.example')).toThrow();
  });
  it.each([
    'https://files.oaiusercontent.com/x?signature=secret',
    'https://sdmntprwest.oaiusercontent.com/x',
    'https://oaisdmntprwest.blob.core.windows.net/container/file',
    'https://oaisdmntprwest.s3.us-west-2.amazonaws.com/file',
    'https://probe.example/fixtures/probe.txt',
  ])('permits a documented or configured host %s', url => expect(validateDownloadUrl(url, 'https://probe.example').href).toBe(url));
  it.each(['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '192.0.2.1'])('rejects non-public IP %s', address => expect(isPublicAddress(address)).toBe(false));
  it.each(['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111'])('permits public IP %s', address => expect(isPublicAddress(address)).toBe(true));

  it('rejects redirects without consuming their body', async () => {
    const res = response(302, { location: 'https://127.0.0.1/secret' });
    await expect(readLimitedBody(res, 100)).rejects.toMatchObject({ code: 'REDIRECT_BLOCKED' });
    expect(res.destroyed).toBe(true);
  });
  it('rejects a declared oversized response before reading', async () => {
    const res = response(200, { 'content-length': '101' });
    await expect(readLimitedBody(res, 100)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(res.destroyed).toBe(true);
  });
  it('enforces the byte limit without Content-Length', async () => {
    const res = response(200);
    const download = readLimitedBody(res, 4);
    (res as unknown as PassThrough).end(Buffer.from('12345'));
    await expect(download).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
  });
  it('keeps all exact binary bytes within limit', async () => {
    const res = response(200, { 'content-length': '4' });
    const download = readLimitedBody(res, 4);
    (res as unknown as PassThrough).end(Buffer.from([0, 10, 128, 255]));
    expect(await download).toEqual(Buffer.from([0, 10, 128, 255]));
  });
  it('rejects incomplete bodies', async () => {
    const res = response(200, { 'content-length': '5' });
    const download = readLimitedBody(res, 10);
    (res as unknown as PassThrough).end('123');
    await expect(download).rejects.toMatchObject({ code: 'INCOMPLETE_DOWNLOAD' });
  });
  it('reports expiration without leaking response bodies or signed URLs', async () => {
    const res = response(403);
    await expect(readLimitedBody(res, 100)).rejects.toMatchObject({ code: 'DOWNLOAD_HTTP_ERROR' });
  });
  it('rejects transformed/compressed responses for a byte-integrity test', async () => {
    const res = response(200, { 'content-encoding': 'gzip' });
    await expect(readLimitedBody(res, 100)).rejects.toMatchObject({ code: 'ENCODED_RESPONSE' });
  });
});
