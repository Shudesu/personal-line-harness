// Pure logic for the personal LINE connection wizard. No DOM, no globals except an injected fetcher,
// so the same code runs in the page, in the mock demo and in unit tests.

export const STEPS = [
  { id: 'key', label: '管理キー' },
  { id: 'confirm', label: '確認' },
  { id: 'scan', label: 'LINEで認証' },
  { id: 'done', label: '完了' },
];

export const AI_PROMPT = '個人LINEの接続状態を確認して';
export const FIRST_SYNC_GRACE_MS = 180000;

// Slots for the diagrams/videos from the token guide work (T-559). Set image/video to a same-origin path.
export const GUIDE_MEDIA = {
  key: { image: null, video: null, caption: '管理キーの見つけ方' },
  scan: { image: null, video: null, caption: 'LINEアプリでQRを読み取る手順' },
};

/** Clean up whatever the owner pasted and say, in Japanese, what is wrong before any request is sent. */
export function normalizeKey(raw) {
  let text = String(raw ?? '').trim();
  const fromJson = text.match(/ADMIN_API_KEY["'\s:=]+["']?([^"'\s,}]+)/);
  if (fromJson) text = fromJson[1];
  text = text.replace(/^Bearer\s+/i, '').replace(/^["'`]+|["'`,;]+$/g, '').trim();
  if (!text) return { key: '', issue: { code: 'empty', message: '管理キーを貼り付けてください。' } };
  if (/\s/.test(text)) return { key: '', issue: { code: 'whitespace', message: 'キーの途中に空白や改行が入っています。キーの文字だけをコピーし直してください。' } };
  if (/^https?:\/\//i.test(text)) return { key: '', issue: { code: 'url', message: 'URLが貼られています。必要なのはURLではなく、ADMIN_API_KEY の値（英数字）です。' } };
  if (/[^\x21-\x7e]/.test(text)) return { key: '', issue: { code: 'non_ascii', message: '全角文字などキーに使えない文字が含まれています。コピーし直してください。' } };
  if (text.length < 32) return { key: '', issue: { code: 'short', message: `キーが短すぎます（${text.length}文字）。途中で切れていないか確認してください。通常は64文字です。` } };
  return { key: text, issue: null };
}

/** Turn an API failure into one sentence the owner can act on. */
export function explainApiError({ status = 0, code = '', kind = '' } = {}) {
  if (kind === 'timeout') return { message: '応答がありません。数十秒おいて、もう一度お試しください。', retry: true };
  if (kind === 'network' || status === 0) return { message: 'サーバーに接続できません。ネットワークと、このページのURLを確認してください。', retry: true };
  if (status === 401) return { message: '管理キーが違います。セットアップで作った .local/api-secrets.json の ADMIN_API_KEY をコピーし直してください。', retry: false, keyProblem: true };
  if (status === 403) return { message: 'このページを別のサイト経由で開いていませんか。ブラウザのアドレス欄にサーバーのURLを直接入力して開いてください。', retry: false };
  if (status === 409 && code === 'connection_limit') return { message: 'これ以上LINEアカウントを追加できません（上限に達しています）。使っていない接続を削除してから追加してください。', retry: false, limit: true };
  if (status === 409 && code === 'request_reused') return { message: 'この追加操作は使用済みです。もう一度「追加」を押してください。', retry: true, reuse: true };
  if (status === 409 && code === 'migration_required') return { message: '追加できませんでした。サーバーのデータベース更新（migrations/0005）が未適用の可能性があります。管理者に確認してください。', retry: false, limit: false };
  if (status === 409 && code === 'personal_line_notice_required') return { message: '先に注意事項の確認が必要です。', retry: false, needsNotice: true };
  if (status === 409) return { message: 'この環境では、QR接続がまだ有効になっていません。管理者設定（OPENCHAT_MANAGED_URL）を確認してください。', retry: false };
  if (status === 429) return { message: '短時間に操作が集中しました。1分ほど待ってからお試しください。', retry: true };
  if (status >= 500) return { message: 'サーバー側で一時的に失敗しました。少し待ってからやり直してください。続く場合は管理者に状態の確認を依頼してください。', retry: true };
  return { message: `処理を完了できませんでした（HTTP ${status}）。状態を確認してからやり直してください。`, retry: true };
}

const ERROR_CODE_HINTS = {
  ACCOUNT_MISMATCH: '以前と別のLINEアカウントで認証されました。以前と同じアカウントで認証し直してください。',
  HARNESS_UNAVAILABLE: 'LINEにはつながりましたが、管理画面側（API Worker）に接続できません。デプロイ状況を確認してください。',
  QR_RENDER_FAILED: 'QRを作れませんでした。もう一度QRを表示してください。',
  WORKER_SYNC_UNAVAILABLE: '同期処理が動いていません。数分後に状態を確認し、変わらなければ接続を再開してください。',
  LOGGED_OUT: 'LINE側でログアウトされました（他の端末のログインなどが原因の場合があります）。',
  INVALID_SESSION: 'ログインの有効期限が切れました。',
  AUTH_REQUIRED: 'ログインが必要です。',
  NOT_BOOTSTRAPPED: '接続がまだ起動していません。',
  PERSONAL_INITIAL_SYNC_BACKLOG: '最初の同期で、連携した会話に新着が多すぎて止まりました。しばらくしてから状態を確認してください。',
  PERSONAL_SYNC_BACKLOG: '同期する新着が多すぎて追いついていません。しばらくしてから状態を確認してください。',
  PERSONAL_SYNC_UNAVAILABLE: 'LINEから会話を取得できませんでした。少し待って状態を確認してください。',
  PERSONAL_DISCOVERY_UNAVAILABLE: 'LINEから会話の候補を取得できませんでした。少し待って状態を確認してください。',
  CONFIG_CONFLICT: '接続の設定が既存のものと食い違っています。新しい接続を作らず、管理者に確認してください。',
};
export function errorHint(code) {
  if (!code) return '';
  if (ERROR_CODE_HINTS[code]) return ERROR_CODE_HINTS[code];
  if (/^HTTP_(401|403)$/.test(code)) return '管理画面側が接続の認証を拒否しました。';
  return '';
}

export function secondsLeft(expiresAt, now) {
  if (typeof expiresAt !== 'number') return null;
  return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

/** After the QR login succeeds, has the first sync really happened? (Cloud saw logins that stalled here.) */
export function syncState(status, connectedSince, now) {
  if (status?.metrics?.lastSuccessAt) return 'synced';
  return now - connectedSince < FIRST_SYNC_GRACE_MS ? 'syncing' : 'stalled';
}

const RETRY = { id: 'retry', label: 'QRを表示し直す' };

/** What to tell the owner for each connection phase. step: where the stepper sits. */
export function describePhase(status, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const phase = status?.phase ?? 'unknown';
  const hint = errorHint(status?.errorCode);
  const left = secondsLeft(status?.expiresAt, now);
  switch (phase) {
    case 'booting': case 'restoring': case 'authenticating':
      return { step: 'scan', tone: 'wait', polling: true, title: '準備しています…', body: 'QRの発行を待っています。通常は数秒〜数十秒です。このまま待ってください。', action: null };
    case 'awaiting_qr':
      return { step: 'scan', tone: 'action', polling: true, qr: true, countdown: left, title: 'LINEアプリでこのQRを読み取る',
        body: 'スマホのLINEを開き、［ホーム］→ 右上の［友だち追加］→［QRコード］で読み取ります。読み取り後に確認番号が出たら、この画面に出る番号を入力します。', action: null };
    case 'awaiting_pin':
      return { step: 'scan', tone: 'action', polling: true, pin: true, countdown: left, title: 'スマホに、この番号を入力する',
        body: 'LINEアプリに番号の入力画面が出ます。下の番号を入力してください。入力が終わるまでこの画面は閉じないでください。', action: null };
    case 'expired':
      return { step: 'scan', tone: 'warn', polling: false, title: 'QRの有効期限が切れました', body: '操作が遅れても大丈夫です。新しいQRを表示してやり直せます。', action: RETRY };
    case 'auth_required':
      return { step: 'scan', tone: 'warn', polling: false, title: 'LINEの認証が必要です', body: [hint, 'QRを表示して、LINEアプリで認証してください。'].filter(Boolean).join(' '), action: RETRY };
    case 'identity_mismatch':
      return { step: 'scan', tone: 'error', polling: false, title: '以前と別のLINEアカウントです', body: hint || '以前接続したアカウントと違います。同じアカウントで認証し直してください。', action: RETRY };
    case 'connection_revoked':
      return { step: 'scan', tone: 'error', polling: false, title: '接続が無効になりました', body: [hint, '管理画面側が接続を拒否しています。接続を再開して、もう一度認証してください。'].filter(Boolean).join(' '), action: { id: 'retry', label: '接続を再開する' } };
    case 'connection_error': // the manager retries on its own (about every 5 minutes), so keep watching, slowly
      return { step: 'scan', tone: 'error', polling: true, syncWatch: true, pollMs: 10000, title: '接続でエラーが出ています', body: [hint, '自動で再試行しています。数分たっても変わらない場合は、下の「やり直す」を押してください。'].filter(Boolean).join(' '), action: { id: 'retry', label: 'やり直す' }, detail: status?.errorCode || '' };
    case 'stopped':
      return { step: 'scan', tone: 'warn', polling: false, title: '接続は停止中です', body: '再開するには、QRを表示して認証します。保存済みの会話は削除されていません。', action: { id: 'retry', label: '接続を再開する' } };
    case 'connected': {
      const sync = syncState(status, ctx.connectedSince ?? now, now);
      if (sync === 'syncing') return { step: 'scan', tone: 'wait', polling: true, syncWatch: true, title: 'LINEにつながりました。最初の同期を待っています', body: '認証は成功しています。最初の同期が終わるまで、最大3分ほどかかることがあります。', action: null, account: status.accountName || '' };
      if (sync === 'stalled') return { step: 'scan', tone: 'warn', polling: true, syncWatch: true, pollMs: 10000, title: '認証はできましたが、同期がまだ始まりません',
        body: [hint, '認証自体は成功しています（トークンの失効とは限りません）。この画面は自動で状態を確認し続けます。数分たっても進まない場合は、下のエラーコードを添えて管理者（同期を動かしている Manager Worker のログ）に確認してください。'].filter(Boolean).join(' '), action: null, detail: status?.errorCode || 'FIRST_SYNC_PENDING', account: status.accountName || '' };
      return { step: 'done', tone: 'success', polling: false, title: '接続できました', body: '次は、AIに話しかけるだけです。', action: null, account: status.accountName || '', rooms: status.roomCount ?? 0 };
    }
    default:
      return { step: 'scan', tone: 'warn', polling: false, title: '状態を確認できません', body: '状態を取得し直してください。', action: { id: 'refresh', label: '状態を確認' } };
  }
}

/** One line per saved connection for the list: what state it is in, why, and the one button that moves it forward. */
export function summarizeConnection(status, ctx = {}) {
  const now = ctx.now ?? Date.now();
  if (!status) return { tone: 'warn', label: '状態を確認できません', reason: '状態の取得に失敗しました。再接続で起動し直せます（保存済みの会話は消えません）。', cta: { id: 'reconnect', label: '再接続する' } };
  const hint = errorHint(status.errorCode);
  const keep = '保存済みの会話・連携設定は消えません。';
  switch (status.phase) {
    case 'connected': {
      const sync = syncState(status, ctx.connectedSince ?? now, now);
      // A sync error on a connection that synced before keeps lastSuccessAt: the current error wins over the old success.
      if (sync === 'synced' && !status.errorCode) return { tone: 'success', label: '接続中', reason: '会話を同期できています。', cta: { id: 'open', label: '開く' } };
      if (sync === 'syncing' && !status.errorCode) return { tone: 'wait', label: '最初の同期を待っています', reason: '認証は成功しています。最大3分ほどかかります。', cta: { id: 'open', label: '状況を見る' } };
      // Still waiting but the connector already reports a sync error: do not make the owner wait out the grace window.
      return { watch: true, tone: 'warn', label: '同期が止まっています', reason: [hint, '認証は有効です。同期を再開してみてください。', keep].filter(Boolean).join(' '), cta: { id: 'reconnect', label: '同期を再開する' } };
    }
    case 'stopped': return { tone: 'warn', label: '停止中', reason: '接続が止まっています。再接続するとQRと確認番号を取り直します。' + keep, cta: { id: 'reconnect', label: '再接続する' } };
    case 'auth_required': return { tone: 'warn', label: '認証が切れています', reason: [hint, 'QRでもう一度ログインしてください。', keep].filter(Boolean).join(' '), cta: { id: 'reconnect', label: 'QRで再接続する' } };
    case 'expired': return { tone: 'warn', label: 'QRの期限が切れました', reason: '新しいQRを表示してやり直せます。', cta: { id: 'reconnect', label: 'QRを取り直す' } };
    case 'identity_mismatch': return { tone: 'error', label: '別のLINEアカウントで認証されました', reason: [hint, '登録したアカウントで認証し直してください。別のアカウントを使うなら「アカウントを追加」から。'].filter(Boolean).join(' '), cta: { id: 'reconnect', label: '同じアカウントで再接続する' } };
    case 'connection_revoked': return { tone: 'error', label: '接続が無効になりました', reason: [hint, '管理画面側が接続を拒否しています。再接続で作り直します。', keep].filter(Boolean).join(' '), cta: { id: 'reconnect', label: '再接続する' } };
    case 'connection_error': return { watch: true, tone: 'error', label: 'エラー（自動で再試行中）', reason: [hint, '数分待っても変わらない場合は、やり直してください。'].filter(Boolean).join(' '), cta: { id: 'reconnect', label: 'やり直す' } };
    case 'awaiting_qr': case 'awaiting_pin': return { tone: 'action', label: 'LINEでの認証待ち', reason: '認証の途中です。QRまたは確認番号の画面を開いてください。', cta: { id: 'open', label: '認証画面を開く' } };
    case 'booting': case 'restoring': case 'authenticating': return { tone: 'wait', label: '準備中', reason: '数秒〜数十秒かかります。', cta: { id: 'open', label: '状況を見る' } };
    default: return { tone: 'warn', label: '状態を確認できません', reason: '再接続で起動し直せます。' + keep, cta: { id: 'reconnect', label: '再接続する' } };
  }
}

/** Orchestrates the whole connect flow against an injected `fetch`. One button for the owner: confirm. */
export function createFlow({ fetcher, now = () => Date.now(), onChange = () => {}, uuid = () => crypto.randomUUID() }) {
  const s = {
    key: '', keyIssue: null, notice: null, accepted: false, hosting: null,
    connectionId: null, status: null, connectedSince: 0, error: null, busy: false, step: 'key', pollUntil: 0, noticeRev: 0, epoch: 0,
    connections: [], limit: null, adding: false, addKey: '', addName: '', pendingForce: false,
  };
  const emit = () => onChange(view());
  async function call(path, method = 'GET', body) {
    const epoch = s.epoch; let response;
    try {
      response = await fetcher(path, { method, redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(95000),
        headers: { Authorization: 'Bearer ' + s.key, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch (e) { throw { explained: explainApiError({ kind: e?.name === 'TimeoutError' ? 'timeout' : 'network' }) }; }
    const result = await response.json().catch(() => ({}));
    if (epoch !== s.epoch) throw { explained: { cancelled: true } }; // the owner left (forgot the key) while this was in flight
    if (!response.ok || result.success !== true) throw { explained: { ...explainApiError({ status: response.status, code: result.code }), status: response.status } };
    return result.data;
  }
  const guard = async fn => {
    if (s.busy) return; // one operation at a time: a click during an automatic status poll is ignored, not interleaved
    s.busy = true; s.error = null; emit();
    try { await fn(); } catch (e) {
      const ex = e?.explained ?? explainApiError({ status: 500 });
      if (ex.cancelled) return;
      s.error = ex.message; if (ex.keyProblem) { s.key = ''; s.step = 'key'; s.keyIssue = { code: 'unauthorized', message: ex.message }; s.error = null; }
      if (ex.limit) { s.adding = false; s.connectionId = null; s.status = null; s.step = 'list'; await loadList().catch(() => {}); }
      if (ex.reuse) s.addKey = uuid();
      if (ex.needsNotice) { s.accepted = false; s.step = 'confirm'; s.noticeRev++; s.error = null; s.notice = await call('/api/personal-line/notice').catch(() => s.notice); s.accepted = s.notice?.accepted === true; }
    } finally { s.busy = false; emit(); }
  };
  async function refreshStatus() {
    if (!s.connectionId) return null;
    const data = await call(`/api/openchat/managed/connectors/${encodeURIComponent(s.connectionId)}/status`);
    s.status = data;
    if (data.phase === 'connected' && !s.connectedSince) s.connectedSince = now(); // first time this page saw the login succeed (metrics.startedAt is runtime boot, not login)
    if (data.phase !== 'connected') s.connectedSince = 0;
    const step = describePhase(data, { now: now(), connectedSince: s.connectedSince }).step;
    if (step === 'done') s.step = 'done'; else if (s.step === 'done' || data.phase === 'connected') s.step = 'scan';
    return data;
  }
  /** Read every saved personal connection and its real status. One failing status does not hide the others. */
  async function loadList(rows) {
    const list = rows ?? await call('/api/openchat/connectors');
    const managed = list.filter(r => r.mode === 'managed' && r.enabled === 1);
    const old = new Map(s.connections.map(c => [c.id, c]));
    s.connections = await Promise.all(managed.map(async r => {
      let status = null;
      try { status = await call(`/api/openchat/managed/connectors/${encodeURIComponent(r.id)}/status`); } catch (e) { if (e?.explained?.cancelled) throw e; }
      const before = old.get(r.id);
      const since = status?.phase === 'connected' ? (before?.since || now()) : 0;
      return { id: r.id, name: typeof r.name === 'string' ? r.name : '', accountName: status?.accountName || r.account_name || '', status, since };
    }));
  }
  const toList = async () => { await loadList(); s.connectionId = null; s.status = null; s.adding = false; s.pendingForce = false; s.connectedSince = 0; s.pollUntil = 0; s.step = s.connections.length ? 'list' : 'confirm'; };
  async function enterKey(raw) {
    if (s.busy) return; // a second paste must not swap the key under an in-flight validation
    const { key, issue } = normalizeKey(raw);
    s.keyIssue = issue; s.error = null;
    if (issue) { s.key = ''; emit(); return; }
    s.key = key;
    await guard(async () => {
      const notice = await call('/api/personal-line/notice');
      s.notice = notice; s.accepted = notice.accepted === true;
      s.hosting = await call('/api/openchat/hosting').catch(() => null);
      s.limit = Number.isInteger(s.hosting?.maxConnections) ? s.hosting.maxConnections : null;
      s.connectionId = null; s.status = null;
      await toList(); // one or more saved connections → the list (add / reconnect from there); none → first-time confirm
    });
  }
  /** The single action: confirm → (consent) → (create) → start → login → show QR. */
  async function begin({ noticeChecked = false, startChecked = false, force = false } = {}) {
    force = force || s.pendingForce; // a resume-sync click survives the notice confirmation step
    if (!s.accepted && !noticeChecked) { s.error = '注意事項を読んで、チェックを入れてください。'; emit(); return; }
    if (!startChecked) { s.error = '接続を開始することへのチェックを入れてください。'; emit(); return; }
    await guard(async () => {
      if (!s.accepted) {
        try { await call('/api/personal-line/consent', 'POST', { version: s.notice.version, accepted: true }); s.accepted = true; } catch (e) {
          if (e?.explained?.status !== 400) throw e;
          // The notice changed after it was shown: re-read it and make the owner confirm the new text.
          s.notice = await call('/api/personal-line/notice'); s.accepted = s.notice.accepted === true; s.noticeRev++; s.step = 'confirm';
          s.error = '注意事項が更新されました。新しい内容をもう一度ご確認ください。'; return;
        }
      }
      if (!s.connectionId) {
        // Adding another account carries a one-time key, so a double click or a retry returns the same new connection.
        const body = s.adding ? { name: s.addName, additional: true, requestKey: s.addKey } : { name: '自分のLINE' };
        s.connectionId = (await call('/api/openchat/managed/connectors', 'POST', body)).id; s.adding = false;
      }
      const current = await refreshStatus().catch(() => null);
      if (force && current?.phase === 'connected') s.connectedSince = now(); // restart the first-sync grace window
      if ((force ? ['booting', 'restoring', 'authenticating', 'awaiting_qr', 'awaiting_pin'] : ['connected', 'booting', 'restoring', 'authenticating', 'awaiting_qr', 'awaiting_pin']).includes(current?.phase)) { s.step = current.phase === 'connected' && s.step === 'done' ? 'done' : 'scan'; s.pollUntil = now() + 120000; return; } // never interrupt a login or restore that is already under way
      const base = `/api/openchat/managed/connectors/${encodeURIComponent(s.connectionId)}`;
      await call(base + '/start', 'POST'); s.pendingForce = false;
      s.step = 'scan'; s.pollUntil = now() + 120000; s.status = { phase: 'authenticating' };
      // A saved LINE session may still restore by itself: ask for a QR only if the status says a login is needed.
      const after = await refreshStatus().catch(() => null);
      if (!after || ['auth_required', 'expired', 'identity_mismatch', 'connection_revoked', 'stopped'].includes(after.phase)) { await call(base + '/login', 'POST'); await refreshStatus(); }
    });
  }
  const poll = () => guard(async () => { if (s.step === 'list') await loadList(); else await refreshStatus(); });
  /** Open one saved connection (see its QR / progress / result). */
  const open = id => guard(async () => {
    if (!s.connections.some(c => c.id === id)) return;
    s.connectionId = id; s.status = null; s.connectedSince = s.connections.find(c => c.id === id)?.since || 0;
    await refreshStatus();
    if (s.step !== 'done') s.step = 'scan'; // refreshStatus only moves done/connected; an in-progress login must show its QR/PIN
    s.pollUntil = now() + 120000;
  });
  /** Reconnect a stopped / signed-out connection in place: same connection, saved conversations and settings untouched. */
  async function reconnect(id, { force = false } = {}) {
    if (s.busy || !s.connections.some(c => c.id === id)) return;
    s.connectionId = id; s.status = null; s.error = null; s.pendingForce = force;
    if (!s.accepted) { s.step = 'confirm'; s.noticeRev++; emit(); return; } // the notice must be confirmed first (a changed notice asks again)
    s.connectedSince = 0;
    await begin({ startChecked: true, force });
  }
  /** Start adding another LINE account. Nothing is created until the owner confirms. */
  function addAccount() {
    if (s.busy) return;
    if (s.limit != null && s.connections.length >= s.limit) { s.error = `LINEアカウントは${s.limit}件まで接続できます。使っていない接続を削除すると追加できます。`; emit(); return; }
    s.adding = true; s.pendingForce = false; s.noticeRev++; s.connectionId = null; s.status = null; s.connectedSince = 0; s.error = null; s.addKey = uuid(); s.addName = `LINEアカウント ${s.connections.length + 1}`; s.step = 'confirm'; emit();
  }
  const backToList = () => guard(toList);
  const reset = () => { s.epoch++; Object.assign(s, { key: '', keyIssue: null, notice: null, accepted: false, connectionId: null, status: null, connectedSince: 0, error: null, step: 'key', pollUntil: 0, connections: [], limit: null, adding: false, addKey: '', addName: '', hosting: null, pendingForce: false }); emit(); };
  const listSummaries = () => s.connections.map(c => summarizeConnection(c.status, { now: now(), connectedSince: c.since || now() }));
  function view() {
    const phase = (s.status || s.step === 'scan') && s.step !== 'list' ? describePhase(s.status ?? { phase: 'unknown' }, { now: now(), connectedSince: s.connectedSince || now() }) : null;
    const index = STEPS.findIndex(x => x.id === s.step);
    return {
      step: s.step, noticeRev: s.noticeRev, busy: s.busy, error: s.error, keyIssue: s.keyIssue, notice: s.notice, accepted: s.accepted,
      managedUnavailable: s.hosting?.managedAvailable === false, hasConnection: !!s.connectionId,
      phase: s.step === 'key' || s.step === 'confirm' || s.step === 'list' ? null : phase,
      connections: s.connections.map(c => ({ id: c.id, name: c.name, accountName: c.accountName, summary: summarizeConnection(c.status, { now: now(), connectedSince: c.since || now() }) })),
      limit: s.limit, atLimit: s.limit != null && s.connections.length >= s.limit, adding: s.adding, addName: s.addName, canGoBack: s.connections.length > 0 || s.step === 'scan' || s.step === 'done',
      polling: s.step === 'list' ? listSummaries().some(m => m.tone === 'wait' || m.tone === 'action' || m.watch)
        : s.step === 'scan' && !!phase?.polling && (now() <= s.pollUntil || phase.tone === 'wait' || phase.tone === 'action' || phase.syncWatch === true),
      pollMs: s.step === 'list' ? (listSummaries().some(m => m.tone === 'wait' || m.tone === 'action') ? 5000 : 15000) : undefined, // recoverable errors are watched slowly
      stepper: s.step === 'list' ? [] : STEPS.map((x, i) => ({ ...x, state: i < index ? 'done' : i === index ? 'current' : 'todo' })),
      prompt: AI_PROMPT,
    };
  }
  return { enterKey, begin, poll, reset, view, open, reconnect, addAccount, backToList, retry: () => begin({ noticeChecked: true, startChecked: true }), state: s };
}
