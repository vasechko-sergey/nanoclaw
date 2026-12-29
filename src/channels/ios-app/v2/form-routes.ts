/**
 * Workout clips for the technique review.
 *
 *   POST /ios/form/batch  {"batch","of","text"}                        opens a batch
 *   POST /ios/form/clip?batch=&n=&shot_at=&duration=&sha256=  <file>   one clip
 *   GET  /ios/form/batch?batch=                                        what is here
 *
 * All three answer {"ok":true,"of":10,"have":[1,2]}, or {"error":"<word>"}.
 * Who asks comes from the token (http-handler.ts checks it), never from the
 * request: with it a batch of another person is an unknown one.
 */
import type http from 'node:http';

import { getBatch, openBatch, type FormBatch } from '../../../modules/form-check/batches.js';
import { batchName, clipNumber, clipsOf, MAX_CLIPS } from '../../../modules/form-check/clips.js';
import { receiveClip } from '../../../modules/form-check/receive.js';
import { answerJson, readBody } from './http-body.js';

const MAX_TEXT_CHARS = 4000;
const MAX_SECONDS = 3600;

const STATUS = {
  bad_request: 400,
  no_trainer: 403,
  unknown_batch: 404,
  too_big: 413,
  checksum: 422,
  internal: 500,
  no_space: 507,
} as const;

class Refused extends Error {
  constructor(readonly word: keyof typeof STATUS) {
    super(word);
  }
}

export interface FormRouteDeps {
  /** May this device's person use the trainer? */
  hasTrainer: (platformId: string) => boolean;
  /** A clip has arrived. */
  onStored: () => void;
  /** Free bytes on the disk of a folder. Tests set it. */
  freeBytes?: (dir: string) => Promise<number>;
  logWarn: (msg: string, ctx?: Record<string, unknown>) => void;
}

interface Caller {
  platform_id: string;
  person_key: string;
}

export type FormRoutes = (req: http.IncomingMessage, res: http.ServerResponse, url: URL, who: Caller) => void;

export function createFormRoutes(deps: FormRouteDeps): FormRoutes {
  async function open(req: http.IncomingMessage, who: Caller): Promise<FormBatch> {
    let body: { batch?: unknown; of?: unknown; text?: unknown } | null;
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      throw new Refused('bad_request');
    }
    const batch = batchName(body?.batch);
    const of = body?.of;
    const text = body?.text ?? '';
    if (!batch || typeof of !== 'number' || !Number.isInteger(of) || of < 1 || of > MAX_CLIPS) {
      throw new Refused('bad_request');
    }
    if (typeof text !== 'string' || text.length > MAX_TEXT_CHARS) throw new Refused('bad_request');
    return openBatch({
      person_key: who.person_key,
      batch,
      platform_id: who.platform_id,
      of_count: of,
      text: text.trim(),
    });
  }

  function find(url: URL, who: Caller): FormBatch {
    const batch = batchName(url.searchParams.get('batch'));
    if (!batch) throw new Refused('bad_request');
    const found = getBatch(who.person_key, batch);
    if (!found) throw new Refused('unknown_batch');
    return found;
  }

  async function take(req: http.IncomingMessage, url: URL, who: Caller): Promise<FormBatch> {
    const n = clipNumber(url.searchParams.get('n'));
    const shotAt = url.searchParams.get('shot_at') ?? '';
    const duration = Number(url.searchParams.get('duration'));
    const sha256 = url.searchParams.get('sha256') ?? '';
    const wellFormed =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(shotAt) &&
      !Number.isNaN(Date.parse(shotAt)) &&
      duration > 0 &&
      duration <= MAX_SECONDS &&
      /^[0-9a-f]{64}$/.test(sha256);
    if (n === null || !wellFormed) throw new Refused('bad_request');
    const batch = find(url, who);
    if (n > batch.of_count) throw new Refused('bad_request');

    const length = req.headers['content-length'];
    const verdict = await receiveClip(
      req,
      {
        person: who.person_key,
        batch: batch.batch,
        n,
        meta: { shot_at: shotAt, duration },
        sha256,
        bytes: length === undefined ? null : Number(length),
      },
      deps.freeBytes,
    );
    if (verdict !== 'stored') throw new Refused(verdict === 'empty' ? 'bad_request' : verdict);
    deps.onStored();
    return batch;
  }

  return (req, res, url, who) => {
    const send = (status: number, body: object): void => answerJson(req, res, status, body);
    const run = async (): Promise<FormBatch | null> => {
      const route = `${req.method} ${url.pathname}`;
      if (!['POST /ios/form/batch', 'POST /ios/form/clip', 'GET /ios/form/batch'].includes(route)) return null;
      if (!deps.hasTrainer(who.platform_id)) throw new Refused('no_trainer');
      if (route === 'POST /ios/form/batch') return open(req, who);
      return route === 'POST /ios/form/clip' ? take(req, url, who) : find(url, who);
    };
    run()
      .then((b) => {
        if (!b) return send(404, { error: 'not found' });
        send(200, { ok: true, of: b.of_count, have: clipsOf(b.person_key, b.batch).map((c) => c.n) });
      })
      .catch((err: unknown) => {
        // The connection went before the body was in: an everyday thing on a phone, not a fault here.
        const cut = !(err instanceof Refused) && !req.complete && req.socket.destroyed;
        const word = err instanceof Refused ? err.word : 'internal';
        // No personal data here: the name of the batch is enough to find it.
        deps.logWarn('form clip refused', {
          word: cut ? 'cut' : word,
          batch: batchName(url.searchParams.get('batch')),
          n: clipNumber(url.searchParams.get('n')),
          ...(word === 'internal' && !cut ? { err: String(err) } : {}),
        });
        // A cut connection has nobody left to answer.
        if (!req.socket.destroyed && !res.headersSent) send(STATUS[word], { error: word });
      });
  };
}
