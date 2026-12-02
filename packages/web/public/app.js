const state = {
  view: 'projects',
  projects: [],
  filter: 'all',
  search: '',
  selectedPath: null,
  detail: null,
  activeTab: 'conversations',
  activeMemorySection: 'project',
  selectedConversation: null,
  previewMode: 'full',
  conversationData: null,
  mcpStatus: null,
  agyRuntime: null,
  skillsStatus: null,
  skillSyncMode: 'symlink',
  expandedPaths: new Set(),
  checkedSessions: new Map(), // rootPath -> Set<sessionId>
  pendingSyncProject: null,
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtRelativeTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 2000) return '—';
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  return d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function fmtFullTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 2000) return '—';
  return d.toLocaleString('zh-CN', { hour12: false });
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

async function copyText(text, label) {
  try {
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.copyText) {
      window.webkit.messageHandlers.copyText.postMessage(String(text));
      showToast(`已复制${label}`);
      return;
    }
    await navigator.clipboard.writeText(text);
    showToast(`已复制${label}`);
  } catch {
    showToast('复制失败，请手动复制');
  }
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

// Theme persistence
function initTheme() {
  const saved = localStorage.getItem('agent-bridge-theme') || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
}

document.getElementById('btnThemeToggle').addEventListener('click', () => {
  const curr = document.documentElement.getAttribute('data-theme') || 'dark';
  const next = curr === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('agent-bridge-theme', next);
});

async function loadAll() {
  const [projRes, mcpRes, skillsRes, agyRuntimeRes] = await Promise.all([
    api('/api/projects'),
    api('/api/mcp/status'),
    api('/api/skills/status').catch(() => null),
    api('/api/antigravity/status').catch(() => null),
  ]);
  state.projects = projRes.projects || [];
  state.mcpStatus = mcpRes;
  state.skillsStatus = skillsRes;
  state.agyRuntime = agyRuntimeRes;
  renderBridgePills();

  // Auto-select first project if none selected yet
  if (!state.selectedPath && state.projects.length > 0) {
    state.selectedPath = state.projects[0].rootPath;
  }

  renderProjectList();
  if (state.view === 'mcp') {
    renderMcpView();
  }
  if (state.view === 'skills') {
    renderSkillsView();
  }
  if (state.selectedPath) {
    await loadProjectDetail(state.selectedPath);
  }
}

function renderBridgePills() {
  const container = document.getElementById('bridgeStatusPills');
  const m = state.mcpStatus;
  if (!m) {
    container.innerHTML = '';
    return;
  }
  const agyOk = m.antigravity.bridgeConfigured;
  const codexOk = m.codex.bridgeConfigured;
  const rt = state.agyRuntime;
  let agyPillClass = agyOk ? 'ok' : 'warn';
  let agyPillText = agyOk ? 'Antigravity 已接入' : 'Antigravity 未配置';
  let agyPillTitle = 'Antigravity MCP 配置状态';
  if (agyOk && rt) {
    if (rt.connected) {
      agyPillClass = 'ok';
      agyPillText = 'Antigravity 实时';
      agyPillTitle = `已连接 Antigravity Conversations API（来源：${rt.source}），可直接实时推送聊天框`;
    } else if (rt.pendingCount > 0) {
      agyPillClass = 'warn';
      agyPillText = `Antigravity 待推送 (${rt.pendingCount})`;
      agyPillTitle =
        '已有待推送队列；请在 Antigravity Automations 中启用「Agent Bridge Runtime Sync」Sidecar，启用后将自动连接并推送';
    } else {
      agyPillClass = 'ok';
      agyPillText = 'Antigravity 已接入';
      agyPillTitle =
        'MCP 与 Sidecar 配置已就绪；请在 Antigravity Automations 中启用「Agent Bridge Runtime Sync」以保持跨重启自动推送';
    }
  }
  container.innerHTML = `
    <span class="pill ${agyPillClass}" title="${esc(agyPillTitle)}"><span class="dot"></span>${esc(agyPillText)}</span>
    <span class="pill ${codexOk ? 'ok' : 'warn'}" title="Codex MCP 配置状态"><span class="dot"></span>Codex ${codexOk ? '已接入' : '未配置'}</span>
  `;
}

function getSearchTokens() {
  return state.search
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function getMatchingConversationTitle(p, tokens) {
  if (!tokens.length) return null;
  const convs = [
    ...(p.agents?.codex?.conversations || []),
    ...(p.agents?.antigravity?.conversations || []),
  ];
  for (const c of convs) {
    const title = (c.title || '').toLowerCase();
    if (tokens.some((t) => title.includes(t))) {
      return c.title;
    }
  }
  return null;
}

function getFilteredProjects() {
  const tokens = getSearchTokens();
  return state.projects.filter((p) => {
    if (state.filter === 'synced' && !(p.syncConfig && p.syncConfig.enabled)) return false;
    if (state.filter === 'antigravity' && !p.agents.antigravity.detected) return false;
    if (state.filter === 'codex' && !p.agents.codex.detected) return false;
    if (tokens.length > 0) {
      const convTitles = [
        ...(p.agents?.codex?.conversations || []).map((c) => c.title || ''),
        ...(p.agents?.antigravity?.conversations || []).map((c) => c.title || ''),
      ].join(' ');
      const hay = `${p.name || ''} ${p.syncConfig?.name || ''} ${p.rootPath || ''} ${convTitles}`.toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) return false;
    }
    return true;
  });
}

