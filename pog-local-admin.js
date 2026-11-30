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
        data.entriesCheckedAt = new Date().toISOString();
        await githubPutFile(pat, 'pog-data.json', JSON.stringify(data), file.sha, `🏇 近況・出走予定を更新 (${today})`);

        const applied = upcoming.length + updates.length;
        const todaySlash = today.replaceAll('-', '/');
        setTimeout(() => window.showUpdateAnimation?.({
          date: todaySlash,
          subText: todaySlash + ' の近況・出走予定を更新しました'
        }), 500);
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
    data.entriesCheckedAt = new Date().toISOString();

    const todayDlSlash = todayDl.replaceAll('-', '/');
    setTimeout(() => window.showUpdateAnimation?.({
      date: todayDlSlash,
      subText: todayDlSlash + ' の近況・出走予定を更新しました'
    }), 500);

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

  const entriesSection = container.querySelector('.pog-update-entries');
  if (!entriesSection || !entriesSection.parentNode) return;

  const panel = document.createElement('section');
  panel.id = 'pog-github-actions-panel';
  panel.className = 'pog-update-results';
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

    const h3 = document.createElement('h3');
    h3.textContent = 'JRA競走成績を更新';

    const desc = document.createElement('p');
    const label = needsUpdate
      ? (days === 1 ? '昨日' : `${days}日前`)
      : null;
    desc.textContent = needsUpdate
      ? `最終確認が${label}（${checkedAt || '不明'}）です。JRA成績が未更新の可能性があります。`
      : `成績は最新です（最終確認：${checkedAt || '不明'}）。毎週土・日・月・火曜の朝7時に自動更新します。`;

    const actions = document.createElement('div');
    actions.className = 'pog-admin-actions';

    const triggerBtn = document.createElement('button');
    triggerBtn.type = 'button';
    triggerBtn.className = 'pog-admin-link';
    triggerBtn.textContent = needsUpdate ? '今すぐ成績を確認する' : '成績を再確認する';
    actions.append(triggerBtn);

    const actionsLink = document.createElement('a');
    actionsLink.href = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/actions`;
    actionsLink.target = '_blank';
    actionsLink.rel = 'noopener noreferrer';
    actionsLink.className = 'pog-admin-link';
    actionsLink.textContent = 'GitHub Actionsの実行履歴';
    actions.append(actionsLink);

    const msg = document.createElement('p');
    msg.className = 'pog-admin-message';
    msg.setAttribute('role', 'status');
    msg.setAttribute('aria-live', 'polite');

    let tokenInput = null;
    if (!savedPat) {
      const patDesc = document.createElement('p');
      patDesc.textContent = 'GitHub PAT（workflowスコープ）を入力すると今すぐ実行できます。';
      tokenInput = document.createElement('input');
      tokenInput.type = 'password';
      tokenInput.placeholder = 'ghp_xxxx…';
      tokenInput.style.cssText = 'display:block; width:100%; padding:0.4em; margin:0.4em 0; box-sizing:border-box; border:1px solid #ccc; border-radius:4px; font-family:monospace; font-size:0.85em;';
      panel.replaceChildren(h3, desc, patDesc, tokenInput, actions, msg);
    } else {
      panel.replaceChildren(h3, desc, actions, msg);
    }

    triggerBtn.addEventListener('click', async () => {
      const pat = savedPat || (tokenInput ? tokenInput.value.trim() : '');
      if (!pat) { msg.textContent = 'PATを入力してください。'; return; }
      triggerBtn.disabled = true;
      msg.textContent = '実行中…';
      try {
        await triggerResults(pat);
        if (tokenInput && tokenInput.value.trim()) {
          try { localStorage.setItem('pog-github-pat', tokenInput.value.trim()); } catch {}
        }
        msg.textContent = '⏳ NetKeibaから成績を確認中です（1〜2分かかります）…';

        let attempts = 0;
        const maxAttempts = 15;
        const poll = setInterval(async () => {
          attempts++;
          try {
            const run = await getWorkflowRuns(pat);
            if (run && run.status === 'completed') {
              clearInterval(poll);
              if (run.conclusion === 'success') {
                const reloadBtn = document.createElement('button');
                reloadBtn.type = 'button';
                reloadBtn.className = 'pog-admin-link';
                reloadBtn.textContent = 'リロードして確認';
                reloadBtn.addEventListener('click', () => location.reload());
                msg.textContent = '✅ 更新完了！ ';
                msg.append(reloadBtn);
              } else {
                msg.textContent = `❌ 更新が失敗しました（${run.conclusion}）。実行履歴を確認してください。`;
                triggerBtn.disabled = false;
              }
            } else if (attempts >= maxAttempts) {
              clearInterval(poll);
              msg.textContent = '⏳ まだ実行中の可能性があります。実行履歴を確認してください。';
              triggerBtn.disabled = false;
            }
          } catch { /* ポーリングエラーは無視 */ }
        }, 20000);
      } catch (e) {
        msg.textContent = `❌ エラー: ${e.message}`;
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

// 未命名馬一覧のローカル実装（バックエンドAPI不要）
window.POG_INIT_HORSE_NAME_LIST = function(container) {
  if (!container || window.POG_ARCHIVE_VIEW === true) return;
  const mk = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
  const btn = t => { const b = mk('button', t); b.type = 'button'; return b; };

  const box = mk('details', null, 'pog-admin-roster');
  const list = mk('div');
  const msg = mk('p', '', 'pog-admin-message');
  msg.setAttribute('role', 'status'); msg.setAttribute('aria-live', 'polite');
  const refreshBtn = btn('一覧を読み直す');
  box.append(mk('summary', '未命名馬一覧'), mk('p', '仮馬名の馬を調べて、正式名称でデータを更新します。'), list, msg, refreshBtn);
  container.append(box);

  function getHorses() {
    return (Array.isArray(window.POG_SHARED_ROSTER) ? window.POG_SHARED_ROSTER : []).filter(h => h?.provisionalName === true);
  }
  function yearFromName(name) {
    const m = name?.match(/(\d{2})$/); if (!m) return 2024;
    const y = parseInt(m[1]); return y < 50 ? 2000 + y : 1900 + y;
  }
  function buildPrompt(h) {
    const year = yearFromName(h.name);
    return [
      `母「${h.dam || h.name}」の${year}年生まれの産駒の正式馬名を調べてください。` + (h.sire ? `（父：${h.sire}）` : ''),
      '',
      '確認できた場合は以下を教えてください：',
      '・正式馬名（カタカナ）',
      '・netkeibaの個別馬ページのURL（https://db.netkeiba.com/horse/2024XXXXXX/ の形式）',
      '・出走成績（出走があれば着順とレース名）',
      '',
      'まだ未命名・未登録の場合は「未命名」とだけ答えてください。推測はしないでください。'
    ].join('\n');
  }

  function buildBatchPrompt(horses) {
    const lines = ['以下の馬の正式馬名をまとめて調べてください。', ''];
    horses.forEach((h, i) => {
      const year = yearFromName(h.name);
      lines.push(`[${i + 1}] 母「${h.dam || h.name}」（${year}年生まれ${h.sire ? '、父' + h.sire : ''}）`);
    });
    lines.push('', '各馬について以下の形式で答えてください（番号は上のリストと対応）：', '');
    horses.forEach((_, i) => {
      lines.push(`[${i + 1}]`, '馬名：（カタカナ、または「未命名」）', 'URL：https://db.netkeiba.com/horse/2024XXXXXX/（不明な場合は省略）', '');
    });
    lines.push(
      '・出典で母名と生年が確認できた個別馬ページのURLのみ記載してください',
      '・検索結果や血統一覧ではなく、個別馬のページです',
      '・まだ未命名・未登録の場合は馬名欄に「未命名」とだけ記入し、URLは省略してください',
      '・推測はしないでください'
    );
    return lines.join('\n');
  }

  function parseBatchResponse(text, horses) {
    const results = horses.map(() => ({ name: '', url: '' }));
    const sections = text.split(/\[(\d+)\]/);
    for (let i = 1; i < sections.length; i += 2) {
      const idx = parseInt(sections[i]) - 1;
      if (idx < 0 || idx >= horses.length) continue;
      const body = sections[i + 1] || '';
      const nm = body.match(/馬名[：:]\s*([^\n]{1,20})/u);
      if (nm) {
        const v = nm[1].trim().replace(/（.*）$/, '');
        if (v && v !== '未命名' && !/^[（(]/.test(v)) results[idx].name = v;
      }
      const um = body.match(/https?:\/\/db\.netkeiba\.com\/horse\/\d{10}\/?/i);
      if (um) results[idx].url = um[0].replace(/\/?$/, '/');
    }
    return results;
  }

  function buildBatchSection(horses) {
    const batchPrompt = buildBatchPrompt(horses);
    const sec = mk('section', null, 'pog-admin-coverage');
    sec.append(mk('h3', '全頭まとめて調査する'));
    sec.append(mk('p', '全頭分の調査文をコピーしてChatGPTに貼り付け、回答を一括で登録できます。'));

    const promptTa = mk('textarea'); promptTa.value = batchPrompt; promptTa.readOnly = true;
    promptTa.rows = Math.min(horses.length * 4 + 10, 22);
    promptTa.setAttribute('aria-label', 'ChatGPT全頭調査文');
    const copyAllBtn = btn('全頭分の調査文をコピー');
    const chatLink = mk('a', 'ChatGPTを開く', 'pog-admin-link');
    chatLink.href = 'https://chatgpt.com/'; chatLink.target = '_blank'; chatLink.rel = 'noopener noreferrer';
    const actRow = mk('div', null, 'pog-admin-actions'); actRow.append(copyAllBtn, chatLink);
    sec.append(mk('p', '▼ 全頭分のChatGPT調査文'), promptTa, actRow);

    const respLabel = mk('label', 'ChatGPTの回答をまとめて貼り付け');
    const respTa = mk('textarea'); respTa.rows = 8;
    respTa.placeholder = 'ChatGPTの回答全体を貼り付けてください。[1] [2] の番号付きの回答を自動で振り分けます。';
    respTa.setAttribute('autocapitalize', 'off'); respTa.spellcheck = false;
    respLabel.append(respTa);
    sec.append(respLabel);

    const parseBtn = btn('回答を確認する');
    const batchStatus = mk('p', '', 'pog-admin-message');
    batchStatus.setAttribute('role', 'status'); batchStatus.setAttribute('aria-live', 'polite');
    sec.append(parseBtn, batchStatus);

    const confirmArea = mk('div'); confirmArea.hidden = true;
    confirmArea.append(mk('p', '▼ 馬名とURLを確認・修正してください（空欄の馬はスキップ）'));
    const inputRows = horses.map((h, i) => {
      const row = mk('div', null, 'pog-admin-coverage');
      row.append(mk('p', `[${i + 1}] ${h.name}（指名者：${h.owner}）`));
      const nameLabel = mk('label', '正式馬名（カタカナ）');
      const nameInput = document.createElement('input');
      nameInput.type = 'text'; nameInput.maxLength = 18; nameInput.placeholder = 'カタカナ、空欄でスキップ';
      nameInput.setAttribute('autocapitalize', 'off'); nameLabel.append(nameInput);
      const urlLabel = mk('label', 'netkeibaのURL');
      const urlInput = document.createElement('input');
      urlInput.type = 'url'; urlInput.maxLength = 200;
      urlInput.placeholder = 'https://db.netkeiba.com/horse/2024XXXXXX/'; urlLabel.append(urlInput);
      row.append(nameLabel, urlLabel); confirmArea.append(row);
      return { h, nameInput, urlInput };
    });
    const registerAllBtn = btn('全頭まとめて登録する');
    confirmArea.append(registerAllBtn);
    sec.append(confirmArea);

    copyAllBtn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(batchPrompt); batchStatus.textContent = '全頭分の調査文をコピーしました。'; }
      catch { promptTa.select?.(); batchStatus.textContent = '上の調査文を手動でコピーしてください。'; }
    });

    parseBtn.addEventListener('click', () => {
      const text = respTa.value;
      if (!text.trim()) { batchStatus.textContent = 'まずChatGPTの回答を貼り付けてください。'; return; }
      const parsed = parseBatchResponse(text, horses);
      parsed.forEach((r, i) => { inputRows[i].nameInput.value = r.name; inputRows[i].urlInput.value = r.url; });
      confirmArea.hidden = false;
      batchStatus.textContent = '内容を確認・修正して「全頭まとめて登録する」を押してください。';
    });

    registerAllBtn.addEventListener('click', async () => {
      const toRegister = inputRows.filter(({ nameInput, urlInput }) => nameInput.value.trim() && urlInput.value.trim());
      if (!toRegister.length) { batchStatus.textContent = '登録する馬がありません。馬名とURLを入力してください。'; return; }
      for (const { h, nameInput, urlInput } of toRegister) {
        if (!/^[ァ-ヺー]{2,18}$/u.test(nameInput.value.trim())) { batchStatus.textContent = `「${h.name}」の馬名はカタカナ2〜18文字で入力してください。`; return; }
        if (!urlInput.value.trim().match(/\/horse\/(2024\d{6})\//)) { batchStatus.textContent = `「${h.name}」のURLが正しくありません（https://db.netkeiba.com/horse/2024XXXXXX/ の形式）。`; return; }
      }
      const pat = getSavedPat();
      if (!pat) { batchStatus.textContent = 'GitHubのPATが未設定です。JRA競走成績を更新パネルでPATを設定してください。'; return; }
      registerAllBtn.disabled = true; batchStatus.textContent = '登録しています…';
      try {
        const fileResp = await originalFetch(`https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/pog-data.json`, {
          headers: { 'Authorization': `Bearer ${pat}`, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
        });
        if (!fileResp.ok) throw new Error('pog-data.jsonを取得できませんでした。');
        const fileData = await fileResp.json();
        const data = JSON.parse(atob(fileData.content.replace(/\n/g, '')));
        const existing = Array.isArray(data.nameResolutions) ? data.nameResolutions : [];
        const added = [];
        for (const { h, nameInput, urlInput } of toRegister) {
          const name = nameInput.value.trim();
          const urlMatch = urlInput.value.trim().match(/\/horse\/(2024\d{6})\//);
          const id = urlMatch[1];
          const cleanUrl = `https://db.netkeiba.com/horse/${id}/`;
          if (existing.find(r => r.formerName === h.name && r.owner === h.owner)) continue;
          if (existing.find(r => r.name === name)) throw new Error(`馬名「${name}」はすでに別の馬で登録されています。`);
          existing.push({ id, name, nameSource: cleanUrl, owner: h.owner, formerName: h.name });
          added.push(`${h.name} → ${name}`);
        }
        if (!added.length) { batchStatus.textContent = '登録済みの馬のみでした。'; registerAllBtn.disabled = false; return; }
        data.nameResolutions = existing;
        await githubPutFile(pat, 'pog-data.json', JSON.stringify(data), fileData.sha, `🏇 馬名登録（一括）：${added.join('、')}`);
        batchStatus.textContent = `${added.length}頭を登録しました：${added.join('、')}。ページを再読み込みすると反映されます。`;
        sec.style.opacity = '0.5'; registerAllBtn.disabled = true;
        window.dispatchEvent?.(new Event('pog-shared-updated'));
      } catch (e) { batchStatus.textContent = e.message || '登録に失敗しました。'; registerAllBtn.disabled = false; }
    });

    return sec;
  }

  function makeCard(h) {
    const year = yearFromName(h.name);
    const promptText = buildPrompt(h);
    const card = mk('section', null, 'pog-admin-coverage');
    card.append(mk('h3', h.name), mk('p', '指名者：' + h.owner), mk('p', '母：' + (h.dam || '不明') + (h.sire ? ' ／ 父：' + h.sire : '') + ` ／ ${year}年生まれ`));

    const promptTa = mk('textarea'); promptTa.value = promptText; promptTa.readOnly = true; promptTa.rows = 7;
    promptTa.setAttribute('aria-label', 'ChatGPT調査文');
    const copyBtn = btn('調査文をコピー');
    const chatLink = mk('a', 'ChatGPTを開く', 'pog-admin-link');
    chatLink.href = 'https://chatgpt.com/'; chatLink.target = '_blank'; chatLink.rel = 'noopener noreferrer';
    const actRow = mk('div', null, 'pog-admin-actions');
    actRow.append(copyBtn, chatLink);
    card.append(mk('p', '▼ ChatGPT調査文（コピーしてChatGPTに貼り付けてください）'), promptTa, actRow);

    const respLabel = mk('label', 'ChatGPTの回答を貼り付け');
    const respTa = mk('textarea'); respTa.rows = 4;
    respTa.placeholder = 'ChatGPTの回答をそのまま貼り付けてください。URLや馬名を自動で抽出します。';
    respTa.setAttribute('autocapitalize', 'off'); respTa.spellcheck = false;
    respLabel.append(respTa);
    card.append(respLabel);

    const nameLabel = mk('label', '正式馬名（カタカナ）');
    const nameInput = document.createElement('input');
    nameInput.type = 'text'; nameInput.maxLength = 18; nameInput.placeholder = '例：サンタンジェロ';
    nameInput.setAttribute('autocapitalize', 'off');
    nameLabel.append(nameInput);

    const urlLabel = mk('label', 'netkeibaのURL');
    const urlInput = document.createElement('input');
    urlInput.type = 'url'; urlInput.maxLength = 200;
    urlInput.placeholder = 'https://db.netkeiba.com/horse/2024XXXXXX/';
    urlLabel.append(urlInput);

    const registerBtn = btn('この馬名でデータを更新する');
    const statusMsg = mk('p', '', 'pog-admin-message');
    statusMsg.setAttribute('role', 'status'); statusMsg.setAttribute('aria-live', 'polite');
    card.append(nameLabel, urlLabel, registerBtn, statusMsg);

    // 回答から馬名とURLを自動抽出
    respTa.addEventListener('input', () => {
      const t = respTa.value;
      const nm = t.match(/[ァ-ヺー]{2,18}/u);
      if (nm && !nameInput.value) nameInput.value = nm[0];
      const um = t.match(/https?:\/\/db\.netkeiba\.com\/horse\/\d{10}\/?/i);
      if (um && !urlInput.value) urlInput.value = um[0].replace(/\/?$/, '/');
    });

    copyBtn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(promptText); statusMsg.textContent = '調査文をコピーしました。ChatGPTに貼り付けてください。'; }
      catch { promptTa.select?.(); statusMsg.textContent = '上の調査文を手動でコピーしてください。'; }
    });

    registerBtn.addEventListener('click', async () => {
      const name = nameInput.value.trim();
      const rawUrl = urlInput.value.trim();
      if (!/^[ァ-ヺー]{2,18}$/u.test(name)) { statusMsg.textContent = '馬名はカタカナ2〜18文字で入力してください。'; return; }
      const urlMatch = rawUrl.match(/\/horse\/(2024\d{6})\//);
      if (!urlMatch) { statusMsg.textContent = 'netkeibaのURL（https://db.netkeiba.com/horse/2024XXXXXX/）を入力してください。'; return; }
      const id = urlMatch[1];
      const cleanUrl = `https://db.netkeiba.com/horse/${id}/`;

      const pat = getSavedPat();
      if (!pat) { statusMsg.textContent = 'GitHubのPATが未設定です。JRA競走成績を更新パネルでPATを設定してください。'; return; }

      registerBtn.disabled = true; statusMsg.textContent = '登録しています…';
      try {
        const fileResp = await originalFetch(`https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/pog-data.json`, {
          headers: { 'Authorization': `Bearer ${pat}`, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
        });
        if (!fileResp.ok) throw new Error('pog-data.jsonを取得できませんでした。');
        const fileData = await fileResp.json();
        const data = JSON.parse(atob(fileData.content.replace(/\n/g, '')));
        const existing = Array.isArray(data.nameResolutions) ? data.nameResolutions : [];
        if (existing.find(r => r.formerName === h.name && r.owner === h.owner)) throw new Error(`${h.name}はすでに登録されています。`);
        if (existing.find(r => r.name === name)) throw new Error(`馬名「${name}」はすでに別の馬で登録されています。`);
        data.nameResolutions = [...existing, { id, name, nameSource: cleanUrl, owner: h.owner, formerName: h.name }];
        await githubPutFile(pat, 'pog-data.json', JSON.stringify(data), fileData.sha, `🏇 馬名登録：${h.name} → ${name}`);
        statusMsg.textContent = `「${name}」を登録しました。ページを再読み込みすると反映されます。`;
        card.style.opacity = '0.5'; registerBtn.disabled = true;
        window.dispatchEvent?.(new Event('pog-shared-updated'));
      } catch (e) { statusMsg.textContent = e.message || '登録に失敗しました。'; registerBtn.disabled = false; }
    });
    return card;
  }

  let loaded = false;
  function renderList() {
    const horses = getHorses();
    const children = [];
    if (horses.length) {
      children.push(buildBatchSection(horses));
      const divider = document.createElement('hr'); divider.style.margin = '16px 0';
      children.push(divider, mk('p', '▼ 馬ごとに個別に更新する'));
      children.push(...horses.map(makeCard));
    }
    list.replaceChildren(...children);
    msg.textContent = horses.length ? '' : '未命名馬はありません。';
    loaded = true;
  }
  box.addEventListener('toggle', () => { if (box.open && !loaded) renderList(); });
  refreshBtn.addEventListener('click', () => { loaded = false; renderList(); });
  window.addEventListener?.('pog-shared-updated', () => { if (box.open) { loaded = false; renderList(); } });
};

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
