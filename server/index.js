import { createApp, loadConfig } from './app.js';

const config = loadConfig();
if (!config.supabaseUrl || !config.anonKey) {
  console.error('SUPABASE_URL and SUPABASE_ANON_KEY are required');
  process.exit(1);
}

const server = createApp(config);
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.listen(config.port, '0.0.0.0', () => {
  console.log(JSON.stringify({ event: 'listening', port: config.port, allowlist: config.allowlist }));
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
