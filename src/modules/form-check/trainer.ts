/** The way into the chat with the trainer: who has one, a line of the host's own, a message that wakes him. */
import { adapterRouteToAgent } from '../../adapter-route.js';
import { getAgentGroupByFolder } from '../../db/agent-groups.js';
import { getMessagingGroupByPlatform } from '../../db/messaging-groups.js';
import { getDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import { canAccessAgentGroup } from '../permissions/access.js';
import type { FormBatch } from './batches.js';
import { TRAINER } from './clips.js';

const CHANNEL = 'ios-app-v2';

/** The check a chat message to the trainer goes through (the access gate), without its traces for a stranger. */
export function hasTrainer(platformId: string): boolean {
  const mg = getMessagingGroupByPlatform(CHANNEL, platformId);
  const trainer = getAgentGroupByFolder(TRAINER);
  if (!mg || !trainer) return false;
  return mg.unknown_sender_policy === 'public' || canAccessAgentGroup(platformId, trainer.id).allowed;
}

/**
 * A line in the trainer's chat, written by the host, without the model. It goes
 * to the adapter's own queue (transport.db), which keeps it until the phone
 * confirms the id. Not through the session's outbound.db: that file belongs to
 * the container, which may be running.
 */
export async function sendLine(b: FormBatch, id: string, text: string): Promise<boolean> {
  const content = JSON.stringify({ id, text });
  const trainer = getAgentGroupByFolder(TRAINER);
  const sent = await getDeliveryAdapter()?.deliver(
    CHANNEL,
    b.platform_id,
    null,
    'chat',
    content,
    undefined,
    trainer?.id,
  );
  return sent === id; // undefined: the app's channel is not up
}

/**
 * A message into the trainer's chat session, by the same way as the owner's own:
 * it finds the session and wakes the container. Nothing on this way goes to the
 * app, and `sender` tells the trainer that the owner did not write it.
 */
export async function tellTrainer(b: FormBatch, id: string, text: string): Promise<boolean> {
  try {
    const { delivered, reason } = await adapterRouteToAgent(
      {
        channelType: CHANNEL,
        platformId: b.platform_id,
        threadId: null,
        message: {
          id,
          kind: 'chat',
          content: JSON.stringify({ text, sender: 'system', senderId: b.platform_id }),
          timestamp: new Date().toISOString(),
        },
      },
      TRAINER,
    );
    if (!delivered) log.warn('Trainer not told about a form batch', { batch: b.batch, reason });
    return delivered;
  } catch (err) {
    // The row is there: the host died before it noted so. The host sweep wakes the container for it.
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return true;
    throw err;
  }
}
