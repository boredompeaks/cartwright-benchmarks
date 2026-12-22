import { bootstrap, bootstrapWorker } from '@vendure/core';

import { config } from './vendure-config';

/**
 * One image, two processes:
 *   VENDURE_WORKER=0 -> API server (Shop API, Admin API, health endpoint)
 *   VENDURE_WORKER=1 -> worker (job queue, scheduler)
 *
 * `bootstrap()` starts the HTTP listener itself (see the official docs example
 * and BootstrapOptions.onBeforeAppListen); calling Nest's `app.listen()` again
 * would double-bind the port. The returned Nest application is kept so SIGTERM
 * can close it cleanly.
 */
async function main(): Promise<void> {
  if (process.env.VENDURE_WORKER === '1') {
    const worker = await bootstrapWorker(config);
    await worker.startJobQueue();
    const shutdown = () => {
      void worker.app.close().finally(() => process.exit(0));
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    return;
  }

  const app = await bootstrap(config);
  const shutdown = () => {
    void app.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error);
  process.exit(1);
});
