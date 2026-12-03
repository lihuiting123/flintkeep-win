/**
 * 脱敏统计：从审计日志的 redact_applied / redact_blocked 事件里聚合「遮蔽了多少值」。
 *
 * 只读审计原文，不接触任何原值——事件里本来就只有 kind / head / len / n。
 * 抽成纯函数是为了能直接测：聚合口径错了，页面上的数字就是错的。
 */

export interface RedactDay {
  /** YYYY-MM-DD */
  day: string;
  /** 当天遮蔽的值个数 */
  n: number;
  /** 当天被拦截的请求数 */
  blocked: number;
}

export interface RedactStat {
  /** 区间内遮蔽的值总个数（按事件里的 n 累加，不是请求数） */
  total: number;
  /** 发生过遮蔽的请求数 */
  requests: number;
  /** 被拦截（未发往上游）的请求数 */
  blocked: number;
  /** 按类别累计，如 { api_key: 12, email: 3 } */
  byKind: Record<string, number>;
  /** 按天，升序 */
  byDay: RedactDay[];
  /** 最近一次遮蔽的时间（ISO），没有则为 null */
  lastAt: string | null;
}

const DAY_MS = 86400000;

export function statsFromAuditLines(lines: string[], days = 7, now: number = Date.now()): RedactStat {
  const span = Math.max(1, Math.floor(days));
  const since = now - span * DAY_MS;
  const byKind: Record<string, number> = {};
  const dayMap = new Map<string, RedactDay>();
  let total = 0;
  let requests = 0;
  let blocked = 0;
  let lastAt: string | null = null;

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // 坏行跳过：审计文件是追加写的，崩溃时可能留半行
    }
    if (e?.action !== 'redact_applied' && e?.action !== 'redact_blocked') continue;
    const ts = Date.parse(String(e.ts || ''));
    if (!Number.isFinite(ts) || ts < since) continue;
    const day = new Date(ts).toISOString().slice(0, 10);
    const rec = dayMap.get(day) || { day, n: 0, blocked: 0 };

    if (e.action === 'redact_applied') {
      requests += 1;
      let n = 0;
      for (const v of Array.isArray(e.values) ? e.values : []) {
        const c = Number(v?.n) > 0 ? Number(v.n) : 1;
        n += c;
        const k = String(v?.kind || 'unknown');
        byKind[k] = (byKind[k] || 0) + c;
      }
      // 事件里没有 values 也算一次遮蔽请求，但个数无从得知，按 1 记
      if (n === 0) n = 1;
      total += n;
      rec.n += n;
      if (!lastAt || ts > Date.parse(lastAt)) lastAt = String(e.ts);
    } else {
      blocked += 1;
      rec.blocked += 1;
    }
    dayMap.set(day, rec);
  }

  return {
    total,
    requests,
    blocked,
    byKind,
    byDay: [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day)),
    lastAt,
  };
}