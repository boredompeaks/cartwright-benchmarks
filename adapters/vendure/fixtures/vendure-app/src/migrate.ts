import { runMigrations } from '@vendure/core';

import { config } from './vendure-config';

runMigrations(config)
  .then((migrations) => {
    // eslint-disable-next-line no-console
    console.log(`vendure migrations: ${migrations.length ? migrations.join(', ') : 'up to date'}`);
  })
  .catch((error) => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exit(1);
  });
