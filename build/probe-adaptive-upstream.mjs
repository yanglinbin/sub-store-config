// 仅由 build/probe-adaptive.mjs 在隔离 network namespace 内启动的测试上游：
//   - 本地 DNS（IPv4 UDP/TCP + 仅 IPv6 的 v6-probe UDP）
//   - HTTP 目标（IPv4 与全局 IPv6 地址各一个）
//   - 极简 SOCKS5 代理（模拟机场节点）
// 不依赖仓库其它模块，只使用 Node 内置库。
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';

const logFile = process.argv[2];
const readyFile = process.argv[3];
const blackholeFile = process.argv[4];

const V4_TARGET = '10.66.0.1';
const V6_TARGET = '2001:db8:1::1';
const V6_TARGET_BYTES = Buffer.from([
  0x20, 0x01, 0x0d, 0xb8, 0x00, 0x01, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
]);
const V4_TARGET_BYTES = Buffer.from([10, 66, 0, 1]);

const log = (kind, extra = {}) => {
  fs.appendFileSync(logFile, JSON.stringify({ kind, ...extra }) + '\n');
};

function parseQuestion(message) {
  let offset = 12;
  const labels = [];
  while (offset < message.length) {
    const length = message[offset];
    if (length === 0) {
      offset += 1;
      break;
    }
    if (length & 0xc0) throw new Error('compressed question name is not supported');
    labels.push(message.subarray(offset + 1, offset + 1 + length).toString('ascii'));
    offset += 1 + length;
  }
  if (offset + 4 > message.length) throw new Error('short DNS question');
  return {
    name: labels.join('.').toLowerCase(),
    qtype: message.readUInt16BE(offset),
    qclass: message.readUInt16BE(offset + 2),
    end: offset + 4,
  };
}

function dnsResponse(request) {
  const question = parseQuestion(request);
  let rcode = 0;
  let answers = [];
  if (question.name === 'nx.example' || question.name.endsWith('.nx.example')) {
    rcode = 3;
  } else if (question.qtype === 1) {
    if (question.name !== 'adaptive-v6only-probe-7391.com') {
      answers = [{ type: 1, rdata: V4_TARGET_BYTES }];
    }
  } else if (question.qtype === 28) {
    if (question.name !== 'node.test') {
      answers = [{ type: 28, rdata: V6_TARGET_BYTES }];
    }
  }
  const header = Buffer.alloc(12);
  request.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8180 | rcode, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  const parts = [header, request.subarray(12, question.end)];
  for (const answer of answers) {
    const rr = Buffer.alloc(12);
    rr.writeUInt16BE(0xc00c, 0);
    rr.writeUInt16BE(answer.type, 2);
    rr.writeUInt16BE(1, 4);
    rr.writeUInt32BE(30, 6);
    rr.writeUInt16BE(answer.rdata.length, 10);
    parts.push(rr, answer.rdata);
  }
  return { response: Buffer.concat(parts), question, rcode, answers: answers.length };
}

const servers = [];

// 本地 v4 DNS（UDP）
const dnsV4 = dgram.createSocket('udp4');
dnsV4.on('message', (message, rinfo) => {
  try {
    const { response, question } = dnsResponse(message);
    log('dns-v4', { name: question.name, qtype: question.qtype, from: rinfo.address });
    dnsV4.send(response, rinfo.port, rinfo.address);
  } catch (error) {
    log('dns-v4-error', { error: error.message });
  }
});
servers.push(dnsV4);

// 仅 IPv6 的探针 DNS（UDP），黑洞模式下直接丢包，让 sing-box 走 1s 超时
const dnsV6 = dgram.createSocket('udp6');
dnsV6.on('message', (message, rinfo) => {
  try {
    const { response, question } = dnsResponse(message);
    if (fs.existsSync(blackholeFile)) {
      log('dns-v6-drop', { name: question.name, qtype: question.qtype, from: rinfo.address });
      return;
    }
    log('dns-v6', { name: question.name, qtype: question.qtype, from: rinfo.address });
    dnsV6.send(response, rinfo.port, rinfo.address);
  } catch (error) {
    log('dns-v6-error', { error: error.message });
  }
});
servers.push(dnsV6);

