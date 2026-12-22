import {
  DefaultJobQueuePlugin,
  DefaultSchedulerPlugin,
  DefaultSearchPlugin,
  VendureConfig,
} from '@vendure/core';
import { AssetServerPlugin } from '@vendure/asset-server-plugin';

import { mockGatewayPaymentHandler } from './payment/mock-gateway-payment-handler';
import { InitialSchema1797920965146 } from './migrations/1797920965146-initial-schema';

const port = Number(process.env.PORT || 3000);

/**
 * Production Vendure configuration for the benchmark stack.
 *
 * - bearer session tokens (the adapter reads the vendure-auth-token header)
 * - database-backed search (no Elasticsearch in this stack)
 * - database job queue and scheduler (Redis is used for the worker's cache)
 * - the benchmark-only mock gateway payment handler
 * - no dashboard build and no dev server
 */
export const config: VendureConfig = {
  apiOptions: {
    port,
    hostname: '0.0.0.0',
    shopApiPath: 'shop-api',
    adminApiPath: 'admin-api',
    cors: { origin: true, credentials: true },
    introspection: true,
  },
  authOptions: {
    tokenMethod: 'bearer',
    requireVerification: false,
    sessionDuration: '2h',
    superadminCredentials: {
      identifier: process.env.SUPERADMIN_USERNAME || 'superadmin',
      password: process.env.SUPERADMIN_PASSWORD || 'superadmin',
    },
    cookieOptions: {
      secret: process.env.COOKIE_SECRET || 'bench-cookie-secret',
    },
  },
  dbConnectionOptions: {
    type: 'postgres',
    host: process.env.DB_HOST || 'postgres',
    port: Number(process.env.DB_PORT || 5432),
    username: process.env.DB_USERNAME || 'vendure',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'vendure',
    schema: process.env.DB_SCHEMA || 'public',
    synchronize: false,
    migrations: [InitialSchema1797920965146],
    extra: {
      max: Number(process.env.DB_POOL_SIZE || 10),
    },
  },
  paymentOptions: {
    paymentMethodHandlers: [mockGatewayPaymentHandler],
  },
  plugins: [
    AssetServerPlugin.init({
      route: 'assets',
      assetUploadDir: process.env.ASSET_UPLOAD_DIR || './assets',
      assetUrlPrefix: `http://localhost:${port}/assets/`,
    }),
    DefaultSearchPlugin,
    DefaultJobQueuePlugin,
    DefaultSchedulerPlugin,
  ],
};
