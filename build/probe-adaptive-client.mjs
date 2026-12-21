// 由 build/probe-adaptive.mjs 在客户端 network namespace 里执行的小工具：
//   dns <name> <type>   -> clash_api /dns/query
//   fetch <url>         -> 经 mixed 入站（127.0.0.1:17890）发 HTTP 代理请求
//   version             -> clash_api /version
import http from 'node:http';

const [mode, ...args] = process.argv.slice(2);

function request(options, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  if (mode === 'version') {
    const res = await request({ host: '127.0.0.1', port: 19090, path: '/version', method: 'GET' }, 1000);
    console.log(JSON.stringify({ status: res.status, body: res.body }));
    return;
  }
  if (mode === 'dns') {
    const [name, type] = args;
    const path = `/dns/query?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`;
    const res = await request({ host: '127.0.0.1', port: 19090, path, method: 'GET' });
    console.log(JSON.stringify({ status: res.status, json: JSON.parse(res.body) }));
    return;
  }
  if (mode === 'fetch') {
    const [url] = args;
    const parsed = new URL(url);
    const res = await request({
      host: '127.0.0.1',
      port: 17890,
      path: url,
      method: 'GET',
      headers: { Host: parsed.host, Connection: 'close' },
    }, 3000);
    console.log(JSON.stringify({ status: res.status, body: res.body }));
    return;
  }
  throw new Error(`unknown mode: ${mode}`);
}

main().catch((error) => {
  console.log(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
});
