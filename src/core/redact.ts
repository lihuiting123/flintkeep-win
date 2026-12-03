/**
 * 出站脱敏（Privacy masking）的规则层。
 *
 * 设计取向对齐 magpie 的 internal/redact，但只做我们确实用得上的部分：
 * - 同值同占位符：同一个原值在任何请求、任何响应里拿到同一个占位符，避免上游
 *   prompt cache 与 thinking 签名因前缀变化而失效。
 * - 真值只在内存：本模块不落盘、不写日志、不进错误信息；对外只暴露 stats()
 *   里的占位符、类别、首字符、长度与次数。
 * - 识别靠规则：密钥、邮箱、手机号、校验通过的身份证与银行卡、连接串密码。
 *   规则抓不到的（自由文本里的姓名、地址、无上下文密码）留给后续阶段。
 * - 宁可不动也不误伤：校验位不过的身份证、Luhn 不过的卡号一律不算命中，
 *   因为误伤会让 Agent 的任务莫名其妙失败。
 *
 * 重要集成约束：脱敏会改变请求体字节，而 AWS SigV4 / 阿里云签名包含 payload
 * 哈希。调用顺序必须是「先脱敏、再签名」，否则签名必然对不上。
 */

export type RedactKind =
  | 'private_key'
  | 'api_key'
  | 'jwt'
  | 'conn_str'
  | 'id_card'
  | 'bank_card'
  | 'email'
  | 'phone'
  | 'word';

/** 命中后的动作：mask 替换后照发；warn 只记录不替换；block 替换并拒绝发送 */
export type RedactAction = 'mask' | 'warn' | 'block';

export interface RedactOptions {
  /** 密钥类（私钥、API key、JWT、连接串密码） */
  secrets?: boolean;
  /** 个人数据类（身份证、银行卡、邮箱、手机号） */
  personal?: boolean;
  /** 用户自定义词，命中即遮蔽 */
  words?: string[];
  /** 按类别覆盖动作，未列出的用 mask */
  actions?: Partial<Record<RedactKind, RedactAction>>;
  /** 豁免值：这些原值不遮蔽（对应 magpie 的 Never mask） */
  allow?: string[];
}

/** 统计条目：不含原值，只有可核对的特征 */
export interface MaskedValue {
  placeholder: string;
  kind: RedactKind;
  /** 原值首字符，人眼核对用 */
  head: string;
  len: number;
  /** 出现次数 */
  n: number;
  action: RedactAction;
}

const KIND_TAG: Record<RedactKind, string> = {
  private_key: 'PRIVATE_KEY',
  api_key: 'API_KEY',
  jwt: 'JWT',
  conn_str: 'CONN_PASSWORD',
  id_card: 'ID_CARD',
  bank_card: 'BANK_CARD',
  email: 'EMAIL',
  phone: 'PHONE',
  word: 'WORD',
};

/** 身份证校验位（GB 11643-1999，mod 11-2） */
export function idCardValid(s: string): boolean {
  if (!/^\d{17}[\dXx]$/.test(s)) return false;
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const map = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(s[i]) * w[i];
  return map[sum % 11] === s[17].toUpperCase();
}