function renderProjectList() {
  const tokens = getSearchTokens();
  const filtered = getFilteredProjects();
  const syncedCount = state.projects.filter((p) => p.syncConfig?.enabled).length;
  document.getElementById('projectCount').textContent =
    tokens.length > 0
      ? `匹配 ${filtered.length} / ${state.projects.length} 个项目 · 已同步 ${syncedCount} 个`
      : `共 ${state.projects.length} 个项目 · 已同步 ${syncedCount} 个`;

  const listEl = document.getElementById('projectList');
  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="muted" style="padding:20px;text-align:center;">没有匹配的项目</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((p) => {
      const isSelected = state.selectedPath === p.rootPath;
      const enabled = Boolean(p.syncConfig?.enabled);
      const codexConvs = p.agents.codex.conversations || [];
      const isExpanded = state.expandedPaths.has(p.rootPath);
      const syncedSet = new Set(p.syncedCodexIds || []);
      const pendingSet = new Set(p.pendingCodexIds || []);
      const checkedSet = state.checkedSessions.get(p.rootPath) || new Set();

      const subThreadsHtml =
        isExpanded && codexConvs.length > 0
          ? `<div class="sub-threads" onclick="event.stopPropagation()">
              ${codexConvs
                .map((c) => {
                  const synced = syncedSet.has(c.id);
                  const queued = !synced && pendingSet.has(c.id);
                  const checked = checkedSet.has(c.id);
                  return `
                    <label class="sub-thread-row" title="${esc(c.title)}">
                      <input type="checkbox" class="sub-thread-chk" data-path="${esc(p.rootPath)}" data-sid="${esc(c.id)}" ${checked ? 'checked' : ''} />
                      <span class="sub-thread-title">${esc(c.title)}</span>
                      ${synced ? `<span class="badge badge-sync">已同步</span>` : queued ? `<span class="badge badge-warn">待推送</span>` : ''}
                    </label>
                  `;
                })
                .join('')}
              <div class="sub-threads-foot">
                <span class="muted">已勾选 ${checkedSet.size} / ${codexConvs.length}</span>
                <button class="btn btn-sm btn-primary btn-sync-checked" data-path="${esc(p.rootPath)}" ${checkedSet.size === 0 ? 'disabled' : ''}>同步已勾选</button>
              </div>
            </div>`
          : '';

      const matchedConvTitle = tokens.length > 0 ? getMatchingConversationTitle(p, tokens) : null;

      return `
        <div class="project-item ${isSelected ? 'selected' : ''}" data-path="${esc(p.rootPath)}">
          <div class="project-item-top">
            <span class="project-name" title="${esc(p.name)}">${esc(p.name)}</span>
            <div class="project-top-actions" onclick="event.stopPropagation()">
              ${
                codexConvs.length > 0
                  ? `<button class="expand-btn" data-path="${esc(p.rootPath)}" title="${isExpanded ? '收起聊天框列表' : '展开勾选聊天框'}">${isExpanded ? '▾' : '▸'}</button>`
                  : ''
              }
              <label class="switch" title="${enabled ? '点击关闭同步' : '点击开启同步'}">
                <input type="checkbox" class="quick-sync-toggle" data-path="${esc(p.rootPath)}" data-name="${esc(p.name)}" ${enabled ? 'checked' : ''} />
                <span class="slider"></span>
              </label>
            </div>
          </div>
          <div class="project-path" title="${esc(p.rootPath)}">${esc(p.rootPath)}</div>
          ${matchedConvTitle ? `<div class="project-path" style="color:var(--accent);opacity:0.9;" title="${esc(matchedConvTitle)}">命中对话：${esc(matchedConvTitle)}</div>` : ''}
          <div class="project-item-foot">
            <div class="badges">
              ${p.agents.antigravity.detected ? `<span class="badge badge-agy">AGY · ${p.agents.antigravity.conversationCount}</span>` : ''}
              ${p.agents.codex.detected ? `<span class="badge badge-codex">Codex · ${p.agents.codex.conversationCount}</span>` : ''}
              ${enabled && p.syncConfig?.autoSync ? `<span class="badge badge-sync">自动</span>` : ''}
            </div>
            <span class="time-label">${fmtRelativeTime(p.latestActivityAt)}</span>
          </div>
          ${subThreadsHtml}
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.project-item').forEach((el) => {
    el.addEventListener('click', () => {
      const p = el.getAttribute('data-path');
      state.selectedPath = p;
      state.selectedConversation = null;
      state.conversationData = null;
      renderProjectList();
      loadProjectDetail(p);
    });
  });

  listEl.querySelectorAll('.expand-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.getAttribute('data-path');
      if (state.expandedPaths.has(p)) {
        state.expandedPaths.delete(p);
      } else {
        state.expandedPaths.add(p);
      }
      renderProjectList();
    });
  });

  listEl.querySelectorAll('.sub-thread-chk').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const p = e.target.getAttribute('data-path');
      const sid = e.target.getAttribute('data-sid');
      let set = state.checkedSessions.get(p);
      if (!set) {
        set = new Set();
        state.checkedSessions.set(p, set);
      }
      if (e.target.checked) set.add(sid);
      else set.delete(sid);
      renderProjectList();
    });
  });

  listEl.querySelectorAll('.btn-sync-checked').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rootPath = btn.getAttribute('data-path');
      const set = state.checkedSessions.get(rootPath);
      if (!set || set.size === 0) return;
      btn.disabled = true;
      btn.textContent = '同步中...';
      try {
        const res = await api('/api/sync-to-antigravity', {
          method: 'POST',
          body: JSON.stringify({ rootPath, sessionIds: Array.from(set) }),
        });
        state.checkedSessions.delete(rootPath);
        if (res.queued) {
          showToast(res.message || `已将 ${res.queuedCount} 个聊天框加入待推送队列`);
        } else {
          showToast(res.message || `已同步 ${res.createdCount} 个聊天框到 Antigravity（待机模式，不消耗多余 Token）`);
        }
        await loadAll();
      } catch (err) {
        showToast(err.message);
        renderProjectList();
      }
    });
  });

  listEl.querySelectorAll('.quick-sync-toggle').forEach((chk) => {
    chk.addEventListener('change', async (e) => {
      const rootPath = e.target.getAttribute('data-path');
      const name = e.target.getAttribute('data-name');
      const enabled = e.target.checked;
      const proj = state.projects.find((item) => item.rootPath === rootPath);

      if (!enabled) {
        try {
          await api('/api/projects/sync', {
            method: 'POST',
            body: JSON.stringify({ rootPath, name, enabled: false }),
          });
          showToast(`已关闭「${name}」同步`);
          await loadAll();
        } catch (err) {
          showToast(err.message);
          await loadAll();
        }
        return;
      }

      const codexConvs = proj?.agents.codex.conversations || [];
      const syncedCodexSet = new Set(proj?.syncedCodexIds || []);
      const pendingCodexCount = codexConvs.filter(
        (c) => !syncedCodexSet.has(c.id) && !(c.title || '').trim().startsWith('[Antigravity]'),
      ).length;

      const agyConvs = proj?.agents.antigravity.conversations || [];
      const syncedAgySet = new Set(proj?.syncedAgyIds || []);
      const pendingAgyCount = agyConvs.filter(
        (c) => !syncedAgySet.has(c.id) && !(c.title || '').trim().startsWith('[Codex]'),
      ).length;

      try {
        await api('/api/projects/sync', {
          method: 'POST',
          body: JSON.stringify({ rootPath, name, enabled: true, autoSync: true }),
        });

        const parts = [];
        if (pendingCodexCount > 0) {
          showToast(`正在同步「${name}」的 ${pendingCodexCount} 个 Codex 窗口到 Antigravity...`);
          const resAgy = await api('/api/sync-to-antigravity', {
            method: 'POST',
            body: JSON.stringify({ rootPath, syncAll: true }),
          });
          if (resAgy.queued) {
            parts.push(`Codex→AGY 已入队 ${resAgy.queuedCount} 个`);
          } else if (resAgy.createdCount > 0) {
            parts.push(`Codex→AGY 已同步 ${resAgy.createdCount} 个`);
          }
        }
        if (pendingAgyCount > 0) {
          showToast(`正在同步「${name}」的 ${pendingAgyCount} 个 Antigravity 窗口到 Codex...`);
          const resCodex = await api('/api/sync-to-codex', {
            method: 'POST',
            body: JSON.stringify({ rootPath, syncAll: true }),
          });
          if (resCodex.createdCount > 0) {
            parts.push(`AGY→Codex 已同步 ${resCodex.createdCount} 个`);
          }
        }

        showToast(
          parts.length > 0
            ? `已开启「${name}」自动同步（${parts.join('，')}）`
            : `已开启「${name}」自动同步`,
        );
        await loadAll();
      } catch (err) {
        showToast(err.message);
        await loadAll();
      }
    });
  });
}

async function loadProjectDetail(rootPath) {
  try {
    const detail = await api(`/api/project-detail?path=${encodeURIComponent(rootPath)}`);
    state.detail = detail;
    // Auto-select latest conversation if none selected for this project
    if (
      detail.conversations.length > 0 &&
      (!state.selectedConversation ||
        !detail.conversations.some(
          (c) => c.id === state.selectedConversation.id && c.agent === state.selectedConversation.agent,
        ))
    ) {
      state.selectedConversation = detail.conversations[0];
      renderDetailPane();
      await loadConversationPreview(detail.conversations[0]);
      return;
    }
    renderDetailPane();
  } catch (err) {
    showToast(err.message);
  }
}

async function loadConversationPreview(conv) {
  state.selectedConversation = conv;
  try {
    const data = await api(
      `/api/conversation?agent=${encodeURIComponent(conv.agent)}&path=${encodeURIComponent(state.detail.rootPath)}&sessionId=${encodeURIComponent(conv.id)}&mode=${encodeURIComponent(state.previewMode)}`,
    );
    state.conversationData = data;
    renderDetailPane();
  } catch (err) {
    showToast(err.message);
  }
}

function renderDetailPane() {
  const pane = document.getElementById('detailPane');
  const d = state.detail;
  if (!d) {
    pane.innerHTML = `<div class="empty-state"><img src="/logo.jpg" alt="Agent Bridge" class="empty-logo" /><h2>选择左侧项目开始接力</h2></div>`;
    return;
  }

  const sc = d.syncConfig;
  const enabled = Boolean(sc?.enabled);
  const autoSync = sc ? sc.autoSync : true;
  const syncMode = sc ? sc.syncMode : 'full';
  const projMeta = state.projects.find((p) => p.rootPath === d.rootPath);
  const displayName = sc?.name || projMeta?.name || d.rootPath.split('/').pop();

  const syncedCodexIds = new Set();
  const syncedAgyIds = new Set();
  for (const s of d.syncedConversations || []) {
    if (s.sourceAgent === 'codex') syncedCodexIds.add(s.sourceSessionId);
    if (s.targetAgent === 'codex') syncedCodexIds.add(s.targetConversationId);
    if (s.sourceAgent === 'antigravity') syncedAgyIds.add(s.sourceSessionId);
    if (s.targetAgent === 'antigravity') syncedAgyIds.add(s.targetConversationId);
  }
  const codexConvList = (d.conversations || []).filter((c) => c.agent === 'codex');
  const agyConvList = (d.conversations || []).filter((c) => c.agent === 'antigravity');
  const pendingCodexCount = codexConvList.filter((c) => !syncedCodexIds.has(c.id)).length;
  const pendingAgyCount = agyConvList.filter((c) => !syncedAgyIds.has(c.id)).length;

  pane.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <h2 title="${esc(displayName)}">${esc(displayName)}</h2>
          <div class="path-row">
            <span id="btnCopyPath" class="path-chip" title="点击复制路径：${esc(d.rootPath)}">${esc(d.rootPath)}</span>
            ${sc?.lastSyncedAt ? `<span class="muted">最近同步：${fmtRelativeTime(sc.lastSyncedAt)}</span>` : ''}
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${
            enabled && codexConvList.length > 0
              ? `<button id="btnPushAllToAgy" class="btn btn-sm btn-primary" title="将该项目下所有未同步的 Codex 聊天框批量推送到 Antigravity">
                  ${pendingCodexCount > 0 ? `同步到 Antigravity (${pendingCodexCount})` : 'Codex 已全部同步 ✓'}
                </button>`
              : ''
          }
          ${
            enabled && agyConvList.length > 0
              ? `<button id="btnPushAllToCodex" class="btn btn-sm ${pendingAgyCount > 0 ? 'btn-primary' : 'btn-subtle'}" title="将该项目下所有未同步的 Antigravity 聊天框同步到 Codex 左侧">
                  ${pendingAgyCount > 0 ? `同步到 Codex (${pendingAgyCount})` : 'Antigravity 已全部同步 ✓'}
                </button>`
              : ''
          }
          ${enabled ? `<button id="btnSnapshot" class="btn btn-sm">刷新快照</button>` : ''}
          ${sc ? `<button id="btnRemoveReg" class="btn btn-sm btn-danger">移除登记</button>` : ''}
        </div>
      </div>

      <div class="controls-grid">
        <div class="control-group">
          <div class="toggle-item">
            <label class="switch">
              <input id="chkEnabled" type="checkbox" ${enabled ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
            <span>开启跨 Agent 同步</span>
          </div>

          <div class="toggle-item">
            <label class="switch">
              <input id="chkAutoSync" type="checkbox" ${autoSync ? 'checked' : ''} ${!enabled ? 'disabled' : ''} />
              <span class="slider"></span>
            </label>
            <span>自动同步</span>
          </div>
        </div>

        <div class="toggle-item">
          <span class="muted">同步粒度</span>
          <div class="mode-segment">
            <button class="mode-btn ${syncMode === 'summary' ? 'active' : ''}" data-mode="summary" ${!enabled ? 'disabled' : ''}>精简摘要</button>
            <button class="mode-btn ${syncMode === 'full' ? 'active' : ''}" data-mode="full" ${!enabled ? 'disabled' : ''}>完整原文</button>
          </div>
        </div>
      </div>

      ${
        d.gitStatus?.isGitRepo
          ? `<div class="git-banner ${d.gitStatus.dirtyFiles.length === 0 ? 'clean' : ''}">
              <strong>Git · ${esc(d.gitStatus.branch || 'HEAD')}</strong>
              <span>${
                d.gitStatus.dirtyFiles.length > 0
                  ? `未提交改动 ${d.gitStatus.dirtyFiles.length} 个（${d.gitStatus.dirtyFiles.slice(0, 4).map(esc).join('，')}${d.gitStatus.dirtyFiles.length > 4 ? ' 等' : ''}）`
                  : '工作区干净，可安全切换'
              }</span>
            </div>`
          : ''
      }
    </div>

    <div class="panel">
      <div class="tabs">
        <button class="tab ${state.activeTab === 'conversations' ? 'active' : ''}" data-tab="conversations">对话时间线 (${d.conversations.length})</button>
        <button class="tab ${state.activeTab === 'skills' ? 'active' : ''}" data-tab="skills">项目 Skills (${(d.projectSkills?.items || []).length})</button>
        <button class="tab ${state.activeTab === 'memory' ? 'active' : ''}" data-tab="memory">共享记忆</button>
        <button class="tab ${state.activeTab === 'messages' ? 'active' : ''}" data-tab="messages">交接消息 (${d.messages.length})</button>
        <button class="tab ${state.activeTab === 'activities' ? 'active' : ''}" data-tab="activities">活动记录 (${d.activities.length})</button>
      </div>
      <div id="tabBody">${renderTabBody(d)}</div>
    </div>
  `;

  document.getElementById('btnCopyPath')?.addEventListener('click', () => copyText(d.rootPath, '项目路径'));

  document.getElementById('btnPushAllToAgy')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnPushAllToAgy');
    btn.disabled = true;
    btn.textContent = '批量同步中...';
    try {
      const res = await api('/api/sync-to-antigravity', {
        method: 'POST',
        body: JSON.stringify({
          rootPath: d.rootPath,
          syncAll: true,
          mode: syncMode,
        }),
      });
      if (res.queued) {
        showToast(res.message || `已将 ${res.queuedCount} 个聊天框加入待推送队列`);
      } else if (res.createdCount > 0) {
        showToast(res.message || `已成功同步 ${res.createdCount} 个 Codex 对话到 Antigravity`);
      } else {
        showToast(res.message || '所有对话均已同步');
      }
      await loadAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btnPushAllToCodex')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnPushAllToCodex');
    btn.disabled = true;
    btn.textContent = '正在同步到 Codex...';
    try {
      const res = await api('/api/sync-to-codex', {
        method: 'POST',
        body: JSON.stringify({
          rootPath: d.rootPath,
          syncAll: true,
          mode: syncMode,
        }),
      });
      showToast(res.message || '已完成同步到 Codex');
      await loadAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  const saveSyncSettings = async (overrideMode) => {
    const nextEnabled = document.getElementById('chkEnabled').checked;
    const nextAuto = document.getElementById('chkAutoSync').checked;
    const nextMode = overrideMode || syncMode;
    try {
      await api('/api/projects/sync', {
        method: 'POST',
        body: JSON.stringify({
          rootPath: d.rootPath,
          name: displayName,
          enabled: nextEnabled,
          autoSync: nextAuto,
          syncMode: nextMode,
        }),
      });
      showToast(nextEnabled ? '同步设置已保存' : '已关闭该项目同步');
      await loadAll();
    } catch (err) {
      showToast(err.message);
    }
  };

  document.getElementById('chkEnabled').addEventListener('change', (e) => {
    const nextEnabled = e.target.checked;
    if (nextEnabled && pendingCodexCount > 0 && projMeta) {
      openSyncChoiceModal(projMeta, pendingCodexCount);
      return;
    }
    saveSyncSettings();
  });
  document.getElementById('chkAutoSync').addEventListener('change', () => saveSyncSettings());
  pane.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => saveSyncSettings(btn.getAttribute('data-mode')));
  });

  document.getElementById('btnSnapshot')?.addEventListener('click', async () => {
    try {
      await api('/api/project-snapshot', {
        method: 'POST',
        body: JSON.stringify({ projectId: sc.id }),
      });
      showToast('已刷新 .shared-agent/HANDOFF.md 快照');
      await loadProjectDetail(d.rootPath);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('btnRemoveReg')?.addEventListener('click', () => {
    openRemoveRegModal(sc, displayName);
  });

  pane.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.getAttribute('data-tab');
      renderDetailPane();
    });
  });

  bindTabEvents(d);
}

