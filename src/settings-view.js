'use strict';

// Shared by the MCP server and the standalone monitor. Keep filesystem access
// and the choice of execution environment outside this projection.
const { normalizeWorkspacePath, conversationScopeKey } = require('./workspace-key');
const { FIELDS } = require('./settings-scopes');

function settingsTarget(args, run) {
  const cwd = args.cwd ?? run?.cwd ?? '';
  const workspace = normalizeWorkspacePath(cwd);
  const workspaceKey = normalizeWorkspacePath(args.workspace_key?.trim()).key || workspace.key;
  const workspaceName = workspaceKey === workspace.key ? workspace.name : normalizeWorkspacePath(workspaceKey).name;
  const conversationId = (args.conversation_id ?? run?.conversationId)?.trim() || '';
  const threadId = (args.thread_id ?? run?.threadId ?? run?.resumedFromThreadId)?.trim() || '';
  const conversationKey = conversationScopeKey({ workspaceKey, conversationId, threadId });
  const aliasThreadKey = conversationScopeKey({ threadId });
  const conversationLabel = run?.conversationTitle || run?.title || conversationId || threadId;
  return { cwd, workspaceKey, workspaceName, conversationId, threadId, conversationKey, aliasThreadKey, conversationLabel };
}

function settingsView(resolved, target, scope, preview) {
  const { all, workspaceOverride, conversationOverride, fieldScopes, activeScope, effectiveSettings: settings } = resolved;
  const { workspaceKey, workspaceName, cwd, conversationLabel } = target;
  const raw = scope === 'global' ? all.global : scope === 'workspace' ? workspaceOverride : conversationOverride;
  const scopeSettings = { updatedAt: raw?.updatedAt ?? null };
  const inherited = resolved.parentFor(scope);
  const scoped = {};
  const sources = {};
  for (const field of FIELDS) {
    scopeSettings[field] = raw?.[field] ?? 'inherit';
    scoped[field] = raw?.[field] ?? inherited[field].value;
    sources[field] = raw?.[field] !== undefined ? scope : inherited[field].from;
  }
  const effectivePreview = preview(settings, fieldScopes);
  return {
    scope, target: { workspaceKey, workspaceName, cwd, conversationKey: resolved.conversationKey, conversationLabel,
      canTargetWorkspace: !!workspaceKey, canTargetConversation: !!target.conversationKey },
    settings, scopeSettings, inherited, fieldScopes, activeScope,
    hasWorkspaceOverride: !!workspaceOverride, hasConversationOverride: !!conversationOverride,
    overrideKeys: { workspaces: Object.keys(all.workspaces), conversations: Object.keys(all.conversations) },
    effectivePreview, scopePreview: scope === 'conversation' ? effectivePreview : preview(scoped, sources),
  };
}

function settingsSummary({ settings, effectivePreview, target, activeScope, hasWorkspaceOverride, hasConversationOverride, overrideKeys }) {
  return { ...settings, effectiveModel: effectivePreview.model, effectiveEffort: effectivePreview.reasoningEffort,
    effectiveServiceTier: effectivePreview.serviceTier, activeScope: activeScope || 'global',
    targetWorkspaceKey: target?.workspaceKey ?? '', targetConversationKey: target?.conversationKey ?? null,
    hasWorkspaceOverride: !!hasWorkspaceOverride, hasConversationOverride: !!hasConversationOverride,
    overrideKeys: overrideKeys || { workspaces: [], conversations: [] } };
}

module.exports = { settingsTarget, settingsView, settingsSummary };
