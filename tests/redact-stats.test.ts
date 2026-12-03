import { describe, expect, it } from 'vitest';
import { statsFromAuditLines } from '../src/core/redact-stats';

/**
 * 统计口径就是页面上的数字，错一位用户就会问「为什么只有 3 次」。
 * 这里把累加方式、区间过滤、坏行容错都钉死。
 */
const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const line = (o: any) => JSON.stringify(o);
const daysAgo = (n: number) => new Date(NOW - n * 86400000).toISOString();

describe('脱敏统计聚合', () => {
  it('按事件里的 n 累加，不按事件条数算', () => {
    const lines = [
      line({ ts: daysAgo(0), action: 'redact_applied', values: [{ kind: 'api_key', n: 2 }] }),
      line({ ts: daysAgo(1), action: 'redact_applied', values: [{ kind: 'email', n: 3 }] }),
    ];
    const s = statsFromAuditLines(lines, 7, NOW);
    expect(s.total).toBe(5);
    expect(s.requests).toBe(2);
    expect(s.byKind).toEqual({ api_key: 2, email: 3 });
  });

  it('blocked 单独计数，不混进遮蔽个数', () => {
    const lines = [
      line({ ts: daysAgo(0), action: 'redact_applied', values: [{ kind: 'api_key', n: 1 }] }),
      line({ ts: daysAgo(0), action: 'redact_blocked', kinds: ['api_key'] }),
    ];
    const s = statsFromAuditLines(lines, 7, NOW);
    expect(s.total).toBe(1);
    expect(s.blocked).toBe(1);
  });

  it('区间外的记录被排除', () => {
    const lines = [
      line({ ts: daysAgo(0), action: 'redact_applied', values: [{ kind: 'phone', n: 1 }] }),
      line({ ts: daysAgo(10), action: 'redact_applied', values: [{ kind: 'phone', n: 9 }] }),
    ];
    const s = statsFromAuditLines(lines, 7, NOW);
    expect(s.total).toBe(1);
    expect(s.byDay.length).toBe(1);
  });

  it('按天聚合且升序', () => {
    const lines = [
      line({ ts: daysAgo(0), action: 'redact_applied', values: [{ kind: 'api_key', n: 2 }] }),
      line({ ts: daysAgo(2), action: 'redact_applied', values: [{ kind: 'api_key', n: 1 }] }),
      line({ ts: daysAgo(0), action: 'redact_blocked' }),
    ];
    const s = statsFromAuditLines(lines, 7, NOW);
    expect(s.byDay.map((d) => d.day)).toEqual(['2026-11-30', '2026-12-02']);
    expect(s.byDay[1]).toEqual({ day: '2026-12-02', n: 2, blocked: 1 });
  });

  it('坏行、空行、无关事件都跳过，不炸', () => {
    const lines = ['{坏的 json', '', '  ', line({ ts: daysAgo(0), action: 'get_asset' })];
    const s = statsFromAuditLines(lines, 7, NOW);
    expect(s.total).toBe(0);
    expect(s.requests).toBe(0);
    expect(s.byDay.length).toBe(0);
  });

  it('lastAt 取最近一次遮蔽时间', () => {
    const lines = [
      line({ ts: daysAgo(3), action: 'redact_applied', values: [{ kind: 'api_key', n: 1 }] }),
      line({ ts: daysAgo(1), action: 'redact_applied', values: [{ kind: 'api_key', n: 1 }] }),
    ];
    const s = statsFromAuditLines(lines, 7, NOW);
    expect(s.lastAt).toBe(daysAgo(1));
  });
});