function renderTabBody(d) {
  if (state.activeTab === 'conversations') {
    if (d.conversations.length === 0) {
      return `<p class="muted" style="padding:12px 0;">该项目下尚未检测到 Antigravity 或 Codex 的本地对话记录。</p>`;
    }
    const syncedCodexIds = new Set();
    const syncedAgyIds = new Set();
    const pendingCodexIds = new Set((d.pendingAntigravitySyncs || []).map((x) => x.sourceSessionId));
    for (const s of d.syncedConversations || []) {
      if (s.sourceAgent === 'codex') syncedCodexIds.add(s.sourceSessionId);
      if (s.targetAgent === 'codex') syncedCodexIds.add(s.targetConversationId);
      if (s.sourceAgent === 'antigravity') syncedAgyIds.add(s.sourceSessionId);
      if (s.targetAgent === 'antigravity') syncedAgyIds.add(s.targetConversationId);
    }
    const listHtml = d.conversations
      .map((c) => {
        const active = state.selectedConversation?.id === c.id && state.selectedConversation?.agent === c.agent;
        const isSynced =
          (c.agent === 'codex' && syncedCodexIds.has(c.id)) ||
          (c.agent === 'antigravity' && syncedAgyIds.has(c.id));
        const isQueued = !isSynced && c.agent === 'codex' && pendingCodexIds.has(c.id);
        return `
          <div class="conv-item ${active ? 'active' : ''}" data-conv-id="${esc(c.id)}" data-conv-agent="${esc(c.agent)}">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;gap:6px;">
              <div style="display:flex;align-items:center;gap:5px;">
                <span class="badge ${c.agent === 'antigravity' ? 'badge-agy' : 'badge-codex'}">${c.agent === 'antigravity' ? 'Antigravity' : 'Codex'}</span>
                ${isSynced ? `<span class="badge badge-sync">已同步</span>` : isQueued ? `<span class="badge badge-warn">待推送</span>` : ''}
              </div>
              <span class="time-label">${fmtRelativeTime(c.updatedAt)}</span>
            </div>
            <div class="conv-title" title="${esc(c.title)}">${esc(c.title)}</div>
          </div>
        `;
      })
      .join('');

    let previewHtml = `<p class="muted">正在解码对话记录...</p>`;
    if (state.conversationData && state.selectedConversation) {
      const cd = state.conversationData;
      const canPushToAgy = state.selectedConversation.agent === 'codex' && d.syncConfig?.enabled;
      const canPushToCodex = state.selectedConversation.agent === 'antigravity' && d.syncConfig?.enabled;
      const alreadyCodexSynced = syncedCodexIds.has(state.selectedConversation.id);
      const alreadyAgySynced = syncedAgyIds.has(state.selectedConversation.id);
      previewHtml = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:8px;flex-wrap:wrap;">
          <div class="muted">共 ${cd.totalTurns} 轮 · ${cd.mode === 'full' ? '完整原文' : '精简摘要'}</div>
          <div style="display:flex;align-items:center;gap:8px;">
            ${
              canPushToAgy
                ? `<button id="btnPushSingleToAgy" class="btn btn-sm ${alreadyCodexSynced ? 'btn-subtle' : 'btn-primary'}">${alreadyCodexSynced ? '重新推送到 Antigravity' : '推送此条到 Antigravity'}</button>`
                : ''
            }
            ${
              canPushToCodex
                ? `<button id="btnPushSingleToCodex" class="btn btn-sm ${alreadyAgySynced ? 'btn-subtle' : 'btn-primary'}">${alreadyAgySynced ? '回流提醒到 Codex' : '同步此条到 Codex'}</button>`
                : ''
            }
            <div class="mode-segment">
              <button id="btnPreviewSummary" class="mode-btn ${state.previewMode === 'summary' ? 'active' : ''}">摘要</button>
              <button id="btnPreviewFull" class="mode-btn ${state.previewMode === 'full' ? 'active' : ''}">原文</button>
            </div>
          </div>
        </div>
        ${
          cd.mode === 'summary'
            ? `<div class="turn-bubble">${esc(cd.formatted)}</div>`
            : cd.turns
                .map(
                  (t) => `
                  <div class="turn-bubble ${t.role}">
                    <div class="turn-meta">
                      <span>#${t.index + 1} · ${t.role === 'user' ? '你' : state.selectedConversation.agent}</span>
                      <span>${fmtFullTime(t.timestamp)}</span>
                    </div>
                    <div>${esc(t.content)}</div>
                  </div>
                `,
                )
                .join('') || `<p class="muted">暂无可显示的对话轮次</p>`
        }
      `;
    }

    return `
      <div class="conv-layout">
        <div class="conv-list">${listHtml}</div>
        <div class="conv-preview">${previewHtml}</div>
      </div>
    `;
  }

  if (state.activeTab === 'memory') {
    if (!d.syncConfig?.enabled) {
      return `<p class="muted" style="padding:12px 0;">请先开启该项目的“跨 Agent 同步”，系统会自动初始化 <code>.shared-agent/</code> 共享记忆文件。</p>`;
    }
    const labels = {
      project: 'project.md · 项目背景与约束',
      decisions: 'decisions.md · 技术决策与踩坑',
      tasks: 'tasks.md · 当前进度与待办',
    };
    const sec = state.activeMemorySection;
    return `
      <div class="memory-tabs">
        <div class="mode-segment">
          <button class="mode-btn btn-mem-tab ${sec === 'project' ? 'active' : ''}" data-sec="project">项目背景</button>
          <button class="mode-btn btn-mem-tab ${sec === 'decisions' ? 'active' : ''}" data-sec="decisions">技术决策</button>
          <button class="mode-btn btn-mem-tab ${sec === 'tasks' ? 'active' : ''}" data-sec="tasks">任务进度</button>
        </div>
        <div style="display:flex;align-items:center;gap:10px;">
          <span class="muted">${labels[sec]}</span>
          <button id="btnSaveActiveMem" class="btn btn-sm btn-primary">保存 (⌘S)</button>
        </div>
      </div>
      <textarea id="memEditor" rows="15">${esc(d.memory[sec] || '')}</textarea>
    `;
  }

  if (state.activeTab === 'messages') {
    if (!d.syncConfig?.enabled) {
      return `<p class="muted" style="padding:12px 0;">请先开启该项目的“跨 Agent 同步”以启用双向交接消息。</p>`;
    }
    return `
      <div style="margin-bottom:16px;display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="muted">接收方</span>
            <select id="selMsgTo" style="width:150px;">
              <option value="all">全部 Agent</option>
              <option value="antigravity">Antigravity</option>
              <option value="codex">Codex</option>
            </select>
          </div>
          <button id="btnSendMsg" class="btn btn-primary btn-sm">发送交接备忘</button>
        </div>
        <textarea id="txtNewMsg" rows="3" placeholder="写下你想留给下一个 Agent 的交接要点..."></textarea>
      </div>
      <div>
        ${
          d.messages.length === 0
            ? `<p class="muted">尚无交接消息。</p>`
            : d.messages
                .map(
                  (m) => `
                  <div class="msg-item">
                    <div class="turn-meta">
                      <span><strong>${esc(m.fromAgent)} → ${esc(m.toAgent)}</strong></span>
                      <span>${fmtFullTime(m.createdAt)} · <span class="badge ${m.status === 'unread' ? 'badge-sync' : 'badge-muted'}">${m.status === 'unread' ? '未读' : '已读'}</span></span>
                    </div>
                    <div style="white-space:pre-wrap;">${esc(m.content)}</div>
                  </div>
                `,
                )
                .join('')
        }
      </div>
    `;
  }

  if (state.activeTab === 'skills') {
    const pSkills = d.projectSkills?.items || [];
    if (pSkills.length === 0) {
      return `
        <div style="padding:12px 0;">
          <p class="muted">当前项目下暂未检测到项目级 Skill。</p>
          <p class="muted" style="margin-top:6px;">提示：将项目专属 Skill 放入 <code>.agents/skills/&lt;skill-name&gt;/SKILL.md</code>，Antigravity 与 Codex 将自动共用同一目录，无需手动同步。</p>
        </div>
      `;
    }
    return `
      <p class="muted" style="margin:8px 0 12px;">
        项目级 Skill 位于 <code>.agents/skills/</code> 时天然由 Antigravity 与 Codex 自动共享；若检测到仅单边目录（如 <code>.agent/skills/</code>），可一键在 <code>.agents/skills/</code> 中建立相对软链接共享。
      </p>
      <table>
        <thead>
          <tr>
            <th>Skill 名称</th>
            <th>目录路径</th>
            <th>共享状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${pSkills
            .map((s) => {
              let statusBadge = '<span class="badge badge-sync">已共享（项目级 .agents/skills/）</span>';
              let actionHtml = '<span class="muted">双端自动共享</span>';
              if (s.status === 'agy_only_dir') {
                statusBadge = '<span class="badge badge-warn">仅 Antigravity 目录</span>';
                actionHtml = `<button class="btn btn-sm btn-primary btn-link-proj-skill" data-name="${esc(s.name)}" data-from="${esc(s.relativeDir)}">软链到 .agents/skills/</button>`;
              } else if (s.status === 'broken') {
                statusBadge = '<span class="badge badge-danger">死链异常</span>';
                actionHtml = '<span class="muted">请检查软链接目标</span>';
              }
              return `
                <tr>
                  <td class="skill-name-cell">
                    <strong>${esc(s.name)}</strong>
                    ${s.version ? `<span class="badge badge-muted" style="margin-left:6px;">v${esc(s.version)}</span>` : ''}
                    ${s.description ? `<div class="skill-desc" title="${esc(s.description)}">${esc(s.description)}</div>` : ''}
                  </td>
                  <td><code>${esc(s.relativeDir)}</code>${s.isSymlink ? ' <span class="badge badge-link">软链接</span>' : ''}</td>
                  <td>${statusBadge}</td>
                  <td>${actionHtml}</td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    `;
  }

  if (d.activities.length === 0) {
    return `<p class="muted" style="padding:12px 0;">暂无活动记录。</p>`;
  }
  return `
    <table>
      <thead><tr><th>时间</th><th>来源</th><th>操作</th><th>摘要</th></tr></thead>
      <tbody>
        ${d.activities
          .map(
            (a) => `
            <tr>
              <td style="white-space:nowrap;">${fmtFullTime(a.createdAt)}</td>
              <td><code>${esc(a.agent)}</code></td>
              <td><code>${esc(a.action)}</code></td>
              <td>${esc(a.summary)}</td>
            </tr>
          `,
          )
          .join('')}
      </tbody>
    </table>
  `;
}

function bindTabEvents(d) {
  document.querySelectorAll('.conv-item').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-conv-id');
      const agent = el.getAttribute('data-conv-agent');
      const conv = d.conversations.find((c) => c.id === id && c.agent === agent);
      if (conv) loadConversationPreview(conv);
    });
  });

  document.getElementById('btnPushSingleToAgy')?.addEventListener('click', async () => {
    if (!state.selectedConversation) return;
    const btn = document.getElementById('btnPushSingleToAgy');
    btn.disabled = true;
    btn.textContent = '推送中...';
    try {
      const res = await api('/api/sync-to-antigravity', {
        method: 'POST',
        body: JSON.stringify({
          rootPath: d.rootPath,
          sessionId: state.selectedConversation.id,
          mode: state.previewMode,
        }),
      });
      if (res.queued) {
        showToast(res.message || '已加入待推送队列，在 Antigravity 内活跃一次即自动推送');
      } else {
        showToast(res.message || `已推送到 Antigravity：${res.title}`);
      }
      await loadAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btnPushSingleToCodex')?.addEventListener('click', async () => {
    if (!state.selectedConversation) return;
    const btn = document.getElementById('btnPushSingleToCodex');
    btn.disabled = true;
    btn.textContent = '同步中...';
    try {
      const res = await api('/api/sync-to-codex', {
        method: 'POST',
        body: JSON.stringify({
          rootPath: d.rootPath,
          sessionId: state.selectedConversation.id,
          mode: state.previewMode,
        }),
      });
      showToast(res.message || '已同步到 Codex');
      await loadAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btnPreviewSummary')?.addEventListener('click', () => {
    state.previewMode = 'summary';
    if (state.selectedConversation) loadConversationPreview(state.selectedConversation);
  });

  document.getElementById('btnPreviewFull')?.addEventListener('click', () => {
    state.previewMode = 'full';
    if (state.selectedConversation) loadConversationPreview(state.selectedConversation);
  });

  document.querySelectorAll('.btn-mem-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeMemorySection = btn.getAttribute('data-sec');
      renderDetailPane();
    });
  });

  const saveCurrentMemory = async () => {
    const editor = document.getElementById('memEditor');
    if (!editor || !d.syncConfig) return;
    const section = state.activeMemorySection;
    try {
      const res = await api('/api/project-memory', {
        method: 'POST',
        body: JSON.stringify({ projectId: d.syncConfig.id, section, content: editor.value }),
      });
      d.memory[section] = res.content;
      showToast(`已保存 ${section}.md`);
    } catch (err) {
      showToast(err.message);
    }
  };

  document.getElementById('btnSaveActiveMem')?.addEventListener('click', saveCurrentMemory);
  document.getElementById('memEditor')?.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCurrentMemory();
    }
  });

  document.getElementById('btnSendMsg')?.addEventListener('click', async () => {
    const content = document.getElementById('txtNewMsg').value.trim();
    const toAgent = document.getElementById('selMsgTo').value;
    if (!content) return showToast('请输入消息内容');
    try {
      await api('/api/handoff', {
        method: 'POST',
        body: JSON.stringify({ projectId: d.syncConfig.id, toAgent, content }),
      });
      showToast('交接消息已发送');
      await loadProjectDetail(d.rootPath);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.querySelectorAll('.btn-link-proj-skill').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.getAttribute('data-name');
      const fromRelativeDir = btn.getAttribute('data-from');
      btn.disabled = true;
      try {
        await api('/api/project-skills/link', {
          method: 'POST',
          body: JSON.stringify({ rootPath: d.rootPath, name, fromRelativeDir }),
        });
        showToast(`已将项目 Skill「${name}」软链至 .agents/skills/ 共享`);
        await loadProjectDetail(d.rootPath);
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
      }
    });
  });
}

