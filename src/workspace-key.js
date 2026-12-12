'use strict';

// Keep identity independent of the host OS. The browser also groups paths
// from other systems, including drive roots and UNC shares.
function normalizeWorkspacePath(cwd = '') {
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(cwd);
  const path = windows ? cwd.replace(/\\/g, '/') : cwd;
  const root = path.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/i)?.[0] || '';
  const segments = [];
  for (const part of path.slice(root.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && segments.length && segments.at(-1) !== '..') segments.pop();
    else if (part !== '..' || !root) segments.push(part);
  }
  const normalized = root.replace(/\/?$/, root ? '/' : '') + segments.join('/');
  const key = windows ? normalized.toLowerCase() : normalized;
  const name = normalized.split('/').filter(Boolean).at(-1) || normalized || '未知工作区';
  return { key, name, normalized };
}

function conversationScopeKey({ cwd, workspaceKey, conversationId, threadId } = {}) {
  const key = workspaceKey || (cwd && normalizeWorkspacePath(cwd).key);
  const id = conversationId?.trim();
  if (key && id) return 'conv:' + key + '::' + id;
  return threadId?.trim() ? 'thread:' + threadId.trim() : null;
}

module.exports = { normalizeWorkspacePath, conversationScopeKey };
