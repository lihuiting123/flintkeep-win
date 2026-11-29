'use strict';
/**
 * Electron preload：只暴露三件事 —— 打开外部链接、写剪贴板、读剪贴板。
 *
 * 为什么必须是 CommonJS 且扩展名为 .cjs：
 * Electron 官方 ESM 文档的兼容矩阵里，Renderer (Sandboxed) 的 preload **不支持 ESM loader**，
 * 沙箱 preload 只能 `require('electron')`。之前用 preload.mjs + `import`，在 `sandbox: true`
 * 下脚本根本不执行，`window.flintkeep` 因此从未存在（外部链接、复制全部失效）。
 *
 * 安全边界：主进程侧对每个通道都再校验一次调用来源 origin，并限制协议/长度；
 * 渲染层传什么都不能借这条通道读任意文件或执行命令。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('flintkeep', {
  /** 打开外部链接；返回是否成功（失败不抛，界面自行提示） */
  openExternal: (url) => ipcRenderer.invoke('fk:openExternal', String(url)),
  /** 写剪贴板：绕开 Chromium 权限请求，主进程用 clipboard 模块直接写 */
  copyText: (text) => ipcRenderer.invoke('fk:clipboardWrite', String(text)),
  /** 读剪贴板：只用于「敏感值 30 秒后是否还被自己占着」的校验 */
  readText: () => ipcRenderer.invoke('fk:clipboardRead'),
});