function renderMcpView() {
  const m = state.mcpStatus;
  if (!m) return;

  const renderBridgeCard = (key, title, info) => `
    <div class="bridge-box">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong>${title}</strong>
        <span class="pill ${info.bridgeConfigured ? 'ok' : 'warn'}"><span class="dot"></span>${info.bridgeConfigured ? '已接入' : '未配置'}</span>
      </div>
      <p class="muted" style="margin-bottom:12px;word-break:break-all;">配置文件：<code>${esc(info.configPath)}</code></p>
      <div style="display:flex;gap:8px;">
        <button class="btn btn-sm btn-primary btn-bridge" data-agent="${key}" data-action="install">
          ${info.bridgeConfigured ? '重新写入（自动备份）' : '一键安全接入'}
        </button>
        ${
          info.bridgeConfigured
            ? `<button class="btn btn-sm btn-danger btn-bridge" data-agent="${key}" data-action="remove">移除接入</button>`
            : ''
        }
      </div>
    </div>
  `;

  document.getElementById('bridgeCards').innerHTML =
    renderBridgeCard('antigravity', 'Antigravity (Gemini)', m.antigravity) +
    renderBridgeCard('codex', 'Codex (GPT)', m.codex);

  document.querySelectorAll('.btn-bridge').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const agent = btn.getAttribute('data-agent');
      const action = btn.getAttribute('data-action');
      try {
        const res = await api('/api/mcp/bridge', {
          method: 'POST',
          body: JSON.stringify({ agent, action }),
        });
        showToast(
          `${action === 'install' ? '已安全写入' : '已移除'} ${agent} 配置${res.backupPath ? '（已自动备份）' : ''}`,
        );
        await loadAll();
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  const diffs = m.businessDiffs || [];
  const tableEl = document.getElementById('businessMcpTable');
  if (diffs.length === 0) {
    tableEl.innerHTML = `<p class="muted">未检测到其他业务 MCP 服务。</p>`;
    return;
  }

  tableEl.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>MCP 名称</th>
          <th>Antigravity</th>
          <th>Codex</th>
          <th>同步操作</th>
        </tr>
      </thead>
      <tbody>
        ${diffs
          .map(
            (d) => `
            <tr>
              <td><strong>${esc(d.name)}</strong></td>
              <td>${d.inAntigravity ? '<span class="badge badge-sync">已配置</span>' : '<span class="badge badge-muted">未配置</span>'}</td>
              <td>${d.inCodex ? '<span class="badge badge-sync">已配置</span>' : '<span class="badge badge-muted">未配置</span>'}</td>
              <td>
                ${
                  d.inCodex && !d.inAntigravity
                    ? `<button class="btn btn-sm btn-sync-biz" data-name="${esc(d.name)}" data-from="codex" data-to="antigravity">同步到 Antigravity</button>`
                    : d.inAntigravity && !d.inCodex
                      ? `<button class="btn btn-sm btn-sync-biz" data-name="${esc(d.name)}" data-from="antigravity" data-to="codex">同步到 Codex</button>`
                      : '<span class="muted">两边一致</span>'
                }
              </td>
            </tr>
          `,
          )
          .join('')}
      </tbody>
    </table>
  `;

  tableEl.querySelectorAll('.btn-sync-biz').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.getAttribute('data-name');
      const from = btn.getAttribute('data-from');
      const to = btn.getAttribute('data-to');
      try {
        await api('/api/mcp/sync-business', {
          method: 'POST',
          body: JSON.stringify({ name, from, to }),
        });
        showToast(`已将 ${name} 同步到 ${to}（已自动备份）`);
        await loadAll();
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function renderSkillsView() {
  const s = state.skillsStatus;
  const summaryEl = document.getElementById('skillsDirSummary');
  const tableEl = document.getElementById('globalSkillsTable');
  if (!summaryEl || !tableEl) return;

  // Sync mode buttons state
  document.querySelectorAll('[data-skill-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-skill-mode') === state.skillSyncMode);
  });

  if (!s) {
    summaryEl.innerHTML = `<span class="muted">正在扫描本机 Skills 目录...</span>`;
    tableEl.innerHTML = '';
    return;
  }

  const c = s.counts || {};
  summaryEl.innerHTML = `
    <div class="skill-dir-paths">
      <span>Antigravity：<code>${esc(s.antigravitySkillsDir)}</code></span>
      <span>Codex：<code>${esc(s.codexSkillsDir)}</code></span>
    </div>
    <div class="skill-stat-pills">
      <span class="badge badge-muted">共 ${c.total ?? 0}</span>
      <span class="badge badge-sync">已同步 ${(c.syncedSymlink ?? 0) + (c.syncedIndependent ?? 0)}</span>
      ${(c.diverged ?? 0) > 0 ? `<span class="badge badge-warn">内容有差异 ${c.diverged}</span>` : ''}
      ${(c.broken ?? 0) > 0 ? `<span class="badge badge-danger">死链异常 ${c.broken}</span>` : ''}
    </div>
  `;

  const items = s.items || [];
  if (items.length === 0) {
    tableEl.innerHTML = `<p class="muted">未在 Antigravity 或 Codex 全局目录中检测到 Skill。</p>`;
    return;
  }

  const renderSideCell = (sideInfo) => {
    if (!sideInfo) {
      return '<span class="badge badge-muted">未安装</span>';
    }
    if (sideInfo.brokenSymlink) {
      return `
        <div><span class="badge badge-danger">死链异常</span></div>
        <div class="skill-meta-sub" title="${esc(sideInfo.symlinkTarget || '')}">指向缺失：<code>${esc(sideInfo.symlinkTarget || '未知')}</code></div>
      `;
    }
    const roleBadge =
      sideInfo.sourceKind === 'plugin'
        ? `<span class="badge badge-agy">插件: ${esc(sideInfo.pluginName || 'plugin')}</span>`
        : sideInfo.isSymlink
          ? `<span class="badge badge-link" title="软链接目标：${esc(sideInfo.realPath || sideInfo.symlinkTarget || '')}">软链接</span>`
          : `<span class="badge badge-sync" title="源目录：${esc(sideInfo.entryPath)}">源目录</span>`;
    const metaParts = [];
    if (sideInfo.version) metaParts.push(`v${sideInfo.version}`);
    if (sideInfo.updatedAt) metaParts.push(fmtRelativeTime(sideInfo.updatedAt));
    return `
      <div>${roleBadge}</div>
      ${metaParts.length > 0 ? `<div class="skill-meta-sub" title="${esc(fmtFullTime(sideInfo.updatedAt))}">${esc(metaParts.join(' · '))}</div>` : ''}
    `;
  };

  const renderStatusAndActions = (item) => {
    if (item.status === 'broken') {
      const brokenBtns = [];
      if (item.antigravity?.brokenSymlink) {
        brokenBtns.push(
          `<button class="btn btn-sm btn-danger btn-cleanup-skill" data-name="${esc(item.name)}" data-side="antigravity">清理 Antigravity 死链</button>`,
        );
      }
      if (item.codex?.brokenSymlink) {
        brokenBtns.push(
          `<button class="btn btn-sm btn-danger btn-cleanup-skill" data-name="${esc(item.name)}" data-side="codex">清理 Codex 死链</button>`,
        );
      }
      return `
        <div class="skill-status-note"><span class="badge badge-danger">死链异常</span> 源目录已不存在</div>
        <div class="skill-actions">${brokenBtns.join('')}</div>
      `;
    }

    if (item.status === 'synced_symlink') {
      const role = item.symlinkRole;
      const sourceLabel =
        role?.sourceSide === 'codex'
          ? '源目录在 Codex'
          : role?.sourceSide === 'antigravity'
            ? '源目录在 Antigravity'
            : '指向同一外部共享源';
      const unlinkSide =
        role?.sourceSide === 'codex'
          ? 'antigravity'
          : role?.sourceSide === 'antigravity'
            ? 'codex'
            : null;
      return `
        <div class="skill-status-note"><span class="badge badge-sync">已同步</span>（软链接共享 · ${sourceLabel}）</div>
        ${
          unlinkSide
            ? `<div class="skill-actions">
                <button class="btn btn-sm btn-subtle btn-unlink-skill" data-name="${esc(item.name)}" data-side="${unlinkSide}" title="仅删除 ${unlinkSide} 侧的软链接，绝不删除源目录">取消共享（仅删软链接）</button>
              </div>`
            : ''
        }
      `;
    }

    if (item.status === 'synced_independent') {
      return `
        <div class="skill-status-note"><span class="badge badge-sync">已同步</span>（已各自安装，内容一致，无需同步）</div>
      `;
    }

    if (item.status === 'only_codex') {
      return `
        <div class="skill-status-note"><span class="badge badge-codex">仅 Codex 有</span></div>
        <div class="skill-actions">
          <button class="btn btn-sm btn-primary btn-sync-skill" data-name="${esc(item.name)}" data-from="codex" data-to="antigravity">同步到 Antigravity</button>
        </div>
      `;
    }

    if (item.status === 'only_antigravity') {
      return `
        <div class="skill-status-note"><span class="badge badge-agy">仅 Antigravity 有</span></div>
        <div class="skill-actions">
          <button class="btn btn-sm btn-primary btn-sync-skill" data-name="${esc(item.name)}" data-from="antigravity" data-to="codex">同步到 Codex</button>
        </div>
      `;
    }

    // diverged
    const newerHint =
      item.newerSide === 'codex'
        ? ' · Codex 较新'
        : item.newerSide === 'antigravity'
          ? ' · Antigravity 较新'
          : '';
    const agyIsPlugin = item.antigravity?.sourceKind === 'plugin';
    return `
      <div class="skill-status-note"><span class="badge badge-warn">两边均有（内容有差异${newerHint}）</span> 可更新或各自升级至一致</div>
      <div class="skill-actions">
        ${
          !agyIsPlugin
            ? `<button class="btn btn-sm btn-subtle btn-update-skill" data-name="${esc(item.name)}" data-from="codex" data-to="antigravity">以 Codex 为准更新</button>`
            : '<span class="muted" style="font-size:11.5px;">Antigravity 侧来自插件，请通过插件更新</span>'
        }
        <button class="btn btn-sm btn-subtle btn-update-skill" data-name="${esc(item.name)}" data-from="antigravity" data-to="codex">以 Antigravity 为准更新</button>
      </div>
    `;
  };

  tableEl.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Skill 名称</th>
          <th>Antigravity</th>
          <th>Codex</th>
          <th>同步状态与操作</th>
        </tr>
      </thead>
      <tbody>
        ${items
          .map(
            (item) => `
            <tr>
              <td class="skill-name-cell">
                <strong>${esc(item.name)}</strong>
                ${item.description ? `<div class="skill-desc" title="${esc(item.description)}">${esc(item.description)}</div>` : ''}
              </td>
              <td>${renderSideCell(item.antigravity)}</td>
              <td>${renderSideCell(item.codex)}</td>
              <td>${renderStatusAndActions(item)}</td>
            </tr>
          `,
          )
          .join('')}
      </tbody>
    </table>
  `;

  tableEl.querySelectorAll('.btn-sync-skill').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.getAttribute('data-name');
      const from = btn.getAttribute('data-from');
      const to = btn.getAttribute('data-to');
      btn.disabled = true;
      try {
        await api('/api/skills/sync', {
          method: 'POST',
          body: JSON.stringify({ name, from, to, mode: state.skillSyncMode, overwrite: false }),
        });
        const modeText = state.skillSyncMode === 'symlink' ? '软链接共享' : '独立复制';
        showToast(`已将 Skill「${name}」通过${modeText}同步到 ${to}`);
        await loadAll();
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
      }
    });
  });

  tableEl.querySelectorAll('.btn-update-skill').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.getAttribute('data-name');
      const from = btn.getAttribute('data-from');
      const to = btn.getAttribute('data-to');
      btn.disabled = true;
      try {
        const res = await api('/api/skills/sync', {
          method: 'POST',
          body: JSON.stringify({ name, from, to, mode: state.skillSyncMode, overwrite: true }),
        });
        showToast(`已以 ${from} 为准更新 ${to} 的「${name}」${res.backupPath ? '（旧版已自动备份）' : ''}`);
        await loadAll();
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
      }
    });
  });

  tableEl.querySelectorAll('.btn-unlink-skill').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.getAttribute('data-name');
      const side = btn.getAttribute('data-side');
      btn.disabled = true;
      try {
        await api('/api/skills/unlink', {
          method: 'POST',
          body: JSON.stringify({ name, side }),
        });
        showToast(`已移除 ${side} 侧的软链接「${name}」（源目录未受影响）`);
        await loadAll();
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
      }
    });
  });

  tableEl.querySelectorAll('.btn-cleanup-skill').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const name = btn.getAttribute('data-name');
      const side = btn.getAttribute('data-side');
      btn.disabled = true;
      try {
        await api('/api/skills/cleanup-broken', {
          method: 'POST',
          body: JSON.stringify({ name, side }),
        });
        showToast(`已清理 ${side} 侧失效死链「${name}」`);
        await loadAll();
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
      }
    });
  });
}