/** 银行卡 Luhn 校验 */
export function luhnValid(s: string): boolean {
  if (!/^\d{16,19}$/.test(s)) return false;
  let sum = 0;
  let alt = false;
  for (let i = s.length - 1; i >= 0; i -= 1) {
    let d = Number(s[i]);
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

interface Rule {
  kind: RedactKind;
  re: RegExp;
  /** 候选值是否真算命中；不通过就保持原文 */
  verify?: (v: string) => boolean;
  /** 只遮蔽其中一个捕获组（如连接串只遮密码） */
  group?: number;
}

const SECRET_RULES: Rule[] = [
  {
    kind: 'private_key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,8000}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  // 各云与 SaaS 的固定前缀形态：前缀 + 足够长度，避免把普通单词当密钥
  { kind: 'api_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'api_key', re: /\bASIA[0-9A-Z]{16}\b/g },
  { kind: 'api_key', re: /\bLTAI[A-Za-z0-9]{12,20}\b/g },
  { kind: 'api_key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'api_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'api_key', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { kind: 'api_key', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  {
    kind: 'conn_str',
    re: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s:@/]+:)([^\s@/]+)(@)/g,
    group: 2,
    verify: (v) => v.length >= 1,
  },
];

const PERSONAL_RULES: Rule[] = [
  {
    kind: 'id_card',
    re: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    verify: idCardValid,
  },
  { kind: 'bank_card', re: /(?<!\d)\d{16,19}(?!\d)/g, verify: luhnValid },
  { kind: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g },
  { kind: 'phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
];

function base36(n: number): string {
  return n.toString(36);
}

export class Redactor {
  private readonly opts: Required<Pick<RedactOptions, 'secrets' | 'personal'>> & RedactOptions;

  private readonly allow: Set<string>;

  /** 原值 → 占位符，保证同值同占位 */
  private readonly byValue = new Map<string, MaskedValue>();

  /** 占位符 → 原值，仅用于响应还原；只活在内存 */
  private readonly byPlaceholder = new Map<string, string>();

  private seq = 0;

  /** 已拦截（action=block）的类别命中次数，供调用方决定是否拒绝发送 */
  private blocked = 0;

  constructor(opts: RedactOptions = {}) {
    this.opts = { secrets: opts.secrets !== false, personal: opts.personal !== false, ...opts };
    this.allow = new Set(opts.allow || []);
  }

  private actionOf(kind: RedactKind): RedactAction {
    return this.opts.actions?.[kind] || 'mask';
  }

  private placeholderFor(value: string, kind: RedactKind): MaskedValue {
    const hit = this.byValue.get(value);
    if (hit) {
      hit.n += 1;
      if (hit.action === 'block') this.blocked += 1;
      return hit;
    }
    this.seq += 1;
    // 编号与随机盐同时用：既能短，又不至于两个同类值撞号
    const id = `${base36(this.seq)}${Math.random().toString(36).slice(2, 6)}`;
    const placeholder = `{{${KIND_TAG[kind]}_${id}}}`;
    const rec: MaskedValue = {
      placeholder,
      kind,
      head: value.slice(0, 1),
      len: value.length,
      n: 1,
      action: this.actionOf(kind),
    };
    this.byValue.set(value, rec);
    // warn 不替换原文，因此也不需要还原映射
    if (rec.action !== 'warn') this.byPlaceholder.set(placeholder, value);
    // 首次命中就要计：block 的判定不能等到第二次出现才生效
    if (rec.action === 'block') this.blocked += 1;
    return rec;
  }

  /** 遮蔽一段文本；未命中的部分原样返回 */
  mask(text: string): string {
    if (!text) return text;
    let out = text;

    const apply = (rules: Rule[]) => {
      for (const rule of rules) {
        out = out.replace(rule.re, (m: string, ...args: any[]) => {
          // replace 回调参数：match, ...groups, offset, string
          const groups = args.slice(0, -2) as string[];
          // 带捕获组时只判定指定组，组外内容用捕获组重建（不做字符串定位，避免误定位）
          if (rule.group) {
            const target = groups[rule.group - 1] || '';
            if (!target || this.allow.has(target)) return m;
            if (rule.verify && !rule.verify(target)) return m;
            const rec = this.placeholderFor(target, rule.kind);
            if (rec.action === 'warn') return m;
            let built = '';
            for (let i = 0; i < groups.length; i += 1) {
              built += i === rule.group - 1 ? rec.placeholder : groups[i];
            }
            return built;
          }
          if (this.allow.has(m)) return m;
          if (rule.verify && !rule.verify(m)) return m;
          const rec = this.placeholderFor(m, rule.kind);
          return rec.action === 'warn' ? m : rec.placeholder;
        });
      }
    };

    if (this.opts.secrets) apply(SECRET_RULES);
    if (this.opts.personal) apply(PERSONAL_RULES);
    // 自定义词最后处理：前面的命中已变成占位符，不会被词表再误伤
    for (const w of this.opts.words || []) {
      if (!w || this.allow.has(w)) continue;
      const parts = out.split(w);
      if (parts.length === 1) continue;
      const rec = this.placeholderFor(w, 'word');
      // placeholderFor 已记 1 次，这里补上剩余出现次数
      rec.n += parts.length - 2;
      if (rec.action === 'warn') continue;
      out = parts.join(rec.placeholder);
    }
    return out;
  }

  /** 把占位符换回原值；未命中占位符的文本原样返回 */
  restore(text: string): string {
    if (!text) return text;
    let out = text;
    for (const [placeholder, value] of this.byPlaceholder) {
      if (out.includes(placeholder)) out = out.split(placeholder).join(value);
    }
    return out;
  }

  /** 本次请求的命中清单（不含原值） */
  stats(): MaskedValue[] {
    return [...this.byValue.values()].map((v) => ({ ...v }));
  }

  /** 是否有命中被判为 block */
  hasBlocked(): boolean {
    return this.blocked > 0;
  }

  /** 本次是否发生过实际替换；响应侧据此决定要不要挂还原管道 */
  hasMasked(): boolean {
    return this.byPlaceholder.size > 0;
  }

  clear(): void {
    this.byValue.clear();
    this.byPlaceholder.clear();
    this.blocked = 0;
    this.seq = 0;
  }
}

/**
 * 对 JSON 文本做「只改字符串值、不动 key 与结构」的脱敏。
 * 不用 JSON.parse/stringify 回写，是为了尽量少改字节——客户的签名、日志指纹
 * 对格式敏感。文本不是合法 JSON 时返回 null，由调用方决定是否退回纯文本处理。
 */
export function maskJsonText(text: string, redactor: Redactor): string | null {
  if (!text) return text;
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let out = '';
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    const end = idx + m[0].length;
    // key：后面紧跟冒号（允许空白），不动
    if (/^\s*:/.test(text.slice(end))) continue;
    let raw: string;
    try {
      raw = JSON.parse(`"${m[1]}"`);
    } catch {
      continue;
    }
    const masked = redactor.mask(raw);
    if (masked === raw) continue;
    out += text.slice(last, idx) + `"${JSON.stringify(masked).slice(1, -1)}"`;
    last = end;
  }
  out += text.slice(last);
  return out;
}