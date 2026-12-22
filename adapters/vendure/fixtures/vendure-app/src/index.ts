import { bootstrap, bootstrapWorker } from '@vendure/core';

import { config } from './vendure-config';

/**
 * One image, two processes:
 *   VENDURE_WORKER=0 -> API server (Shop API, Admin API, health endpoint)
 *   VENDURE_WORKER=1 -> worker (job queue, scheduler)
 */
async function main(): Promise<void> {
  if (process.env.VENDURE_WORKER === '1') {
    const worker = await bootstrapWorker(config);
    await worker.startJobQueue();
    process.on('SIGTERM', () => void worker.stopJobQueue());
    process.on('SIGINT', () => void worker.stopJobQueue());
    return;
  }
  const app = await bootstrap(config);
  await app.listen();
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error);
  process.exit(1);
});
