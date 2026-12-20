import { createServer, type Server } from 'node:http';

const DEFAULT_WORKER_PORT = 8080;
// The API and worker share one image, whose Dockerfile exposes the API port.
// Workers are not publicly routed, but a deployment probe can target either port.
const SHARED_IMAGE_PORT = 8787;

export function workerHealthPorts(port = process.env.PORT): number[] {
  const configured = Number(port);
  const primary = Number.isInteger(configured) && configured > 0 && configured <= 65535 ? configured : DEFAULT_WORKER_PORT;
  return [...new Set([primary, DEFAULT_WORKER_PORT, SHARED_IMAGE_PORT])];
}

export async function listenWorkerHealth(port: number, isReady: () => boolean, isTrackingHealthy: () => boolean = isReady): Promise<Server> {
  const server = createServer((request, response) => {
    if (request.url !== '/health' && request.url !== '/' && request.url !== '/health/tracking') {
      response.writeHead(404).end();
      return;
    }
    const ok = isReady() && (request.url !== '/health/tracking' || isTrackingHealthy());
    response.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ok }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return server;
}
