import { serve, upgradeWebSocket } from '@hono/node-server';
import { WebSocketServer } from 'ws';

import { app } from './app.js';
import { activityRealtimeHub } from './realtime.js';
import { checkTrackingMonitor } from './services/stream-health-monitor.js';

app.get('/realtime/activities', upgradeWebSocket(() => {
  let authenticated = false;
  let authenticationTimer: NodeJS.Timeout | undefined;
  return {
    onOpen(_event, ws) {
      authenticationTimer = setTimeout(() => {
        ws.close(4001, 'Authentication timeout');
      }, 10_000);
    },
    async onMessage(event, ws) {
      let message: { type?: string; token?: string };
      try {
        message = JSON.parse(String(event.data)) as { type?: string; token?: string };
      } catch {
        ws.close(4000, 'Invalid message');
        return;
      }

      if (!authenticated) {
        if (message.type !== 'auth' || !message.token) {
          ws.close(4001, 'Authentication required');
          return;
        }
        authenticated = await activityRealtimeHub.authenticateAndSubscribe(ws, message.token);
        if (authenticated && authenticationTimer) clearTimeout(authenticationTimer);
        return;
      }

      if (message.type === 'pong') return;
    },
    onClose(_event, ws) {
      if (authenticationTimer) clearTimeout(authenticationTimer);
      activityRealtimeHub.unsubscribe(ws);
    },
    onError(_event, ws) {
      if (authenticationTimer) clearTimeout(authenticationTimer);
      activityRealtimeHub.unsubscribe(ws);
    },
  };
}));

const port = Number(process.env.PORT ?? 8787);
const websocketServer = new WebSocketServer({ noServer: true });
const server = serve({ fetch: app.fetch, port, websocket: { server: websocketServer } }, (info) => {
  console.log(`WhoAped API listening on http://localhost:${info.port}`);
});

let monitoring = false;
const monitorTimer = process.env.NODE_ENV === 'production' ? setInterval(() => {
  if (monitoring) return;
  monitoring = true;
  void checkTrackingMonitor()
    .catch(() => console.warn('solana_tracking_monitor_failed'))
    .finally(() => { monitoring = false; });
}, 30_000) : undefined;

const shutdown = () => {
  clearInterval(monitorTimer);
  activityRealtimeHub.stop().finally(() => {
    websocketServer.close();
    server.close();
  });
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