// Navigation & Modals
function switchMainView(view) {
  state.view = view;
  document.getElementById('viewProjects').classList.toggle('hidden', view !== 'projects');
  document.getElementById('viewMcp').classList.toggle('hidden', view !== 'mcp');
  document.getElementById('viewSkills').classList.toggle('hidden', view !== 'skills');
  document.getElementById('viewGuide').classList.toggle('hidden', view !== 'guide');
  document.getElementById('btnViewProjects').classList.toggle('active', view === 'projects');
  document.getElementById('btnViewMcp').classList.toggle('active', view === 'mcp');
  document.getElementById('btnViewSkills').classList.toggle('active', view === 'skills');
  document.getElementById('btnViewGuide').classList.toggle('active', view === 'guide');
  if (view === 'mcp') renderMcpView();
  if (view === 'skills') renderSkillsView();
}

document.getElementById('btnViewProjects').addEventListener('click', () => switchMainView('projects'));
document.getElementById('btnViewMcp').addEventListener('click', () => switchMainView('mcp'));
document.getElementById('btnViewSkills').addEventListener('click', () => switchMainView('skills'));
document.getElementById('btnViewGuide').addEventListener('click', () => switchMainView('guide'));

document.querySelectorAll('[data-skill-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.skillSyncMode = btn.getAttribute('data-skill-mode') || 'symlink';
    renderSkillsView();
  });
});

