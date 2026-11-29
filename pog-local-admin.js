(() => {
'use strict';

// 管理者パスワードのSHA-256ハッシュ（変更する場合はClaudeに依頼してください）
// パスワード「dahama」
const ADMIN_PASSWORD_HASH = '6ac37f0d3be79cc3d0133033a5c7d3ff360c6c471939cd155817a7f782a4d0d3';

// GitHubリポジトリ設定
const GITHUB_OWNER = 'fujimoto-pog';
const GITHUB_REPO = 'fujimoto-POG.github.io';
const GITHUB_WORKFLOW = 'update-results.yml';

// 近況・出走予定プレビューの一時データ
let newsPreviewData = null;

async function sha256(message) {
  const msgBuffer = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

// localStorageで認証状態を管理（ブラウザを閉じても維持）
const isAuthenticated = () => {
  try { return localStorage.getItem('pog-admin-auth') === 'true'; } catch { return false; }
};

// JSON応答ヘルパー
function makeJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

// GitHub APIでファイルを取得（base64デコード付き）
async function githubGetFile(pat, path) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${path}`;
  const resp = await originalFetch(url, {
    headers: {
      'Authorization': `Bearer ${pat}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.message || `HTTP ${resp.status}`);
  }
  const data = await resp.json();
  // UTF-8 base64デコード
  const bytes = Uint8Array.from(atob(data.content.replace(/\n/g, '')), c => c.charCodeAt(0));
  const text = new TextDecoder('utf-8').decode(bytes);
  return { sha: data.sha, text, json: JSON.parse(text) };
}

