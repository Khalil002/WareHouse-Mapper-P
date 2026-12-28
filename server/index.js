// Entry point: `node server/index.js` (or `npm start`).
import { createServer } from './app.js';

const { server, cfg, close } = await createServer().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
server.listen(cfg.port, cfg.host, () => {
  console.log(`WarehouseMapper on http://localhost:${cfg.port}${cfg.demoMode ? '  [demo mode]' : ''}${cfg.liveReload ? '  [live reload]' : ''}`);
});

// Finish the requests in progress before stopping (docker stop sends SIGTERM).
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    setTimeout(() => process.exit(1), 8000).unref();
    await close().catch((e) => console.error(e.message));
    process.exit(0);
  });
}
