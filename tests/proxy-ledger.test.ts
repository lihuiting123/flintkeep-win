import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault } from '../src/core/vault';
import { PP, cleanup, tmpDir } from './helpers';

/**
 * 代理台账与 Agent 身份。
 * 令牌里带签发方，代理解出来落审计；台账补状态码 / 耗时 / 上下行字节。
 * 这几条决定两件事能不能被回答：这次云 API 调用成没成、是哪个 Agent 用的。
 * 全部数据为伪造值，不含任何真实凭据。
 */
describe('代理令牌与 Agent 身份', () => {
  let dir: string;
  let v: Vault;
  let assetId: string;

  beforeEach(() => {
    dir = tmpDir('fk-ledger-');
    v = new Vault(dir, PP);
    assetId = v.add({
      type: 'api_key',
      name: 'ledger-target',
      secret: 'FAKE_LEDGER_SECRET',
      baseUrl: 'https://example.invalid',
      proxyInject: { mode: 'header' },
      tags: [],
    }).id;
  });
  afterEach(() => cleanup(dir));

  it('令牌记住签发方，解析时原样返回', () => {
    const tok = v.issueProxyToken(assetId, 3600, 'Cursor/1.0.0');
    const rec = v.resolveProxyAsset(tok);
    expect(rec?.asset.id).toBe(assetId);
    expect(rec?.actor).toBe('Cursor/1.0.0');
    // 令牌本身不含密钥，资产里的明文只在服务端内存
    expect(tok).not.toContain('FAKE_LEDGER_SECRET');
  });

  it('不传签发方时回落到当前 actor（MCP 已 setActor）', () => {
    v.setActor('zcode/0.18.0');
    const tok = v.issueProxyToken(assetId, 3600);
    expect(v.resolveProxyAsset(tok)?.actor).toBe('zcode/0.18.0');
  });

  it('台账写入状态码、耗时、上下行字节，actor 取自令牌', () => {
    const tok = v.issueProxyToken(assetId, 3600, 'atomcode/5.2.10');
    const rec = v.resolveProxyAsset(tok);
    expect(rec).not.toBeNull();
    v.logProxyAccess(assetId, '/vpc/DescribeRegions', {
      actor: rec?.actor,
      status: 200,
      ms: 128,
      upBytes: 12,
      downBytes: 345,
    });
    const entry = v.auditLog(10).find((e) => e.action === 'proxy_access');
    expect(entry.actor).toBe('atomcode/5.2.10');
    expect(entry.status).toBe(200);
    expect(entry.ms).toBe(128);
    expect(entry.upBytes).toBe(12);
    expect(entry.downBytes).toBe(345);
  });

  it('detail 里自带的 actor 不能伪造审计归属', () => {
    v.setActor('human');
    v.auditExternal('proxy_access', { actor: 'Cursor/1.0.0', id: assetId });
    const entry = v.auditLog(10).find((e) => e.action === 'proxy_access');
    expect(entry.actor).toBe('human');
  });

  it('按 Agent 撤销只删自己的令牌，别人的照常可用', () => {
    const mine = v.issueProxyToken(assetId, 3600, 'Cursor/1.0.0');
    const other = v.issueProxyToken(assetId, 3600, 'zcode/0.18.0');
    expect(v.revokeAgentTokens('Cursor/1.0.0')).toBe(1);
    expect(v.resolveProxyAsset(mine)).toBeNull();
    expect(v.resolveProxyAsset(other)?.actor).toBe('zcode/0.18.0');
  });

  it('activeAgents 按 Agent 汇总活跃令牌，且不吐令牌本身', () => {
    v.issueProxyToken(assetId, 3600, 'Cursor/1.0.0');
    v.issueProxyToken(assetId, 3600, 'Cursor/1.0.0');
    v.issueProxyToken(assetId, 3600, 'zcode/0.18.0');
    const list = v.activeAgents();
    const cursor = list.find((x) => x.actor === 'Cursor/1.0.0');
    expect(cursor?.tokens).toBe(2);
    expect(Object.keys(cursor || {})).not.toContain('token');
  });

  it('撤销会留审计，记的是被撤销的 Agent 名', () => {
    v.issueProxyToken(assetId, 3600, 'codebuddy/1.0');
    v.revokeAgentTokens('codebuddy/1.0');
    const entry = v.auditLog(10).find((e) => e.action === 'revoke_agent');
    expect(entry?.name).toBe('codebuddy/1.0');
    expect(entry?.tokens).toBe(1);
  });
});