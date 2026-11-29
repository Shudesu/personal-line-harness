import { mountWizard } from './wizard.js';
import { DEMO_QR } from './demo-qr.js';

const NOTICE = { version: 'demo', title: '個人LINE連携の注意事項・責任範囲（デモ用の短縮版）', acknowledgement: '非公式接続のリスク、責任範囲、会話データの取扱いを確認し、自分のLINEアカウントを接続します。',
  sections: [{ title: '非公式・実験的な接続', text: 'LINE公式の個人向けAPIではなく、iPad方式で接続します（デモ用の文面）。' }] };
const KEY = 'a'.repeat(64);
const min = n => n * 60000;

const OK_STATUS = { phase: 'connected', roomCount: 0, metrics: { lastSuccessAt: 1, startedAt: -min(5) } };
const conn = (id, name, account, base) => ({ id, name, account, base });
// Each scenario: how the mock server answers. `auto` = press the confirm button for the visitor.
const SCENARIOS = [
  { id: 'journey', label: '通しで体験', auto: false, accepted: false, conns: [], journey: true },
  { id: 'key-empty', label: '1 キー未入力', noKey: true },
  { id: 'key-bad', label: '1 キーが違う', deny: true },
  { id: 'key-short', label: '1 キーが短い', keyText: 'abc123' },
  { id: 'confirm-first', label: '2 初回（確認前）', accepted: false, conns: [] },
  { id: 'confirm-again', label: '2 認証切れ（一覧から再接続）', accepted: true, status: { phase: 'auth_required', errorCode: 'LOGGED_OUT' } },
  { id: 'unavailable', label: '2 QR接続が無効', accepted: false, conns: [], hosting: { managedAvailable: false } },
  { id: 'preparing', label: '3 準備中', auto: true, status: { phase: 'authenticating' } },
  { id: 'qr', label: '3 QR表示', auto: true, status: { phase: 'awaiting_qr', qrImage: DEMO_QR, expiresIn: 95000 } },
  { id: 'pin', label: '3 確認番号', auto: true, status: { phase: 'awaiting_pin', pin: '4821', expiresIn: 80000 } },
  { id: 'expired', label: '3 QR期限切れ', auto: true, status: { phase: 'expired' } },
  { id: 'syncing', label: '3 最初の同期待ち', auto: true, status: { phase: 'connected', accountName: 'サンプル太郎', metrics: { startedAt: -30000 } } },
  { id: 'stalled', label: '3 同期が進まない', auto: true, skewAfter: min(10), status: { phase: 'connected', accountName: 'サンプル太郎', metrics: { startedAt: -min(10) } } },
  { id: 'mismatch', label: '3 別アカウント', auto: true, status: { phase: 'identity_mismatch', errorCode: 'ACCOUNT_MISMATCH' } },
  { id: 'revoked', label: '3 接続が無効', auto: true, status: { phase: 'connection_revoked', errorCode: 'HTTP_401' } },
  { id: 'error', label: '3 接続エラー', auto: true, status: { phase: 'connection_error', errorCode: 'HARNESS_UNAVAILABLE' } },
  { id: 'server', label: '3 サーバー障害', auto: true, status: { phase: 'auth_required' }, failStart: 503 },
  { id: 'done', label: '4 完了', auto: true, status: { phase: 'connected', accountName: 'サンプル太郎', roomCount: 0, metrics: { lastSuccessAt: 1, startedAt: -min(5) } } },
  { id: 'multi', label: '5 一覧（3アカウント）', conns: [conn('c1', 'LINEアカウント 1', 'サンプル太郎', OK_STATUS), conn('c2', 'LINEアカウント 2', 'サンプル花子', { phase: 'stopped' }), conn('c3', 'LINEアカウント 3', 'サンプル次郎', { phase: 'auth_required', errorCode: 'LOGGED_OUT' })], limit: 5 },
  { id: 'add-second', label: '5 2件目を追加（通し）', conns: [conn('c1', 'LINEアカウント 1', 'サンプル太郎', OK_STATUS)], limit: 5, newAccount: 'サンプル花子' },
  { id: 'reconnect-stopped', label: '5 停止中→再接続→同期再開', conns: [conn('c1', 'LINEアカウント 1', 'サンプル太郎', { phase: 'stopped' })], limit: 5 },
  { id: 'reconnect-stalled', label: '5 同期停止→同期を再開', conns: [conn('c1', 'LINEアカウント 1', 'サンプル太郎', { phase: 'connected', errorCode: 'PERSONAL_SYNC_UNAVAILABLE', metrics: { startedAt: -min(10) } })], limit: 5 },
  { id: 'limit', label: '5 上限に達している', conns: [1, 2, 3, 4, 5].map(n => conn('c' + n, 'LINEアカウント ' + n, 'サンプル' + n, OK_STATUS)), limit: 5 },
  { id: 'limit-server', label: '5 追加がサーバーで拒否', conns: [conn('c1', 'LINEアカウント 1', 'サンプル太郎', OK_STATUS), conn('c2', 'LINEアカウント 2', 'サンプル花子', OK_STATUS)], serverLimit: 2 },
];

