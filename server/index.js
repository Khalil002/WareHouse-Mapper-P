// Entry point: `node server/index.js` (or `npm start`).
import { createServer } from './app.js';

const { server, cfg, auth } = createServer();
server.listen(cfg.port, cfg.host, () => {
  console.log(`WarehouseMapper on http://localhost:${cfg.port}${cfg.demoMode ? '  [demo mode]' : ''}${cfg.liveReload ? '  [live reload]' : ''}`);
});

// Finish in-flight requests and flush pending writes on shutdown (docker stop sends SIGTERM).
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    auth.flush();
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
