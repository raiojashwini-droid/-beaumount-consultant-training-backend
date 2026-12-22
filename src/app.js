'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const env = require('./config/environment');
const routes = require('./routes');
const { apiLimiter } = require('./core/middleware/rateLimiter');
const { corsAllowList } = require('./core/middleware/cors');
const { errorHandler, notFoundHandler } = require('./core/errors/errorHandler');

function createApp() {
  const app = express();

  app.disable('x-powered-by');
  // Set TRUST_PROXY=1 only when running behind exactly one reverse proxy. Trusting X-Forwarded-For without a
  // proxy would let callers spoof their IP (affecting rate limiting and audit logs).
  if (env.trustProxy) app.set('trust proxy', 1);
  app.use(
    helmet(
      env.isProduction
        ? undefined
        : {
            contentSecurityPolicy: {
              directives: {
                upgradeInsecureRequests: null,
              },
            },
          }
    )
  );
  app.use(express.json({ limit: '200kb' }));
  // API responses contain tenant data: never cache them in shared caches.
  app.use('/api', corsAllowList, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', apiLimiter, routes);

  // Serve built frontend (same origin as /api) when present.
  const frontendDist = path.resolve(__dirname, '../../frontend/dist');
  const frontendIndex = path.join(frontendDist, 'index.html');
  if (fs.existsSync(frontendIndex)) {
    app.use(express.static(frontendDist));
    app.get(/^(?!\/api(?:\/|$)).*/, (req, res) => {
      res.sendFile(frontendIndex);
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
