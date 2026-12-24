// Vendure 3.6 production config for the benchmark: bearer sessions, Postgres, the database search index, the database
// job queue and scheduler (Vendure's defaults, no Redis), no dashboard. Schema comes from Vendure's own entities: the seed
// step runs once with DB_SYNCHRONIZE=1 on an empty database; server and worker always start with synchronize off.
import { DefaultJobQueuePlugin, DefaultSchedulerPlugin, DefaultSearchPlugin, VendureConfig } from '@vendure/core';
import { BenchGatewayPlugin } from './plugins/bench-gateway';

export const config: VendureConfig = {
  apiOptions: { port: Number(process.env.PORT || 3000), hostname: '0.0.0.0', shopApiPath: 'shop-api', adminApiPath: 'admin-api' },
  authOptions: {
    tokenMethod: 'bearer',
    requireVerification: false,
    superadminCredentials: { identifier: process.env.SUPERADMIN_USERNAME || 'superadmin', password: process.env.SUPERADMIN_PASSWORD as string },
    cookieOptions: { secret: process.env.COOKIE_SECRET as string },
  },
  dbConnectionOptions: {
    type: 'postgres', host: '127.0.0.1', port: 5432, username: 'vendure', password: process.env.DB_PASSWORD, database: 'vendure',
    synchronize: process.env.DB_SYNCHRONIZE === '1', migrations: [], logging: false,
  },
  paymentOptions: { paymentMethodHandlers: [] },
  plugins: [DefaultSearchPlugin.init({ bufferUpdates: false, indexStockStatus: true }), DefaultJobQueuePlugin.init({}), DefaultSchedulerPlugin.init({}), BenchGatewayPlugin],
};
