/**
 * 测试用 HTTP 客户端。
 * 刻意不用全局 fetch：部分受限运行环境里 undici 对 loopback 不可用，
 * node:http 在本地与 CI 上都更可靠。
 */
import http from 'node:http';

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export function postJson(url: string, payload: unknown): Promise<HttpResponse> {
  const target = new URL(url);
  const body = JSON.stringify(payload);

  return new Promise<HttpResponse>((resolve, reject) => {
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body)
        }
      },
      (response) => {
        let raw = '';
        response.setEncoding('utf-8');
        response.on('data', (chunk: string) => (raw += chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: raw }));
      }
    );

    request.on('error', reject);
    request.end(body);
  });
}