document.getElementById('btnRefreshAll').addEventListener('click', async () => {
  await loadAll();
  showToast('已刷新扫描结果');
});

document.getElementById('searchInput').addEventListener('input', (e) => {
  state.search = e.target.value;
  renderProjectList();
});

document.getElementById('searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.search) {
    e.preventDefault();
    state.search = '';
    e.target.value = '';
    renderProjectList();
  }
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    state.filter = chip.getAttribute('data-filter');
    renderProjectList();
  });
});

// Add Project Modal
const addModal = document.getElementById('addModal');
const openModal = () => {
  addModal.classList.remove('hidden');
  setTimeout(() => document.getElementById('manualPathInput').focus(), 40);
};
const closeModal = () => addModal.classList.add('hidden');

// Sync Scope Choice Modal
const syncChoiceModal = document.getElementById('syncChoiceModal');
function openSyncChoiceModal(proj, pendingCount) {
  state.pendingSyncProject = proj;
  document.getElementById('syncChoiceTitle').textContent = `同步「${proj.name}」到 Antigravity`;
  const rtHint =
    state.agyRuntime && !state.agyRuntime.connected
      ? '（当前 Antigravity 实时通道尚未激活：所选聊天框会先进入待推送队列，在 Antigravity 任意对话中发一句话或新开对话后即自动推送。）'
      : '';
  document.getElementById('syncChoiceDesc').textContent =
    `检测到该项目在 Codex 下有 ${pendingCount} 个未同步的聊天框。请选择本次同步方式：${rtHint}`;
  syncChoiceModal.classList.remove('hidden');
}

