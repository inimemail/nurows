import http from 'node:http';
import net from 'node:net';
import { SocksClient } from 'socks';

export async function createProxySocket(proxy, host, port, timeout) {
  if (proxy.type === 'socks5') {
    const { socket } = await SocksClient.createConnection({
      command: 'connect',
      proxy: { host: proxy.host, port: proxy.port, type: 5, userId: proxy.username || undefined, password: proxy.password || undefined },
      destination: { host, port },
      timeout: timeout || 15000
    });
    return socket;
  }

  const authority = (net.isIPv6(host) ? '[' + host + ']' : host) + ':' + port;
  const headers = { Host: authority };
  if (proxy.username) {
    headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(proxy.username + ':' + (proxy.password || '')).toString('base64');
  }
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: proxy.host, port: proxy.port, method: 'CONNECT', path: authority, agent: false,
      headers, signal: AbortSignal.timeout(timeout ?? 15000)
    });
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error('HTTP 代理握手失败：' + response.statusCode));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    request.once('error', reject);
    request.end();
  });
}
