'use strict';

const { createGateway } = require('./lib/gateway');

function main() {
  const gateway = createGateway();
  const { host, port } = gateway.config;

  gateway.server.listen(port, host, () => {
    console.log(`mock-gateway listening on http://${host}:${port}`);
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`mock-gateway shutting down (${signal})`);
    gateway.close().then(() => process.exit(0));
    // Do not let a stuck connection block shutdown forever.
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return gateway;
}

if (require.main === module) main();

module.exports = { main };
