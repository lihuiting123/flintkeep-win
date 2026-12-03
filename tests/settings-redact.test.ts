import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SettingsStore, normalizeWords } from '../src/core/settings';
import { cleanup, tmpDir } from './helpers';

/**
 * 脱敏开关是安全阀：默认必须是关的，写坏配置不能让它自己亮起来。
 * 词表归一化关系到每次请求的开销——上限和去重必须真的生效。
 */
describe('脱敏设置', () => {
  it('默认关闭，默认覆盖个人数据', () => {
    const dir = tmpDir('fk-set-');
    try {
      const s = new SettingsStore(dir);
      const cur = s.get();
      expect(cur.redactEnabled).toBe(false);
      expect(cur.redactPersonal).toBe(true);
      expect(cur.redactWords).toEqual([]);
      // 与 DEFAULT_SETTINGS 一致，避免两处漂移
      expect(DEFAULT_SETTINGS.redactEnabled).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  it('开启后落盘，重建实例仍为开启', () => {
    const dir = tmpDir('fk-set-');
    try {
      const s = new SettingsStore(dir);
      s.set({ redactEnabled: true, redactPersonal: false, redactWords: ['铁砧', 'acme'] });
      const again = new SettingsStore(dir).get();
      expect(again.redactEnabled).toBe(true);
      expect(again.redactPersonal).toBe(false);
      expect(again.redactWords).toEqual(['铁砧', 'acme']);
    } finally {
      cleanup(dir);
    }
  });

  it('写坏的布尔值回落到当前值，不会被字符串 "true" 打开', () => {
    const dir = tmpDir('fk-set-');
    try {
      const s = new SettingsStore(dir);
      s.set({ redactEnabled: 'true' as unknown as boolean });
      expect(s.get().redactEnabled).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  it('词表：去空白、去重、超 64 字符丢弃、最多 200 条', () => {
    const long = 'x'.repeat(65);
    const input = ['  acme ', 'acme', '', '   ', long, '铁砧'];
    expect(normalizeWords(input, [])).toEqual(['acme', '铁砧']);

    const many = Array.from({ length: 260 }, (_, i) => `w${i}`);
    expect(normalizeWords(many, []).length).toBe(200);
  });

  it('词表不是数组时回退原值，不把对象当词用', () => {
    expect(normalizeWords({ a: 1 }, ['keep'])).toEqual(['keep']);
    expect(normalizeWords(null, ['keep'])).toEqual(['keep']);
  });
});