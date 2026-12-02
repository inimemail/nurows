import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Readable } from 'node:stream';

export class CloudProxyConnectionError extends Error {
  constructor() {
    super('无法通过所选代理建立云 API 连接');
    this.name = 'CloudProxyConnectionError';
  }
}

// Both REST requests and the EC2 SDK use the same per-account HTTPS agent.
export function createCloudTransport(connect) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 2, timeout: 15000 });
  const httpAgent = new http.Agent();
  httpAgent.createConnection = (_options, callback) => callback(new CloudProxyConnectionError());
  agent.createConnection = (options, callback) => {
    Promise.resolve().then(() => connect(options.host, Number(options.port) || 443)).then(socket => {
      const secured = tls.connect({ socket, servername: options.servername || options.host, rejectUnauthorized: true });
      const failed = () => callback(new CloudProxyConnectionError());
      secured.once('error', failed);
      const onTimeout = () => secured.destroy(new CloudProxyConnectionError());
      secured.setTimeout(8000, onTimeout);
      secured.once('secureConnect', () => {
        secured.removeListener('error', failed);
        secured.removeListener('timeout', onTimeout);
        secured.setTimeout(0);
        callback(null, secured);
      });
    }).catch(() => callback(new CloudProxyConnectionError()));
  };

  function fetch(url, { method, headers, body, signal }) {
    return new Promise((resolve, reject) => {
      const request = https.request(url, { agent, method, headers, signal }, incoming => {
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

  return { agent, httpAgent, fetch };
}
