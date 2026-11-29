import type { Server } from 'node:http';
import { closeDatabase } from './db.js';
import { ParsedStreamSupervisor } from './services/stream-supervisor.js';
import { syncKolscanDiscovery } from './services/kolscan-discovery.js';
import { listenWorkerHealth, workerHealthPorts } from './services/worker-health.js';

const supervisor = new ParsedStreamSupervisor();
const healthServers: Server[] = [];
let ready = false;
let stopping = false;
let discoveryTimer: NodeJS.Timeout | undefined;

const shutdown = async (exitCode = 0) => {
  if (stopping) return;
  stopping = true;
  ready = false;
  clearInterval(discoveryTimer);
  supervisor.stop();
  for (const server of healthServers) server.close();
  await closeDatabase().catch(() => console.error('Failed to close the worker database connection'));
  process.exitCode = exitCode;
};
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });

const refreshDiscovery = () => {
  void syncKolscanDiscovery()
    .then(result => { if (!result.skipped) console.log(`Kolscan Discovery updated: ${result.count} profiles`); })
    .catch(error => console.error('Kolscan Discovery refresh failed', error));
};
try {
  // Open listeners before MongoDB initialization. Until the first plan loads,
  // HTTP probes receive 503 instead of a misleading success or a silent timeout.
  for (const port of workerHealthPorts()) {
    const server = await listenWorkerHealth(port, () => ready && supervisor.isHealthy());
    if (stopping) { server.close(); break; }
    healthServers.push(server);
    console.info('Stream worker health endpoint listening', { port });
  }
  if (!stopping) {
    await supervisor.start();
    if (!stopping) {
      ready = true;
      console.info('Stream worker ready');
      refreshDiscovery();
      discoveryTimer = setInterval(refreshDiscovery, 60 * 60 * 1000);
    }
  }
} catch (error) {
  // Do not log connection errors or URLs that could contain credentials.
  console.error('Stream worker startup failed', { reason: error instanceof Error ? error.name : 'UnknownError' });
  await shutdown(1);
}