// 本地 v4 DNS（TCP）：供 remote-dns 经 SOCKS 节点转发时使用
const dnsTcp = net.createServer((socket) => {
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      const length = pending.readUInt16BE(0);
      if (pending.length < 2 + length) return;
      const message = pending.subarray(2, 2 + length);
      pending = pending.subarray(2 + length);
      try {
        const { response, question } = dnsResponse(message);
        log('dns-tcp', { name: question.name, qtype: question.qtype });
        const framed = Buffer.alloc(2 + response.length);
        framed.writeUInt16BE(response.length, 0);
        response.copy(framed, 2);
        socket.write(framed);
      } catch (error) {
        log('dns-tcp-error', { error: error.message });
      }
    }
  });
  socket.on('error', () => {});
});
servers.push(dnsTcp);

function makeOrigin(host) {
  const server = http.createServer((req, res) => {
    log('http', { host: req.headers.host, local: host, path: req.url });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`ok:${host}:${req.headers.host}`);
  });
  server.listen(8080, host);
  return server;
}
const origin4 = makeOrigin(V4_TARGET);
const origin6 = makeOrigin(V6_TARGET);
servers.push(origin4, origin6);

// urltest 健康检查（connectivitycheck.gstatic.com/generate_204）经 SOCKS 落到这里
const health = http.createServer((req, res) => {
  res.writeHead(204);
  res.end();
});
health.listen(80, V4_TARGET);
servers.push(health);

// 极简 SOCKS5（只做无认证 CONNECT）
function reply(socket, code) {
  socket.write(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
}
const socks = net.createServer((socket) => {
  let stage = 'greeting';
  let buffer = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (stage === 'greeting') {
      if (buffer.length < 2) return;
      const methods = buffer[1];
      if (buffer.length < 2 + methods) return;
      buffer = buffer.subarray(2 + methods);
      socket.write(Buffer.from([0x05, 0x00]));
      stage = 'request';
    }
    if (stage === 'request') {
      if (buffer.length < 4) return;
      const atyp = buffer[3];
      let host;
      let port;
      let need;
      if (atyp === 1) {
        need = 4 + 4 + 2;
        if (buffer.length < need) return;
        host = [...buffer.subarray(4, 8)].join('.');
        port = buffer.readUInt16BE(8);
      } else if (atyp === 3) {
        if (buffer.length < 5) return;
        const len = buffer[4];
        need = 4 + 1 + len + 2;
        if (buffer.length < need) return;
        host = buffer.subarray(5, 5 + len).toString('ascii');
        port = buffer.readUInt16BE(5 + len);
      } else if (atyp === 4) {
        need = 4 + 16 + 2;
        if (buffer.length < need) return;
        const bytes = buffer.subarray(4, 20);
        host = Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16)).join(':');
        port = buffer.readUInt16BE(20);
      } else {
        reply(socket, 0x08);
        socket.destroy();
        return;
      }
      stage = 'piping';
      const rest = buffer.subarray(need);
      log('socks-connect', { host, port });
      // 模拟远端节点自己解析目标域名：把测试域名落到本地 HTTP origin
      const targetHost = net.isIP(host) ? host : V4_TARGET;
      const upstream = net.connect(port, targetHost, () => {
        reply(socket, 0x00);
        if (rest.length > 0) upstream.write(rest);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on('error', () => {
        reply(socket, 0x05);
        socket.destroy();
      });
    }
  });
});
servers.push(socks);

let readyCount = 0;
const expected = 4; // dnsV4, dnsV6, dnsTcp, socks (origins are bound on listen callbacks)
const maybeReady = () => {
  readyCount += 1;
  if (readyCount >= expected) {
    fs.writeFileSync(readyFile, 'ready\n');
  }
};

dnsV4.bind(5353, V4_TARGET, maybeReady);
dnsV6.bind(5353, '2001:db8:9::1', maybeReady);
dnsTcp.listen(5353, V4_TARGET, maybeReady);
socks.listen(1080, V4_TARGET, maybeReady);

const shutdown = () => {
  for (const server of servers) {
    try {
      server.close();
    } catch {}
  }
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
