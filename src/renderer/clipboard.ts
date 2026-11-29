/**
 * 剪贴板统一入口。
 *
 * 为什么需要这层：Electron 主进程把浏览器权限一律拒绝（见 electron/main.mjs），
 * 渲染进程直接调 `navigator.clipboard.writeText` 会被 `NotAllowedError` 拒掉，
 * 而各视图原来的 catch 都是空的 —— 表现为「点了复制没反应」。
 *
 * 优先级：
 * 1. preload 暴露的 `window.flintkeep.copyText`（主进程 clipboard 模块，不受权限策略影响）；
 * 2. `navigator.clipboard`（浏览器直开的形态）；
 * 3. `document.execCommand('copy')`（老环境兜底，已废弃但仍可用）。
 *
 * 三层都失败时返回 false，由调用方明确提示，不再静默吞错。
 */

type FkBridge = {
  copyText?: (text: string) => Promise<boolean> | boolean;
  readText?: () => Promise<string> | string;
};

function bridge(): FkBridge | undefined {
  return (globalThis as { flintkeep?: FkBridge }).flintkeep;
}

/** execCommand 兜底：必须留在可视文档里才能选中，所以位置固定且透明，不用 display:none */
function legacyCopy(text: string): boolean {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '0';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  try {
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    return document.execCommand('copy');
  } finally {
    document.body.removeChild(ta);
  }
}

/** 复制文本；空串也是合法输入（用于清空剪贴板）。返回是否真的写进去了 */
export async function copyText(text: string): Promise<boolean> {
  const value = String(text ?? '');

  const b = bridge();
  if (b?.copyText) {
    try {
      if (await b.copyText(value)) return true;
    } catch {
      /* 桥接不可用，落到下一层 */
    }
  }

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* 权限被拒或文档无焦点，落到下一层 */
  }

  try {
    return legacyCopy(value);
  } catch {
    return false;
  }
}

/** 读剪贴板；读不到返回空串（用于敏感值 30s 自动清空前的「用户是否又复制了别的东西」判断） */
export async function readClipboardText(): Promise<string> {
  const b = bridge();
  if (b?.readText) {
    try {
      const v = await b.readText();
      if (typeof v === 'string') return v;
    } catch {
      /* 桥接不可用，落到下一层 */
    }
  }
  try {
    return navigator.clipboard?.readText ? await navigator.clipboard.readText() : '';
  } catch {
    return '';
  }
}
