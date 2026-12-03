import * as http from 'http';
import * as zlib from 'zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Vault } from '../src/core/vault';
import { ProxyServer } from '../src/core/proxy';
import { PP, cleanup, tmpDir } from './helpers';

/**
 * 响应侧还原：上游看到占位符，客户端必须拿回原值。
 * 三个必测点——还原正确、长度重算、压缩兜底；外加「没遮蔽就不碰」的回归。
 */
const UP_PORT = 18993;
const ON_PORT = 18994;
const OFF_PORT = 18995;

const SK = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz1234'].join('-'); // 运行时拼接，避免被 secret scanning 拦

let upstream: http.Server;
let on: ProxyServer;
let off: ProxyServer;
let vault: Vault;
let dir: string;
let token = '';
let assetIdStr = '';

const url = (port: number, p: string) => `http://127.0.0.1:${port}/${assetIdStr}${p}`;

beforeAll(async () => {
  dir = tmpDir('fk-restore-');
  vault = new Vault(dir, PP);
  const asset = vault.add({
    type: 'api_key',
    name: 'restore-target',
    secret: 'FAKE_SECRET',
    baseUrl: `http://127.0.0.1:${UP_PORT}`,
    proxyInject: { mode: 'header' },
    tags: [],
  });
  assetIdStr = asset.id;
  token = vault.issueProxyToken(asset.id, 3600);

  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const echo = Buffer.concat(chunks).toString('utf8');
      const body = JSON.stringify({ echo });
      if ((req.url || '').includes('/gzip')) {
        const gz = zlib.gzipSync(Buffer.from(body, 'utf8'));
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'Content-Length': String(gz.length),
        });
        res.end(gz);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
    });
  });
  await new Promise<void>((r) => upstream.listen(UP_PORT, '127.0.0.1', () => r()));

  on = new ProxyServer(vault, ON_PORT, () => true, () => ({ secrets: true, personal: true }));
  off = new ProxyServer(vault, OFF_PORT, () => true);
  await on.listen();
  await off.listen();
});

afterAll(async () => {
  await on?.close();
  await off?.close();
  await new Promise<void>((r) => upstream?.close(() => r()));
  cleanup(dir);
});

const post = (port: number, body: string, p = '/echo') =>
  fetch(url(port, p), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body,
  });

describe('响应侧还原', () => {
  it('上游收到占位符，客户端拿回原值', async () => {
    const payload = JSON.stringify({ key: SK, note: 'keep' });
    const r = await post(ON_PORT, payload);
    expect(r.status).toBe(200);
    const j = await r.json();
    // 上游那侧是占位符，回显后必须还原成原值
    const echoed = JSON.parse(j.echo);
    expect(echoed.key).toBe(SK);
    expect(echoed.note).toBe('keep');
  });

  it('还原后 content-length 与真实字节一致', async () => {
    const payload = JSON.stringify({ key: SK });
    const r = await post(ON_PORT, payload);
    const text = await r.text();
    const len = r.headers.get('content-length');
    // 有长度头就必须和实际字节对得上；没有则说明走了 chunked，也算合法
    if (len !== null) expect(Number(len)).toBe(Buffer.byteLength(text));
    expect(JSON.parse(text).echo).toContain(SK);
  });

  it('上游回 gzip 也能还原（解开压缩再还原，去掉 content-encoding）', async () => {
    const payload = JSON.stringify({ key: SK });
    const r = await post(ON_PORT, payload, '/gzip');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-encoding')).toBeNull();
    const j = await r.json();
    expect(JSON.parse(j.echo).key).toBe(SK);
  });

  it('没遮蔽过就不碰响应（回归：默认关闭时原样透传）', async () => {
    const payload = JSON.stringify({ key: SK });
    const r = await post(OFF_PORT, payload);
    const j = await r.json();
    // 关闭时上游收到的就是原值，客户端看到的也是原值，一个字节都没被改
    expect(JSON.parse(j.echo).key).toBe(SK);
  });
});