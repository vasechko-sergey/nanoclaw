/**
 * Looks at every batch that is not finished: queues clips the host lost sight
 * of, tells the owner that the batch is in or that the counting stands still,
 * and wakes the trainer when the clips are counted. Runs once a minute and after
 * every upload. It decides from the disk and form_batches alone, so it does not
 * matter when the host was last restarted.
 *
 * Once, not twice: each message has a fixed id, and is noted in form_batches
 * after it went out. If the host dies between the two, the message is sent again
 * under the same id: the app drops a line it has, and the trainer's session
 * refuses a second row with that id.
 */
import { log } from '../../log.js';
import { noteTold, unfinishedBatches, type FormBatch } from './batches.js';
import { clipDir, clipsOf, filmSeconds, lastMove, lastQueued, lastUpload, queuedDirs, requeueClip } from './clips.js';
import { sendLine, tellTrainer } from './trainer.js';
import { acceptedLine, readyMessage, STUCK_LINE } from './words.js';

/** No more uploads are expected after this long, and a counting that shows no sign of life for this long stands still. */
export const QUIET_MS = 30 * 60_000;

/** Each says whether the message went out. If not, the next sweep tries again. */
export interface FormChat {
  sendLine: (b: FormBatch, id: string, text: string) => Promise<boolean>;
  tellTrainer: (b: FormBatch, id: string, text: string) => Promise<boolean>;
}

let sweeping = false;

/** Never throws. A call during another one does nothing: the messages are sent with pauses in between. */
export async function sweepFormBatches(
  chat: FormChat = { sendLine, tellTrainer },
  now: number = Date.now(),
): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    for (const b of unfinishedBatches()) {
      try {
        await sweepBatch(b, chat, now);
      } catch (err) {
        log.error('Form batch sweep failed', { batch: b.batch, err });
      }
    }
  } catch (err) {
    log.error('Form sweep failed', { err });
  } finally {
    sweeping = false;
  }
}

async function sweepBatch(b: FormBatch, chat: FormChat, now: number): Promise<void> {
  const { person_key: person, batch } = b;
  const clips = clipsOf(person, batch);
  const uncounted = clips.filter((c) => c.state !== 'done' && c.state !== 'failed');
  for (const c of uncounted) {
    if (c.state !== 'lost') continue;
    log.warn('Form clip was not in the queue, queued again', { batch, n: c.n });
    requeueClip(person, batch, c.n);
  }
  const allHere = clips.length === b.of_count;

  if (uncounted.length > 0) {
    const queue = queuedDirs();
    if (allHere && !b.accepted) {
      const sent = await chat.sendLine(b, `form-accepted-${batch}`, acceptedLine(b.of_count, filmSeconds(queue)));
      if (sent) noteTold(b, { accepted: 1 });
    }
    // The service takes the oldest clip first: while it works on another batch, this one is waiting, not stuck.
    const moved = Math.max(lastQueued(), lastMove([...queue, ...clips.map((c) => clipDir(person, batch, c.n))]));
    if (!b.stuck_told && now - moved >= QUIET_MS) {
      log.warn('Form counting stands still', { batch, uncounted: uncounted.length });
      if (await chat.sendLine(b, `form-stuck-${batch}`, STUCK_LINE)) noteTold(b, { stuck_told: 1 });
    }
    return;
  }

  if (clips.length <= b.told_count) return; // no clip yet, or no new one since the trainer was told
  if (!allHere && now - lastUpload(person, batch) < QUIET_MS) return;
  // The owner's text goes once: with a late clip the trainer would answer the same question again.
  const message = readyMessage(batch, b.told_count === 0 ? b.text : '');
  if (await chat.tellTrainer(b, `form-ready-${batch}-${clips.length}`, message)) {
    noteTold(b, { told_count: clips.length });
    log.info('Form batch ready, trainer told', { batch, clips: clips.length, of: b.of_count });
  }
}
