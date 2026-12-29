// The host sweep is what retries the messages and readies a batch once the uploads are over.
import { expect, it, vi } from 'vitest';

vi.mock('./sweep.js', () => ({ sweepFormBatches: vi.fn(async () => {}) }));
vi.mock('../../db/sessions.js', async () => ({
  ...(await vi.importActual<object>('../../db/sessions.js')),
  getActiveSessions: () => [],
}));
vi.mock('../summary-notify/sweep.js', () => ({ runSummaryNotify: vi.fn() }));

import { closeDb, initTestDb } from '../../db/index.js';
import { startHostSweep, stopHostSweep } from '../../host-sweep.js';
import { sweepFormBatches } from './sweep.js';

it('the host sweep looks at the batches', async () => {
  initTestDb();
  startHostSweep();
  try {
    await vi.waitFor(() => expect(sweepFormBatches).toHaveBeenCalled());
  } finally {
    stopHostSweep();
    closeDb();
  }
});
