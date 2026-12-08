import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Readable } from 'node:stream';

export const CLOUD_REQUEST_TIMEOUT = 60000;

export class CloudProxyConnectionError extends Error {
  constructor(cause) {
    super('无法通过所选代理建立云 API 连接', { cause });
    this.name = 'CloudProxyConnectionError';
  }
}

// REST and EC2 both use per-account agents, independent of global proxy and TLS defaults.
export function createCloudTransport(connect) {
  const agent = new https.Agent({
    keepAlive: true, maxSockets: 8, maxFreeSockets: 2, timeout: CLOUD_REQUEST_TIMEOUT, rejectUnauthorized: true, autoSelectFamily: true
  });
  const httpAgent = new http.Agent();
  httpAgent.createConnection = (_options, callback) => callback(new CloudProxyConnectionError());
  const pending = new Set();
  let disposed = false;
  if (connect) {
    agent.createConnection = (options, callback) => {
      let secured, complete = false;
      const finish = error => {
        if (complete) return;
        complete = true;
        clearTimeout(timer);
        pending.delete(finish);
        if (error) {
          secured?.destroy();
          callback(new CloudProxyConnectionError(error));
        } else callback(null, secured);
      };
      const timer = setTimeout(() => finish(Object.assign(new Error('Proxy connection timed out'), { code: 'ETIMEDOUT' })), CLOUD_REQUEST_TIMEOUT);
      timer.unref();
      pending.add(finish);
      if (disposed) {
        finish(new Error('Cloud transport closed'));
        return;
      }
      Promise.resolve().then(() => connect(options.host, Number(options.port) || 443, CLOUD_REQUEST_TIMEOUT)).then(socket => {
        if (complete) { socket.destroy(); return; }
        try {
          secured = tls.connect({ socket, servername: options.servername || options.host, rejectUnauthorized: true });
          secured.once('error', finish);
          secured.once('secureConnect', () => {
            secured.removeListener('error', finish);
            finish();
          });
        } catch (error) {
          socket.destroy();
          finish(error);
        }
      }, finish);
    };
  }

  function fetch(url, { method, headers, body, signal }) {
    return new Promise((resolve, reject) => {
      const request = https.request(url, { agent, method, headers: { 'Accept-Encoding': 'identity', ...headers }, signal }, incoming => {
        const status = incoming.statusCode;
        if ((status >= 300 && status < 400) || status < 200) {
          incoming.destroy();
          reject(new Error('Unexpected cloud API response status'));
          return;
        }
        const stream = [204, 205].includes(status) ? null : Readable.toWeb(incoming);
        if (!stream) incoming.resume();
        resolve(new Response(stream, { status, headers: incoming.headers }));
      });
      request.on('error', reject);
      request.end(body instanceof URLSearchParams ? body.toString() : body);
    });
  }

  return { agent, httpAgent, fetch, dispose() {
    disposed = true;
    for (const finish of pending) finish(new Error('Cloud transport closed'));
    agent.destroy();
    httpAgent.destroy();
  } };
}
