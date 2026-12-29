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

/**
 * Answers once the body has run out. With `Connection: close`, which is what
 * nginx sends by default, Node drops the socket as soon as the answer is
 * written: bytes still on their way turn that into a reset, and the answer is
 * lost with it. A client that breaks off meanwhile gets nothing, and needs nothing.
 */
export function answerJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: object): void {
  const answer = (): void => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  };
  if (req.complete) return answer();
  req.once('end', answer);
  req.resume();
}
