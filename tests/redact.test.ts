import { describe, expect, it } from 'vitest';
import { Redactor, idCardValid, luhnValid, maskJsonText } from '../src/core/redact';

/**
 * 出站脱敏规则层：遮蔽对不对、还原准不准、误伤多不多。
 * 断言重点在「不该动的没动」——漏遮蔽是事故，误伤是产品自杀。
 */
// 样例值一律在运行时拼接：源码里不出现完整的密钥形态，
// 否则 GitHub 的 secret scanning 会把测试样例当真密钥拦住推送。
const AKIA = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const LTAI = ['LTAI', '5tAbCdEfGhIjKlMn'].join('');
const SK = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz1234'].join('-');
const GHP = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
const XOXB = ['xoxb', '123456789012', '123456789012', 'AbCdEfGhIjKlMnOp'].join('-');
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dBjftJeZ4CVPmB92K27uhbUJU1p1r'].join('.');

const ID_OK = '11010519491231002X';
const ID_BAD = '110105194912310021';
const CARD_OK = '4111111111111111';
const CARD_BAD = '4111111111111112';
const PEM = [
  ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
  'MIIEowIBAAKCAQEAw1hV exampleexampleexampleexampleexample',
  ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
].join('\n');

describe('校验函数', () => {
  it('身份证 mod 11-2：末位对才算，错一位就不算', () => {
    expect(idCardValid(ID_OK)).toBe(true);
    expect(idCardValid(ID_BAD)).toBe(false);
    expect(idCardValid('12345')).toBe(false);
  });

  it('银行卡 Luhn', () => {
    expect(luhnValid(CARD_OK)).toBe(true);
    expect(luhnValid(CARD_BAD)).toBe(false);
  });
});

describe('密钥类遮蔽', () => {
  it('私钥整段遮蔽，不留片段', () => {
    const r = new Redactor();
    const out = r.mask(`部署用这个：\n${PEM}\n别外传`);
    expect(out).toContain('{{PRIVATE_KEY_');
    expect(out.includes('MIIEowIBAAKCAQEAw1hV')).toBe(false);
    expect(out.startsWith('部署用这个：')).toBe(true);
    expect(out.endsWith('别外传')).toBe(true);
  });

  it('各家固定前缀的 key 都命中', () => {
    const r = new Redactor();
    const cases = [
      AKIA,
      LTAI,
      SK,
      GHP,
      XOXB,
    ];
    for (const key of cases) {
      const out = r.mask(`token=${key}&x=1`);
      expect(out.includes(key)).toBe(false);
      expect(out).toContain('{{API_KEY_');
      expect(out.startsWith('token=')).toBe(true);
      expect(out.endsWith('&x=1')).toBe(true);
    }
  });

  it('JWT 三段都遮', () => {
    const r = new Redactor();
    const jwt = JWT;
    const out = r.mask(`Authorization: Bearer ${jwt}`);
    expect(out.includes(jwt)).toBe(false);
    expect(out).toContain('{{JWT_');
  });

  it('连接串只遮密码，不动账号与库名', () => {
    const r = new Redactor();
    const out = r.mask('postgres://admin:S3cretPass@db.internal:5432/app');
    expect(out.startsWith('postgres://admin:')).toBe(true);
    expect(out.endsWith('@db.internal:5432/app')).toBe(true);
    expect(out.includes('S3cretPass')).toBe(false);
    expect(out).toContain('{{CONN_PASSWORD_');
  });
});

describe('个人数据与误伤', () => {
  it('校验通过的身份证与卡号被遮，不过的原样留下', () => {
    const r = new Redactor();
    const out = r.mask(`证号 ${ID_OK}，假号 ${ID_BAD}，卡 ${CARD_OK}，假卡 ${CARD_BAD}`);
    expect(out).toContain('{{ID_CARD_');
    expect(out).toContain('{{BANK_CARD_');
    expect(out.includes(ID_OK)).toBe(false);
    expect(out.includes(CARD_OK)).toBe(false);
    // 校验不过的必须原样：误伤订单号、流水号是产品事故
    expect(out.includes(ID_BAD)).toBe(true);
    expect(out.includes(CARD_BAD)).toBe(true);
  });

  it('邮箱与手机号', () => {
    const r = new Redactor();
    const out = r.mask('联系 zhang.san@example.com 或 13812345678');
    expect(out).toContain('{{EMAIL_');
    expect(out).toContain('{{PHONE_');
    expect(out.includes('zhang.san@example.com')).toBe(false);
    expect(out.includes('13812345678')).toBe(false);
  });

  it('开关关掉就一个都不遮', () => {
    const r = new Redactor({ secrets: false, personal: false });
    const text = AKIA + ' zhang.san@example.com';
    expect(r.mask(text)).toBe(text);
    expect(r.hasMasked()).toBe(false);
  });
});

