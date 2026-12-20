import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { listenWorkerHealth, workerHealthPorts } from '../services/worker-health.js';

let server: Server | undefined;
afterEach(async () => {
  if (!server) return;
  await new Promise<void>(resolve => server?.close(() => resolve()));
  server = undefined;
});

describe('worker health', () => {
  it('keeps the configured and shared image probe ports without binding any port twice', () => {
    expect(workerHealthPorts('8080')).toEqual([8080, 8787]);
    expect(workerHealthPorts('8787')).toEqual([8787, 8080]);
    expect(workerHealthPorts('9000')).toEqual([9000, 8080, 8787]);
    expect(workerHealthPorts('invalid')).toEqual([8080, 8787]);
  });

  it('answers probes before startup completes but only returns 200 while ready', async () => {
    let ready = false;
    let tracking = false;
    server = await listenWorkerHealth(0, () => ready, () => tracking);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
    expect(address.address).toBe('0.0.0.0');
    const base = `http://127.0.0.1:${address.port}`;
    const probe = async (path: string) => {
      const response = await fetch(base + path);
      expect(response.headers.get('content-type')).toBe('application/json');
      return [response.status, await response.json()];
    };
    expect(await probe('/health')).toEqual([503, { ok: false }]);
    expect(await probe('/')).toEqual([503, { ok: false }]);
    expect(await probe('/health/tracking')).toEqual([503, { ok: false }]);
    ready = true;
    expect(await probe('/health')).toEqual([200, { ok: true }]);
    expect(await probe('/')).toEqual([200, { ok: true }]);
    expect(await probe('/health/tracking')).toEqual([503, { ok: false }]);
    tracking = true;
    expect(await probe('/health/tracking')).toEqual([200, { ok: true }]);
    const missing = await fetch(base + '/other');
    expect(missing.status).toBe(404);
    await missing.text();
    ready = false;
    expect(await probe('/health')).toEqual([503, { ok: false }]);
    expect(await probe('/health/tracking')).toEqual([503, { ok: false }]);
  });
});
