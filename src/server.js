'use strict';

const env = require('./config/environment');
const { createApp } = require('./app');
const { getPrisma, closeDb } = require('./config/database');
const { loadRolePermissionsFromDb } = require('./core/middleware/authorize');
const scheduler = require('./modules/consulting/jobs/scheduler');

let server;

async function start() {
  try {
    await getPrisma().$queryRaw`SELECT 1`;
    await loadRolePermissionsFromDb();
    console.log(`Database connected: ${env.db.database} (${env.db.host}:${env.db.port})`);
  } catch (err) {
    console.error(`Database connection failed (${env.db.host}:${env.db.port}/${env.db.database}): ${err.message}`);
    await closeDb();
    process.exit(1);
  }

  server = createApp().listen(env.port, () => {
    console.log(`Beaumont API listening on port ${env.port} (${env.nodeEnv})`);
    scheduler.start();
  });

  server.on('error', async (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${env.port} is already in use. Stop the existing server or change PORT in backend/.env.`);
    } else {
      console.error(`Server failed to start: ${err.message}`);
    }
    await scheduler.stop();
    await closeDb();
    process.exit(1);
  });
}

async function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  await scheduler.stop();
  if (!server) {
    await closeDb();
    process.exit(0);
  }
  server.close(async () => {
    await closeDb();
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