describe('占位符与还原', () => {
  it('同值同占位：同一次里出现两次拿同一个占位符', () => {
    const r = new Redactor();
    const out = r.mask('a=13812345678 b=13812345678');
    const marks = out.match(/\{\{PHONE_[a-z0-9]+\}\}/g) || [];
    expect(marks.length).toBe(2);
    expect(marks[0]).toBe(marks[1]);
  });

  it('还原后与原文逐字节一致', () => {
    const r = new Redactor();
    const text = `key=${SK} mail=zhang.san@example.com id=${ID_OK}`;
    const masked = r.mask(text);
    expect(masked).not.toBe(text);
    expect(r.restore(masked)).toBe(text);
  });

  it('统计只有特征，没有原值', () => {
    const r = new Redactor();
    r.mask(AKIA);
    const stats = r.stats();
    expect(stats.length).toBe(1);
    expect(stats[0].kind).toBe('api_key');
    expect(stats[0].head).toBe('A');
    expect(stats[0].len).toBe(20);
    expect(stats[0].n).toBe(1);
    expect(JSON.stringify(stats).includes(AKIA)).toBe(false);
  });

  it('allow 里的值豁免，warn 只记录不替换', () => {
    const allow = new Redactor({ allow: ['13812345678'] });
    expect(allow.mask('13812345678')).toBe('13812345678');

    const warn = new Redactor({ actions: { email: 'warn' } });
    const out = warn.mask('zhang.san@example.com');
    expect(out).toBe('zhang.san@example.com');
    expect(warn.stats()[0].action).toBe('warn');
    // warn 不产生占位符，也就不会走还原
    expect(warn.hasMasked()).toBe(false);
  });

  it('block 命中会被记下来，供调用方决定拒绝发送', () => {
    const r = new Redactor({ actions: { api_key: 'block' } });
    r.mask(AKIA);
    expect(r.hasBlocked()).toBe(true);
  });

  it('自定义词按整词遮蔽，中文也支持', () => {
    const r = new Redactor({ words: ['内部项目代号铁砧'] });
    const out = r.mask('这次要对接内部项目代号铁砧的网关');
    expect(out.includes('内部项目代号铁砧')).toBe(false);
    expect(out).toContain('{{WORD_');
    expect(r.restore(out)).toBe('这次要对接内部项目代号铁砧的网关');
  });
});

describe('JSON 感知', () => {
  it('只改字符串值，key 与结构不动', () => {
    const r = new Redactor();
    const body = JSON.stringify({
      apiKey: SK,
      user: { email: 'zhang.san@example.com', id: 7 },
      note: 'nothing to hide',
    });
    const out = maskJsonText(body, r);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out as string);
    expect(String(parsed.apiKey)).toMatch(/^\{\{API_KEY_/);
    expect(String(parsed.user.email)).toMatch(/^\{\{EMAIL_/);
    expect(parsed.user.id).toBe(7);
    expect(parsed.note).toBe('nothing to hide');
    // key 名保持原样（大写开头的 key 与值里的关键字都不能被当内容处理）
    expect(out as string).toContain('"apiKey":');
    expect(out as string).toContain('"note":');
  });

  it('非 JSON 返回 null，由调用方决定退路，不硬改', () => {
    const r = new Redactor();
    expect(maskJsonText('key=${SK}', r)).toBeNull();
  });

  it('JSON 里的值被还原后与原 body 一致', () => {
    const r = new Redactor();
    const body = JSON.stringify({ email: 'zhang.san@example.com', ok: true });
    const out = maskJsonText(body, r) as string;
    expect(JSON.parse(r.restore(out))).toEqual(JSON.parse(body));
  });
});