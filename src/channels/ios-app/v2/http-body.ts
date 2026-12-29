import type http from 'node:http';

/** Reads a small text body. Not for files: it is held in memory, 2 MB at most. */
export function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      raw += c;
      // Guard: cap at ~2 MB so a misbehaving client can't OOM the host.
      if (raw.length > 2_000_000) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}
