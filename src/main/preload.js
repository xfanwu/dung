'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const subscribe = (channel) => (callback) => {
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  getState: () => ipcRenderer.invoke('state:get'),
  installEngine: () => ipcRenderer.invoke('engine:install'),
  restartEngine: () => ipcRenderer.invoke('engine:restart'),
  toolStatus: () => ipcRenderer.invoke('tools:status'),
  agents: () => ipcRenderer.invoke('agents:list'),
  connectAgent: (id) => ipcRenderer.invoke('agents:connect', id),
  disconnectAgent: (id) => ipcRenderer.invoke('agents:disconnect', id),
  copyAgentSetup: (id) => ipcRenderer.invoke('agents:copy', id),
  installExtractor: () => ipcRenderer.invoke('extractor:install'),
  checkUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  openUpdate: () => ipcRenderer.invoke('update:open'),
  applyUpdate: () => ipcRenderer.invoke('update:apply'),
  trash: (target) => ipcRenderer.invoke('file:trash', target),
  untrash: (token) => ipcRenderer.invoke('file:untrash', token),
  onTrashFailed: subscribe('file:trash-failed'),
  onClipboardLink: subscribe('clipboard:link'),
  onSettings: subscribe('settings:changed'),
  onUpdateStatus: subscribe('update:status'),
  onUpdateProgress: subscribe('update:progress'),
  onOpenSettings: subscribe('ui:open-settings'),
  onView: subscribe('ui:view'),
  openExternal: (url) => ipcRenderer.invoke('shell:external', url),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  add: (urls, options) => ipcRenderer.invoke('download:add', { urls, options }),
  resolveConflict: (id, action) => ipcRenderer.invoke('download:resolve', { id, action }),
  onConflict: subscribe('download:conflict'),
  pause: (gid) => ipcRenderer.invoke('download:pause', gid),
  retry: (gid) => ipcRenderer.invoke('download:retry', gid),
  resume: (gid) => ipcRenderer.invoke('download:resume', gid),
  remove: (gid) => ipcRenderer.invoke('download:remove', gid),
  clearFinished: () => ipcRenderer.invoke('history:clear'),
  forgetHistory: (id) => ipcRenderer.invoke('history:forget', id),
  chooseDir: () => ipcRenderer.invoke('dialog:dir'),
  reveal: (target) => ipcRenderer.invoke('shell:reveal', target),
  open: (target) => ipcRenderer.invoke('app:open', target),
  onUpdate: subscribe('engine:update'),
  onStatus: subscribe('engine:status'),
  onVerify: subscribe('verify:result'),
  onLog: subscribe('engine:log'),
});