// GitHub APIでファイルをコミット（UTF-8 base64エンコード）
async function githubPutFile(pat, path, content, sha, message) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${path}`;
  const bytes = new TextEncoder().encode(content);
  let binary = '';
  bytes.forEach(b => binary += String.fromCharCode(b));
  const encoded = btoa(binary);

  const resp = await originalFetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': `Bearer ${pat}`,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({ message, content: encoded, sha })
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.message || `HTTP ${resp.status}`);
  }
  return true;
}

// 保存済みPATを取得
function getSavedPat() {
  try { return localStorage.getItem('pog-github-pat') || ''; } catch { return ''; }
}

// fetchをオーバーライドしてAPIコールをローカルで処理
const originalFetch = window.fetch.bind(window);
window.fetch = async function(url, options) {
  const urlStr = typeof url === 'string' ? url : url.toString();

  // 認証状態の確認
  if (urlStr.includes('/api/pog/status')) {
    if (isAuthenticated()) {
      return makeJson({
        canUpdate: true,
        signedIn: true,
        currentBoard: true,
        canManageParticipants: false,
        canCheckNextHorseNames: false
      });
    } else {
      return makeJson({ signedIn: false });
    }
  }

  // JRAの競走成績バックログ → 未更新日があればGitHub Actionsをトリガー
  if (urlStr.includes('/api/pog/backlog') && !urlStr.includes('preview') && !urlStr.includes('apply')) {
    try {
      const r = await originalFetch('./pog-data.json', { cache: 'no-store' });
      const data = await r.json();
      const checkedAt = data.checkedAt || '';
      // 昨日（JST）までの未確認日数を計算
      const todayJst = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
      todayJst.setHours(0, 0, 0, 0);
      const yesterdayJst = new Date(todayJst);
      yesterdayJst.setDate(yesterdayJst.getDate() - 1);
      const lastChecked = checkedAt ? new Date(checkedAt + 'T00:00:00+09:00') : null;
      const hasPending = !lastChecked || lastChecked < todayJst;
      if (!hasPending) return makeJson({ days: [] });
      // 未確認日があればGitHub Actionsをトリガー
      const pat = getSavedPat();
      if (!pat) {
        return makeJson({ days: [], triggered: false, detail: 'PATが未設定のため、JRA成績の更新を開始できません。上の「JRA競走成績の更新」欄からPATを入力してください。' });
      }
      const triggerUrl = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/update-results.yml/dispatches`;
      const resp = await originalFetch(triggerUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${pat}`,
          'Accept': 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ ref: 'main' })
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        return makeJson({ days: [], triggered: false, detail: `GitHub Actionsの起動に失敗しました：${err.message || `HTTP ${resp.status}`}` });
      }
      return makeJson({ days: [], triggered: true });
    } catch (e) {
      return makeJson({ days: [] });
    }
  }

  // 近況・出走予定のプレビュー（ChatGPT貼り付け）
  if (urlStr.includes('/api/pog/news/preview')) {
    const reqBody = (() => { try { return options?.body ? JSON.parse(options.body) : {}; } catch { return {}; } })();
    const text = (reqBody.text || '').trim();

    if (!text) {
      return makeJson({ errors: ['調査結果を貼り付けてください'], items: [], allowApply: false });
    }

    // ChatGPTのコードブロック ```json ... ``` からJSONを取り出す
    let jsonText = text;
    const blockMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (blockMatch) jsonText = blockMatch[1].trim();

    let parsed;
    try { parsed = JSON.parse(jsonText); }
    catch {
      return makeJson({
        errors: ['JSONの形式が正しくありません。ChatGPTの回答にあるコードブロックの「コピー」ボタンを使って貼り付けてください。'],
        items: [], allowApply: false
      });
    }

    const rawUpcoming = Array.isArray(parsed.upcoming) ? parsed.upcoming : [];
    const rawUpdates = Array.isArray(parsed.updates) ? parsed.updates : [];

    // 指名馬一覧で馬名を検証
    const roster = window.POG_SHARED_ROSTER || [];
    const knownNames = new Set(roster.filter(h => h.name && !h.provisionalName).map(h => h.name));
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const validKinds = new Set(['injury', 'rest', 'retired', 'deregistered', 'returned']);
    const validStatuses = new Set(['予定', '確定']);

    const items = [];
    const errors = [];
    const validUpcoming = [];
    const validUpdates = [];

    for (const item of rawUpcoming) {
      if (!item.name) { errors.push('出走予定に馬名がありません'); continue; }
      if (knownNames.size > 0 && !knownNames.has(item.name)) { errors.push(`「${item.name}」は指名馬一覧にない馬名です`); continue; }
      if (!item.date || !dateRe.test(item.date)) { errors.push(`${item.name}：日付の形式が正しくありません（YYYY-MM-DD形式で指定）`); continue; }
      const status = validStatuses.has(item.status) ? item.status : '予定';
      validUpcoming.push({ ...item, status });
      items.push({ name: item.name, date: item.date, race: item.race || '', status, source: item.source || '' });
    }

    for (const item of rawUpdates) {
      if (!item.name) { errors.push('近況に馬名がありません'); continue; }
      if (knownNames.size > 0 && !knownNames.has(item.name)) { errors.push(`「${item.name}」は指名馬一覧にない馬名です`); continue; }
      if (!validKinds.has(item.kind)) { errors.push(`${item.name}：近況区分「${item.kind}」は無効です（injury / rest / retired / deregistered / returned のいずれか）`); continue; }
      if (!item.date || !dateRe.test(item.date)) { errors.push(`${item.name}：日付の形式が正しくありません`); continue; }
      validUpdates.push(item);
      items.push({ name: item.name, kind: item.kind, date: item.date, detail: item.detail || '', sourceLabel: item.sourceLabel || '', source: item.source || '' });
    }

    const hasItems = (validUpcoming.length + validUpdates.length) > 0;
    const token = hasItems ? Date.now().toString(36) : null;
    if (token) newsPreviewData = { token, upcoming: validUpcoming, updates: validUpdates };

    return makeJson({
      token,
      allowApply: !!token && errors.length === 0,
      items,
      errors,
      detail: items.length === 0 ? '公開する新しい変更はありません。' : ''
    });
  }

  // 近況・出走予定の公開
  if (urlStr.includes('/api/pog/news/apply')) {
    const reqBody = (() => { try { return options?.body ? JSON.parse(options.body) : {}; } catch { return {}; } })();

    if (!newsPreviewData || newsPreviewData.token !== reqBody.token) {
      return makeJson({ error: 'セッションが切れました。もう一度「確認」を押してください。' }, 400);
    }

    const { upcoming, updates } = newsPreviewData;
    newsPreviewData = null;

    const pat = getSavedPat();

    if (pat) {
      // GitHub APIでpog-data.jsonを更新
      try {
        const file = await githubGetFile(pat, 'pog-data.json');
        const data = file.json;

        // upcomingをマージ（確定は馬名で上書き、予定は既存の予定のみ上書き・確定は守る）
        const existUp = Array.isArray(data.upcoming) ? [...data.upcoming] : [];
        for (const item of upcoming) {
          const isConfirmed = item.status === '確定';
          const idx = isConfirmed
            ? existUp.findIndex(e => e.name === item.name)
            : existUp.findIndex(e => e.name === item.name && e.status === '予定');
          const entry = { name: item.name, date: item.date, race: item.race || '', status: item.status, source: item.source || '' };
          if (idx >= 0) existUp[idx] = entry;
          else existUp.push(entry);
        }
        existUp.sort((a, b) => a.date.localeCompare(b.date));

        // updatesをマージ
        const existUpdates = Array.isArray(data.updates) ? [...data.updates] : [];
        for (const item of updates) {
          const idx = existUpdates.findIndex(e => e.name === item.name);
          const entry = { name: item.name, kind: item.kind, date: item.date, detail: item.detail || '', source: item.source || '', sourceLabel: item.sourceLabel || '' };
          if (idx >= 0) existUpdates[idx] = entry;
          else existUpdates.push(entry);
        }

        data.upcoming = existUp;
        data.updates = existUpdates;

        const today = new Date().toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\//g, '-');
        data.entriesCheckedAt = today;
        await githubPutFile(pat, 'pog-data.json', JSON.stringify(data), file.sha, `🏇 近況・出走予定を更新 (${today})`);

        const applied = upcoming.length + updates.length;
        setTimeout(() => {
          if (confirm(`${applied}件を公開しました！ページを再読み込みして最新の情報を表示しますか？`)) {
            window.location.reload();
          }
        }, 500);

        return makeJson({ applied });

      } catch (e) {
        const msg = e.message || '';
        let detail = '';
        if (msg.includes('Bad credentials') || msg.includes('401')) {
          detail = 'PATが無効か期限切れです。管理パネルのPAT欄に新しいPATを入力してください。';
        } else if (msg.includes('Resource not accessible') || msg.includes('403')) {
          detail = 'PATに「repo」または「Contents: 書き込み」の権限が必要です。GitHubのPAT設定を確認してください。';
        } else {
          detail = `GitHub APIエラー: ${msg}`;
        }
        console.warn('GitHub API commit failed:', e.message, '→ ダウンロードにフォールバック');
        return await newsApplyDownload(upcoming, updates, detail);
      }
    }

    // PAT未設定 → ファイルダウンロード
    return await newsApplyDownload(upcoming, updates, 'PATが未設定のため、更新済みファイルをダウンロードします。GitHubリポジトリのルートにある pog-data.json を置き換えてください。');
  }

  // 確定出走情報の更新 → GitHub Actionsで実行
  if (urlStr.includes('/api/pog/entries/preview')) {
    const pat = getSavedPat();
    if (!pat) {
      return makeJson({
        errors: ['PATが未設定です。「手動で今すぐ更新する」の欄にGitHub PATを入力してから再度押してください。'],
        items: [], allowApply: false
      });
    }
    try {
      const triggerUrl = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/update-entries.yml/dispatches`;
      const resp = await originalFetch(triggerUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${pat}`,
          'Accept': 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ ref: 'main' })
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        const msg = err.message || `HTTP ${resp.status}`;
        if (resp.status === 401 || msg.includes('Bad credentials')) {
          return makeJson({ errors: ['PATが無効か期限切れです。GitHubで新しいPATを作成してください。'], items: [], allowApply: false });
        }
        if (resp.status === 403 || msg.includes('Resource not accessible')) {
          return makeJson({ errors: ['PATにworkflowスコープが必要です。GitHubのPAT設定で追加してください。'], items: [], allowApply: false });
        }
        throw new Error(msg);
      }
      return makeJson({
        errors: [], items: [], allowApply: false,
        detail: '✅ NetKeibaで出走情報を確認しています。1〜2分後にページを再読み込みすると確定出走馬が表示されます。'
      });
    } catch (e) {
      return makeJson({ errors: [`エラー: ${e.message}`], items: [], allowApply: false });
    }
  }

  // その他の管理APIは未対応（GitHub Actionsで自動実行）
  if (urlStr.includes('/api/pog/') && !urlStr.includes('pog-data.json')) {
    return makeJson({
      error: 'この操作はGitHub Actionsで自動実行されます。'
    }, 503);
  }

  return originalFetch(url, options);
};

// 更新済みpog-data.jsonをダウンロードするフォールバック
async function newsApplyDownload(upcoming, updates, notice) {
  try {
    const r = await originalFetch('./pog-data.json', { cache: 'no-store' });
    const data = await r.json();

    const existUp = Array.isArray(data.upcoming) ? [...data.upcoming] : [];
    for (const item of upcoming) {
      const isConfirmed = item.status === '確定';
      const idx = isConfirmed
        ? existUp.findIndex(e => e.name === item.name)
        : existUp.findIndex(e => e.name === item.name && e.status === '予定');
      const entry = { name: item.name, date: item.date, race: item.race || '', status: item.status, source: item.source || '' };
      if (idx >= 0) existUp[idx] = entry; else existUp.push(entry);
    }
    existUp.sort((a, b) => a.date.localeCompare(b.date));

    const existUpdates = Array.isArray(data.updates) ? [...data.updates] : [];
    for (const item of updates) {
      const idx = existUpdates.findIndex(e => e.name === item.name);
      const entry = { name: item.name, kind: item.kind, date: item.date, detail: item.detail || '', source: item.source || '', sourceLabel: item.sourceLabel || '' };
      if (idx >= 0) existUpdates[idx] = entry; else existUpdates.push(entry);
    }

    data.upcoming = existUp;
    data.updates = existUpdates;

    const todayDl = new Date().toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\//g, '-');
    data.entriesCheckedAt = todayDl;

    const content = JSON.stringify(data);
    setTimeout(() => {
      const blob = new Blob([content], { type: 'application/json' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = 'pog-data.json';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(blobUrl); }, 1000);
    }, 0);

    const applied = upcoming.length + updates.length;
    return makeJson({ applied, detail: notice || 'pog-data.jsonをダウンロードしました。' });
  } catch (e) {
    return makeJson({ error: '公開できませんでした: ' + e.message }, 500);
  }
}

// GitHub Actions手動トリガー
async function triggerGitHubActions(token) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/${GITHUB_WORKFLOW}/dispatches`;
  const resp = await originalFetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({ ref: 'main' }),
  });
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({}));
    const msg = body.message || `HTTP ${resp.status}`;
    if (msg.includes('Bad credentials') || resp.status === 401) {
      throw new Error('PATが無効か期限切れです。GitHubで新しいPATを作成してください。');
    }
    if (msg.includes('Resource not accessible') || resp.status === 403) {
      throw new Error('PATに「workflow」の権限が不足しています。GitHubのPAT設定でworkflowスコープを追加してください。');
    }
    if (resp.status === 404) {
      throw new Error('ワークフローが見つかりません。GitHub Actionsのタブで「POG結果自動更新」が表示されているか確認してください。');
    }
    throw new Error(msg);
  }
  return true;
}

