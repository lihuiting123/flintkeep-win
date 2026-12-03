import * as fs from 'fs';
import * as http from 'http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Vault } from '../src/core/vault';
import { ProxyServer } from '../src/core/proxy';
import { PP, cleanup, tmpDir } from './helpers';

/**
 * 请求侧脱敏的端到端验证：断言「上游到底收到了什么」。
 * 这是整条链路唯一能证伪的地方——只看客户端拿到的结果会被还原逻辑掩盖。
 */
const UP_PORT = 18983;
const ON_PORT = 18984;
const OFF_PORT = 18985;
const BLOCK_PORT = 18986;

const SK = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz1234'].join('-'); // 运行时拼接，避免被 secret scanning 拦
const MAIL = 'zhang.san@example.com';

type Seen = { headers: Record<string, any>; body: Buffer; count: number };

let seen: Seen;
let upstream: http.Server;
let on: ProxyServer;
let off: ProxyServer;
let block: ProxyServer;
let vault: Vault;
let dir: string;
let token = '';
let assetIdStr = '';

const url = (port: number, p: string, id: string) => `http://127.0.0.1:${port}/${id}${p}`;

beforeAll(async () => {
  dir = tmpDir('fk-redact-');
  vault = new Vault(dir, PP);
  const asset = vault.add({
    type: 'api_key',
    name: 'redact-target',
    secret: 'FAKE_SECRET',
    baseUrl: `http://127.0.0.1:${UP_PORT}`,
    proxyInject: { mode: 'header' },
    tags: [],
  });
  token = vault.issueProxyToken(asset.id, 3600);
  assetIdStr = asset.id;

  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen = { headers: req.headers, body: Buffer.concat(chunks), count: (seen?.count || 0) + 1 };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => upstream.listen(UP_PORT, '127.0.0.1', () => r()));

  // 开着脱敏
  on = new ProxyServer(vault, ON_PORT, () => true, () => ({ secrets: true, personal: true }));
  // 默认关闭（回归：不改变既有行为）
  off = new ProxyServer(vault, OFF_PORT, () => true);
  // block 档
  block = new ProxyServer(vault, BLOCK_PORT, () => true, () => ({
    secrets: true,
    personal: true,
    actions: { api_key: 'block' },
  }));
  await on.listen();
  await off.listen();
  await block.listen();
});

afterAll(async () => {
  await on?.close();
  await off?.close();
  await block?.close();
  await new Promise<void>((r) => upstream?.close(() => r()));
  cleanup(dir);
});

const assetId = () => assetIdStr;

const send = (port: number, body: string, ctype = 'application/json') =>
  fetch(url(port, '/api/echo', assetId()), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': ctype },
    body,
  });

describe('请求侧脱敏', () => {
  it('JSON：上游收到占位符，原值一个字节都不出现，长度与 content-length 一致', async () => {
    const payload = JSON.stringify({ key: SK, mail: MAIL, note: 'keep me' });
    const r = await send(ON_PORT, payload);
    expect(r.status).toBe(200);

    const got = seen.body.toString('utf8');
    expect(got.includes(SK)).toBe(false);
    expect(got.includes(MAIL)).toBe(false);
    expect(got).toContain('{{API_KEY_');
    expect(got).toContain('{{EMAIL_');
    // 非敏感内容原样留着，结构可解析
    expect(JSON.parse(got).note).toBe('keep me');
    // 改了 body 就必须改长度，否则上游按旧长度读
    expect(Number(seen.headers['content-length'])).toBe(seen.body.length);
  });

  it('text/plain：同样遮蔽', async () => {
    const r = await send(ON_PORT, `token=${SK}`, 'text/plain');
    expect(r.status).toBe(200);
    const got = seen.body.toString('utf8');
    expect(got.includes(SK)).toBe(false);
    expect(got).toContain('{{API_KEY_');
  });

  it('二进制 body 一律不动（避免把字节流改坏）', async () => {
    const bin = Buffer.concat([Buffer.from([0x00, 0xff, 0x10]), Buffer.from(SK, 'utf8')]);
    const r = await fetch(url(ON_PORT, '/api/echo', assetId()), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body: bin,
    });
    expect(r.status).toBe(200);
    expect(seen.body.equals(bin)).toBe(true);
  });

  it('默认关闭时原样转发（回归：不悄悄改变既有行为）', async () => {
    const payload = JSON.stringify({ key: SK });
    const r = await send(OFF_PORT, payload);
    expect(r.status).toBe(200);
    expect(seen.body.toString('utf8')).toBe(payload);
  });

  it('block 档：403 拒绝，且上游一次都没收到', async () => {
    const before = seen?.count || 0;
    const r = await send(BLOCK_PORT, JSON.stringify({ key: SK }));
    expect(r.status).toBe(403);
    const body = await r.json();
    expect(JSON.stringify(body.kinds)).toContain('api_key');
    expect((seen?.count || 0) - before).toBe(0);
  });

  it('审计里有 applied 记录，且不含原值', async () => {
    const logFile = vault.auditFiles().find((f) => f.endsWith('audit.log.jsonl'));
    expect(!!logFile).toBe(true);
    const lines = fs.readFileSync(logFile as string, 'utf8').trim().split('\n');
    const applied = lines.map((l: string) => JSON.parse(l)).filter((e: any) => e.action === 'redact_applied');
    expect(applied.length).toBeGreaterThan(0);
    expect(JSON.stringify(applied)).not.toContain(SK);
  });
});