import { bootstrap, bootstrapWorker } from '@vendure/core';
import { config } from './vendure-config';
// one image, two roles (Vendure's documented server + worker deployment)
if (process.env.VENDURE_WORKER === '1') bootstrapWorker(config).then((w) => w.startJobQueue()).catch((e) => { console.error(e); process.exit(1); });
else bootstrap(config).catch((e) => { console.error(e); process.exit(1); });