// GitHub Actions実行状況を取得
async function getWorkflowRuns(token) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/${GITHUB_WORKFLOW}/runs?per_page=1`;
  const headers = {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const resp = await originalFetch(url, { headers });
  if (!resp.ok) return null;
  const data = await resp.json();
  return data.workflow_runs?.[0] || null;
}

// GitHub Actions管理パネルを挿入
async function setupGitHubActionsPanel() {
  const container = document.getElementById('organizer-update');
  if (!container) return;
  if (document.getElementById('pog-github-actions-panel')) return;

  const panel = document.createElement('div');
  panel.id = 'pog-github-actions-panel';
  panel.style.cssText = 'margin:1em 0; padding:1em; border:1px solid #ddd; border-radius:6px; background:#f9f9f9;';
  // detailsパネル内の「出走馬の確定情報を更新」の前に挿入
  const entriesSection = container.querySelector('.pog-update-entries');
  if (!entriesSection || !entriesSection.parentNode) return;
  entriesSection.parentNode.insertBefore(panel, entriesSection);

  async function getCheckedAt() {
    try {
      const r = await originalFetch('./pog-data.json', { cache: 'no-store' });
      const d = await r.json();
      return d.checkedAt || '';
    } catch { return ''; }
  }

  function daysSince(dateStr) {
    if (!dateStr) return 999;
    try {
      const last = new Date(dateStr + 'T00:00:00+09:00');
      const todayJst = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
      todayJst.setHours(0, 0, 0, 0);
      return Math.floor((todayJst - last) / 86400000);
    } catch { return 999; }
  }

  async function triggerResults(pat) {
    const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/update-results.yml/dispatches`;
    const resp = await originalFetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${pat}`,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({ ref: 'main' })
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      const msg = err.message || `HTTP ${resp.status}`;
      if (resp.status === 401 || msg.includes('Bad credentials')) throw new Error('PATが無効か期限切れです。GitHubで新しいPATを作成してください。');
      if (resp.status === 403 || msg.includes('Resource not accessible')) throw new Error('PATにworkflowスコープが必要です。GitHubのPAT設定で追加してください。');
      throw new Error(msg);
    }
  }

  async function render() {
    const savedPat = getSavedPat();
    const checkedAt = await getCheckedAt();
    const days = daysSince(checkedAt);
    const needsUpdate = days > 0;

    let statusHtml;
    if (needsUpdate) {
      const label = days === 1 ? '昨日' : `${days}日前`;
      statusHtml = `<div style="padding:0.6em 0.75em; border-radius:4px; margin-bottom:0.75em; font-size:0.9em;
        color:#856404; background:#fff3cd; border-left:4px solid #ffc107;">
        ⚠️ 最終確認が${label}（${checkedAt || '不明'}）です。JRA成績が未更新の可能性があります。
      </div>`;
    } else {
      statusHtml = `<div style="padding:0.6em 0.75em; border-radius:4px; margin-bottom:0.75em; font-size:0.9em;
        color:#155724; background:#d4edda; border-left:4px solid #28a745;">
        ✅ 成績は最新です（最終確認：${checkedAt || '不明'}）
      </div>`;
    }

    let actionHtml;
    if (savedPat) {
      // PATあり：ボタンを直接表示
      actionHtml = `
        <div style="margin-bottom:0.5em;">
          <button type="button" id="pog-ga-trigger-btn" class="pog-admin-link"
            style="padding:0.5em 1.2em; cursor:pointer; font-size:0.95em; font-weight:bold;">
            ${needsUpdate ? '今すぐ成績を確認する' : '成績を再確認する'}
          </button>
          <span id="pog-ga-trigger-msg" style="display:inline-block; margin-left:0.75em; font-size:0.85em;"></span>
        </div>`;
    } else {
      // PATなし：入力欄を表示（詳細タグで隠さない）
      actionHtml = `
        <div style="margin-bottom:0.5em;">
          <p style="font-size:0.85em; color:#666; margin:0 0 0.4em;">
            GitHub PAT（workflowスコープ）を入力すると今すぐ実行できます。
            <a href="https://github.com/settings/tokens" target="_blank" rel="noopener" style="color:#0066cc;">トークン設定 →</a>
          </p>
          <div style="display:flex; gap:0.5em; align-items:center; flex-wrap:wrap;">
            <input type="password" id="pog-ga-token-input" placeholder="ghp_xxxx…"
              style="flex:1; min-width:160px; padding:0.4em; border:1px solid #ccc; border-radius:4px; font-family:monospace; font-size:0.85em;">
            <button type="button" id="pog-ga-trigger-btn" class="pog-admin-link"
              style="padding:0.4em 1em; cursor:pointer; font-size:0.9em; white-space:nowrap;">
              成績を確認する
            </button>
          </div>
          <span id="pog-ga-trigger-msg" style="display:block; margin-top:0.4em; font-size:0.85em;"></span>
        </div>`;
    }

    panel.innerHTML = `
      <h4 style="margin:0 0 0.5em">🤖 JRA競走成績の更新</h4>
      ${statusHtml}
      ${actionHtml}
      <p style="margin:0.4em 0 0; font-size:0.8em; color:#666;">
        毎週土・日・月・火曜の朝7時に自動更新します。 ·
        <a href="https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/actions" target="_blank" rel="noopener" style="color:#0066cc;">
          実行履歴を確認 →
        </a>
      </p>`;

    const triggerBtn = panel.querySelector('#pog-ga-trigger-btn');
    const triggerMsg = panel.querySelector('#pog-ga-trigger-msg');
    const tokenInput = panel.querySelector('#pog-ga-token-input');

    triggerBtn.addEventListener('click', async () => {
      const pat = savedPat || (tokenInput ? tokenInput.value.trim() : '');
      if (!pat) {
        triggerMsg.style.color = 'red';
        triggerMsg.textContent = 'PATを入力してください。';
        return;
      }
      triggerBtn.disabled = true;
      triggerMsg.style.color = '#555';
      triggerMsg.textContent = '実行中…';
      try {
        await triggerResults(pat);
        if (tokenInput && tokenInput.value.trim()) {
          try { localStorage.setItem('pog-github-pat', tokenInput.value.trim()); } catch {}
        }
        triggerMsg.style.color = '#555';
        triggerMsg.textContent = '⏳ NetKeibaから成績を確認中です（1〜2分かかります）…';

        // 完了をポーリング（20秒ごと、最大5分）
        let attempts = 0;
        const maxAttempts = 15;
        const poll = setInterval(async () => {
          attempts++;
          try {
            const run = await getWorkflowRuns(pat);
            if (run && run.status === 'completed') {
              clearInterval(poll);
              if (run.conclusion === 'success') {
                triggerMsg.style.color = 'green';
                triggerMsg.innerHTML = '✅ 更新完了！ <button type="button" id="pog-reload-btn" style="padding:0.2em 0.7em; cursor:pointer; border:1px solid #28a745; border-radius:4px; background:#d4edda; color:#155724; font-size:0.9em;">リロードして確認</button>';
                const reloadBtn = panel.querySelector('#pog-reload-btn');
                if (reloadBtn) reloadBtn.addEventListener('click', () => location.reload());
              } else {
                triggerMsg.style.color = 'red';
                triggerMsg.innerHTML = `❌ 更新が失敗しました（${run.conclusion}）。<a href="https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/actions" target="_blank" rel="noopener" style="color:#0066cc;">実行履歴を確認 →</a>`;
                triggerBtn.disabled = false;
              }
            } else if (attempts >= maxAttempts) {
              clearInterval(poll);
              triggerMsg.style.color = '#856404';
              triggerMsg.innerHTML = `⏳ まだ実行中の可能性があります。<a href="https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/actions" target="_blank" rel="noopener" style="color:#0066cc;">実行履歴を確認 →</a>`;
              triggerBtn.disabled = false;
            }
          } catch { /* ポーリングエラーは無視 */ }
        }, 20000);
      } catch (e) {
        triggerMsg.style.color = 'red';
        triggerMsg.textContent = `❌ エラー: ${e.message}`;
        triggerBtn.disabled = false;
      }
    });
  }

  render();
}

// pog-admin.jsから呼び出せる成績ワークフロー完了ポーリング
// onDone(true)=成功, onDone(false)=失敗, onDone(null)=タイムアウト
window.POG_POLL_RESULTS_WORKFLOW = function(onDone) {
  const pat = getSavedPat();
  let attempts = 0;
  const maxAttempts = 15;
  const poll = setInterval(async () => {
    attempts++;
    try {
      const run = await getWorkflowRuns(pat || null);
      if (run && run.status === 'completed') {
        clearInterval(poll);
        onDone(run.conclusion === 'success');
      } else if (attempts >= maxAttempts) {
        clearInterval(poll);
        onDone(null);
      }
    } catch { /* ignore */ }
  }, 20000);
};

// ログインフォームのセットアップ
function setupLoginForm() {
  const signinEl = document.getElementById('organizer-signin');
  if (!signinEl) return;

  signinEl.innerHTML = '';
  signinEl.hidden = false;

  const form = document.createElement('form');
  form.id = 'admin-login-form';
  form.style.cssText = 'margin:1em 0; max-width:320px;';

  const passLabel = document.createElement('label');
  passLabel.style.cssText = 'display:block; margin-bottom:0.75em;';
  passLabel.innerHTML = 'パスワード';
  const passInput = document.createElement('input');
  passInput.type = 'password';
  passInput.id = 'admin-password';
  passInput.style.cssText = 'display:block; width:100%; padding:0.5em; margin-top:0.25em; box-sizing:border-box; border:1px solid #ccc; border-radius:4px;';
  passInput.required = true;
  passLabel.appendChild(passInput);

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.textContent = '管理者としてログイン';
  submitBtn.className = 'pog-admin-link';
  submitBtn.style.cssText = 'display:inline-block; padding:0.5em 1.25em; cursor:pointer;';

  const errorMsg = document.createElement('p');
  errorMsg.id = 'admin-login-error';
  errorMsg.textContent = 'パスワードが違います';
  errorMsg.style.cssText = 'color:red; display:none; margin-top:0.5em;';

  form.appendChild(passLabel);
  form.appendChild(submitBtn);
  form.appendChild(errorMsg);
  signinEl.appendChild(form);

  form.addEventListener('submit', async function(e) {
    e.preventDefault();
    const password = passInput.value;
    const hash = await sha256(password);

    if (hash === ADMIN_PASSWORD_HASH) {
      // localStorageに保存してリロード（次回以降パスワード不要）
      try { localStorage.setItem('pog-admin-auth', 'true'); } catch {}
      window.location.reload();
    } else {
      errorMsg.style.display = 'block';
    }
  });
}

// 認証済みの場合は管理パネルを表示 & GitHub Actionsパネルを挿入
if (isAuthenticated()) {
  const toolsPanel = document.getElementById('admin-tools');
  if (toolsPanel) toolsPanel.hidden = false;

  window.addEventListener('pog-editor-ready', setupGitHubActionsPanel);
} else {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupLoginForm);
  } else {
    setupLoginForm();
  }
  setTimeout(setupLoginForm, 500);
}

})();
