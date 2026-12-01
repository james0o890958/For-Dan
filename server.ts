import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { runPendingMigrations } from './server/migrate';
import { createApiApp } from './server/app';

const PORT =
  Number(process.env.DEFAULT_APP_PORT) ||
  (process.env.PORT && process.env.PORT !== process.env.NGINX_PORT
    ? Number(process.env.PORT)
    : 3000);
const HOST = '0.0.0.0';

async function startServer() {
  try {
    const migrationResult = await runPendingMigrations();
    console.log('Database migrations applied successfully:', migrationResult);
  } catch (migErr) {
    console.error('Database migration note (continuing startup):', migErr);
  }

  const app = createApiApp();
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: { server: httpServer },
        watch: null,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  httpServer.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