function closeSyncChoiceModal(revertToggle = true) {
  syncChoiceModal.classList.add('hidden');
  state.pendingSyncProject = null;
  if (revertToggle) {
    renderProjectList();
    renderDetailPane();
  }
}

document.getElementById('btnCloseSyncModal').addEventListener('click', () => closeSyncChoiceModal(true));
syncChoiceModal.addEventListener('click', (e) => {
  if (e.target === syncChoiceModal) closeSyncChoiceModal(true);
});

const removeRegModal = document.getElementById('removeRegModal');
let pendingRemoveReg = null;

function openRemoveRegModal(syncConfig, name) {
  pendingRemoveReg = syncConfig;
  document.getElementById('removeRegDesc').textContent = `确定要移除项目「${name}」在 Agent Bridge 中的同步登记吗？`;
  removeRegModal.classList.remove('hidden');
}

function closeRemoveRegModal() {
  removeRegModal.classList.add('hidden');
  pendingRemoveReg = null;
}

document.getElementById('btnCloseRemoveModal').addEventListener('click', closeRemoveRegModal);
document.getElementById('btnCancelRemoveReg').addEventListener('click', closeRemoveRegModal);
removeRegModal.addEventListener('click', (e) => {
  if (e.target === removeRegModal) closeRemoveRegModal();
});
document.getElementById('btnConfirmRemoveReg').addEventListener('click', async () => {
  if (!pendingRemoveReg) return;
  const targetId = pendingRemoveReg.id;
  const btn = document.getElementById('btnConfirmRemoveReg');
  btn.disabled = true;
  try {
    await api(`/api/projects/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
    closeRemoveRegModal();
    showToast('已移除同步登记');
    await loadAll();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

async function runSyncChoice(kind) {
  const proj = state.pendingSyncProject;
  if (!proj) return;
  closeSyncChoiceModal(false);
  try {
    await api('/api/projects/sync', {
      method: 'POST',
      body: JSON.stringify({ rootPath: proj.rootPath, name: proj.name, enabled: true }),
    });
    if (kind === 'all') {
      const res = await api('/api/sync-to-antigravity', {
        method: 'POST',
        body: JSON.stringify({ rootPath: proj.rootPath, syncAll: true }),
      });
      if (res.queued) {
        showToast(res.message || `已将 ${res.queuedCount} 个聊天框加入待推送队列`);
      } else {
        showToast(res.message || `已同步全部 ${res.createdCount} 个聊天框（待机模式，回复“开始同步”再拉取上下文）`);
      }
    } else if (kind === 'latest') {
      const res = await api('/api/sync-to-antigravity', {
        method: 'POST',
        body: JSON.stringify({ rootPath: proj.rootPath }),
      });
      if (res.queued) {
        showToast(res.message || '已将最新聊天框加入待推送队列');
      } else {
        showToast(res.message || `已同步最新聊天框到 Antigravity：${res.title}`);
      }
    } else {
      state.expandedPaths.add(proj.rootPath);
      showToast(`已开启「${proj.name}」共享，可展开列表勾选指定聊天框`);
    }
    await loadAll();
  } catch (err) {
    showToast(err.message);
    await loadAll();
  }
}

document.getElementById('btnChoiceAll').addEventListener('click', () => runSyncChoice('all'));
document.getElementById('btnChoiceLatest').addEventListener('click', () => runSyncChoice('latest'));
document.getElementById('btnChoiceProjectOnly').addEventListener('click', () => runSyncChoice('only'));

document.getElementById('btnOpenAddModal').addEventListener('click', openModal);
document.getElementById('btnCloseModal').addEventListener('click', closeModal);
document.getElementById('btnCancelModal').addEventListener('click', closeModal);
addModal.addEventListener('click', (e) => {
  if (e.target === addModal) closeModal();
});

document.getElementById('btnAddManual').addEventListener('click', async () => {
  const input = document.getElementById('manualPathInput');
  const rootPath = input.value.trim();
  if (!rootPath) return showToast('请输入项目目录路径');
  try {
    const res = await api('/api/projects/sync', {
      method: 'POST',
      body: JSON.stringify({ rootPath, enabled: true, autoSync: true, syncMode: 'full' }),
    });
    input.value = '';
    closeModal();
    state.selectedPath = res.project.rootPath;
    showToast(`已添加并开启同步：${res.project.name}`);
    await loadAll();
  } catch (err) {
    showToast(err.message);
  }
});

// Keyboard shortcuts: Cmd/Ctrl + K to focus search, Esc to close modal
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    document.getElementById('searchInput').focus();
  } else if (e.key === 'Escape' && !addModal.classList.contains('hidden')) {
    closeModal();
  }
});

// Resizable sidebar with persistence & viewport clamping
function initSidebarResizer() {
  const layout = document.getElementById('viewProjects');
  const resizer = document.getElementById('sidebarResizer');
  if (!layout || !resizer) return;

  const STORAGE_KEY = 'agent-bridge-sidebar-width';
  const MIN_WIDTH = 280;
  const MIN_DETAIL_WIDTH = 520;
  const MAX_CAP = 580;

  const clampWidth = (w) => {
    const maxAllowed = Math.min(MAX_CAP, Math.max(MIN_WIDTH + 60, window.innerWidth - MIN_DETAIL_WIDTH));
    return Math.round(Math.max(MIN_WIDTH, Math.min(maxAllowed, w)));
  };

  const applyWidth = (w, persist = false) => {
    const clamped = clampWidth(w);
    layout.style.setProperty('--sidebar-width', `${clamped}px`);
    if (persist) {
      localStorage.setItem(STORAGE_KEY, String(clamped));
    }
  };

  const saved = Number(localStorage.getItem(STORAGE_KEY));
  if (Number.isFinite(saved) && saved >= MIN_WIDTH) {
    applyWidth(saved, false);
  }

  let dragging = false;

  resizer.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    dragging = true;
    document.body.classList.add('resizing-sidebar');
    resizer.setPointerCapture?.(e.pointerId);
  });

  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    applyWidth(e.clientX, false);
  });

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('resizing-sidebar');
    const current = parseInt(layout.style.getPropertyValue('--sidebar-width'), 10);
    if (Number.isFinite(current)) {
      localStorage.setItem(STORAGE_KEY, String(clampWidth(current)));
    }
  };

  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  resizer.addEventListener('dblclick', () => {
    localStorage.removeItem(STORAGE_KEY);
    layout.style.removeProperty('--sidebar-width');
  });

  window.addEventListener('resize', () => {
    const savedNow = Number(localStorage.getItem(STORAGE_KEY));
    if (Number.isFinite(savedNow) && savedNow >= MIN_WIDTH) {
      applyWidth(savedNow, false);
    }
  });
}

// Instant floating hover tooltip (reliable in macOS WKWebView & desktop browsers)
function initHoverTooltips() {
  const tipEl = document.createElement('div');
  tipEl.id = 'uiTooltip';
  tipEl.className = 'ui-tooltip';
  document.body.appendChild(tipEl);

  let activeTarget = null;
  let showTimer = null;

  const hide = () => {
    clearTimeout(showTimer);
    showTimer = null;
    activeTarget = null;
    tipEl.classList.remove('visible');
  };

  const positionTooltip = (target) => {
    const rect = target.getBoundingClientRect();
    const pad = 10;
    const tipRect = tipEl.getBoundingClientRect();
    let left = rect.left + Math.min(rect.width / 2, 120) - tipRect.width / 2;
    left = Math.max(pad, Math.min(window.innerWidth - tipRect.width - pad, left));

    let top = rect.bottom + 8;
    if (top + tipRect.height + pad > window.innerHeight) {
      top = Math.max(pad, rect.top - tipRect.height - 8);
    }
    tipEl.style.left = `${Math.round(left)}px`;
    tipEl.style.top = `${Math.round(top)}px`;
  };

  document.addEventListener('mouseover', (e) => {
    if (document.body.classList.contains('resizing-sidebar')) return;
    const el = e.target?.closest?.('[title], [data-tip]');
    if (!el) {
      if (activeTarget) hide();
      return;
    }
    if (el === activeTarget) return;

    // Move native title into data-tip to avoid double tooltips and ensure WKWebView displays it
    const rawTitle = el.getAttribute('title');
    if (rawTitle) {
      el.setAttribute('data-tip', rawTitle);
      el.removeAttribute('title');
    }
    const text = (el.getAttribute('data-tip') || '').trim();
    if (!text) {
      hide();
      return;
    }

    hide();
    activeTarget = el;
    showTimer = setTimeout(() => {
      if (activeTarget !== el || !document.contains(el)) return;
      tipEl.textContent = text;
      tipEl.classList.add('visible');
      positionTooltip(el);
    }, 200);
  });

  document.addEventListener('mouseout', (e) => {
    if (!activeTarget) return;
    const to = e.relatedTarget;
    if (!to || !activeTarget.contains(to)) {
      hide();
    }
  });

  document.addEventListener('mousedown', hide, true);
  document.addEventListener('scroll', hide, true);
  window.addEventListener('blur', hide);
}

initTheme();
initSidebarResizer();
initHoverTooltips();
loadAll().catch((err) => showToast(err.message));

let lastFocusRefreshAt = 0;
function refreshOnFocus() {
  if (document.hidden) return;
  if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;
  const now = Date.now();
  if (now - lastFocusRefreshAt < 10_000) return;
  lastFocusRefreshAt = now;
  void loadAll().catch(() => {});
}

window.addEventListener('focus', refreshOnFocus);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshOnFocus();
});