function mockFetch(sc, t0) {
  let accepted = sc.accepted ?? true; let created = 0;
  const conns = (sc.conns ?? (sc.journey ? [] : [conn('c1', 'LINEアカウント 1', 'サンプル太郎', sc.status)])).map(c => ({ ...c }));
  const json = (status, body) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  const ok = data => json(200, { success: true, data });
  const find = path => conns.find(c => path.includes('/connectors/' + c.id + '/'));
  const status = c => {
    const now = Date.now();
    if (c.loginAt && !sc.auto) { // after a (re)login the account walks QR → PIN → first sync → synced
      const e = now - c.loginAt;
      if (e < 2000) return { phase: 'authenticating' };
      if (e < 9000) return { phase: 'awaiting_qr', qrImage: DEMO_QR, expiresAt: c.loginAt + 95000 };
      if (e < 16000) return { phase: 'awaiting_pin', pin: '4821', expiresAt: c.loginAt + 95000 };
      if (e < 21000) return { phase: 'connected', accountName: c.account, metrics: { startedAt: c.loginAt + 16000 } };
      return { phase: 'connected', accountName: c.account, roomCount: 0, metrics: { startedAt: c.loginAt + 16000, lastSuccessAt: now } };
    }
    const s = { ...c.base, ...(c.base?.phase === 'connected' ? { accountName: c.account } : {}) }; if (s.metrics?.startedAt <= 0) s.metrics = { ...s.metrics, startedAt: now + s.metrics.startedAt };
    if (s.metrics?.lastSuccessAt) s.metrics = { ...s.metrics, lastSuccessAt: now - 1000 };
    if (s.expiresIn) s.expiresAt = now + s.expiresIn; delete s.expiresIn; return s;
  };
  return async (path, init = {}) => {
    const method = init.method || 'GET'; await new Promise(r => setTimeout(r, 120));
    if (sc.deny) return json(401, { success: false, error: 'Unauthorized' });
    if (path === '/api/personal-line/notice') return ok({ ...NOTICE, accepted });
    if (path === '/api/personal-line/consent') { accepted = true; return ok({ accepted: true }); }
    if (path === '/api/openchat/hosting') return ok({ managedAvailable: true, ...(sc.limit ? { maxConnections: sc.limit } : {}), ...sc.hosting });
    if (path === '/api/openchat/connectors') return ok(conns.map(c => ({ id: c.id, name: c.name, mode: 'managed', enabled: 1, account_name: c.account })));
    if (path === '/api/openchat/managed/connectors' && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      if (body.additional && !/^[0-9a-f-]{36}$/.test(body.requestKey || '')) return json(400, { success: false });
      const again = body.additional && conns.find(c => c.id === body.requestKey); if (again) return ok({ id: again.id });
      if (sc.serverLimit && conns.length >= sc.serverLimit) return json(409, { success: false, code: 'connection_limit', limit: sc.serverLimit, count: conns.length });
      if (!body.additional && conns.length) return ok({ id: conns[0].id }); // the old single-account behaviour
      const id = body.additional ? body.requestKey : 'c' + (++created + conns.length); conns.push(conn(id, body.name, sc.newAccount ?? 'サンプル花子', null)); return ok({ id });
    }
    const c = find(path); if (!c) return json(404, { success: false });
    if (path.endsWith('/start')) return sc.failStart ? json(sc.failStart, { success: false }) : ok({ phase: 'booting' });
    if (path.endsWith('/login')) { c.loginAt = Date.now(); return ok({ phase: 'authenticating' }); }
    if (path.endsWith('/status')) return !c.loginAt && !c.base ? json(500, { success: false }) : ok(status(c));
    return json(404, { success: false });
  };
}

let current; let skew = 0;
function select(id) {
  const sc = SCENARIOS.find(s => s.id === id);
  current?.destroy();
  document.querySelectorAll('#scenarios button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.id === id)));
  location.hash = id;
  const root = document.getElementById('app');
  skew = 0;
  const mounted = current = mountWizard(root, { fetcher: mockFetch(sc), now: () => Date.now() + skew, initialKey: '' });
  const feed = async text => { await mounted.flow.enterKey(text); if (current !== mounted) return; if (sc.auto) { if (mounted.flow.state.connections.length) await mounted.flow.reconnect(mounted.flow.state.connections[0].id); else await mounted.flow.begin({ noticeChecked: true, startChecked: true }); }
    if (current === mounted && sc.skewAfter) { skew = sc.skewAfter; await mounted.flow.poll(); } }; // skewAfter fast-forwards the page clock to show a stalled first sync
  if (sc.keyText) feed(sc.keyText);
  else if (!sc.noKey && id !== 'journey') feed(KEY);
  else if (id === 'journey') root.querySelector('#key').placeholder = 'デモ：32文字以上なら何を貼っても進みます';
  window.__demo = { id, flow: mounted.flow, key: KEY };
}
const bar = document.getElementById('scenarios');
for (const sc of SCENARIOS) { const b = document.createElement('button'); b.textContent = sc.label; b.dataset.id = sc.id; b.setAttribute('aria-pressed', 'false'); b.addEventListener('click', () => select(sc.id)); bar.append(b); }
select(SCENARIOS.some(s => s.id === location.hash.slice(1)) ? location.hash.slice(1) : 'journey');
