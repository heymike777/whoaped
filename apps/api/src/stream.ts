import type { Server } from 'node:http';
import { closeDatabase } from './db.js';
import { ParsedStreamSupervisor } from './services/stream-supervisor.js';
import { syncKolscanDiscovery } from './services/kolscan-discovery.js';
import { listenWorkerHealth, workerHealthPorts } from './services/worker-health.js';
import { publishWorkerHeartbeat, WORKER_HEARTBEAT_MS } from './services/stream-health-monitor.js';

const supervisor = new ParsedStreamSupervisor();
const healthServers: Server[] = [];
let ready = false;
let stopping = false;
let discoveryTimer: NodeJS.Timeout | undefined;
let heartbeatTimer: NodeJS.Timeout | undefined;
let heartbeatInProgress = false;

const shutdown = async (exitCode = 0) => {
  if (stopping) return;
  stopping = true;
  ready = false;
  clearInterval(discoveryTimer);
  clearInterval(heartbeatTimer);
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
const publishHeartbeat = () => {
  if (stopping || heartbeatInProgress) return;
  heartbeatInProgress = true;
  void publishWorkerHeartbeat(supervisor.isHealthy(), supervisor.isRecovering(), new Date(), supervisor.liveActivity())
    .catch(() => console.warn('solana_stream_heartbeat_failed'))
    .finally(() => { heartbeatInProgress = false; });
};
try {
  // Open listeners before MongoDB initialization. Until the first plan loads,
  // HTTP probes receive 503 instead of a misleading success or a silent timeout.
  // After that, deployment probes must not wait for Helius: the old worker may
  // hold the upstream connection until DigitalOcean finishes rolling over.
  for (const port of workerHealthPorts()) {
    const server = await listenWorkerHealth(port,
      () => ready && supervisor.isReadyForDeployment(),
      () => supervisor.isHealthy());
    if (stopping) { server.close(); break; }
    healthServers.push(server);
    console.info('Stream worker health endpoint listening', { port });
  }
  if (!stopping) {
    await supervisor.start();
    if (!stopping) {
      ready = true;
      console.info('Stream worker ready');
      publishHeartbeat();
      heartbeatTimer = setInterval(publishHeartbeat, WORKER_HEARTBEAT_MS);
      refreshDiscovery();
      discoveryTimer = setInterval(refreshDiscovery, 60 * 60 * 1000);
    }
  }
} catch (error) {
  // Do not log connection errors or URLs that could contain credentials.
  console.error('Stream worker startup failed', { reason: error instanceof Error ? error.name : 'UnknownError' });
  await shutdown(1);
}
