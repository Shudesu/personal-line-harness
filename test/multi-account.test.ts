import { describe, expect, test } from 'vitest';
// @ts-expect-error plain browser ES module, no type declarations
import * as flowModule from '../apps/worker/public/connect-flow.js';
const { createFlow, summarizeConnection, explainApiError, FIRST_SYNC_GRACE_MS } = flowModule as any;
const KEY = 'ab12'.repeat(16);
type Conn = { id: string; name: string; account: string; status: Record<string, unknown> | null; enabled?: number };

/** Fake API with several saved connections. Each connection has its own status; /login moves it to a QR. */
function server(opts: { accepted?: boolean; conns?: Conn[]; limit?: number; serverLimit?: number; failStart?: number; hostingLimit?: boolean } = {}) {
  const log: string[] = []; const conns = (opts.conns ?? []).map(c => ({ ...c })); let accepted = opts.accepted ?? true;
  const fetcher = async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'; log.push(method + ' ' + path);
    const respond = (data: unknown, status = 200) => new Response(JSON.stringify(status === 200 ? { success: true, data } : data), { status });
    if (path === '/api/personal-line/notice') return respond({ version: 'v1', title: 't', sections: [], acknowledgement: 'a', accepted });
    if (path === '/api/personal-line/consent') { accepted = true; return respond({ accepted: true }); }
    if (path === '/api/openchat/hosting') return respond({ managedAvailable: true, ...(opts.hostingLimit === false ? {} : { maxConnections: opts.limit ?? 5 }) });
    if (path === '/api/openchat/connectors') return respond(conns.map(c => ({ id: c.id, name: c.name, mode: 'managed', enabled: c.enabled ?? 1, account_name: c.account })));
    if (path === '/api/openchat/managed/connectors' && method === 'POST') {
      const body = JSON.parse(String(init.body)); log.push('BODY ' + JSON.stringify(body));
      if (body.additional) {
        const again = conns.find(c => c.id === body.requestKey); if (again) return respond({ id: again.id });
        if (opts.serverLimit && conns.length >= opts.serverLimit) return respond({ success: false, code: 'connection_limit', limit: opts.serverLimit, count: conns.length }, 409);
        conns.push({ id: body.requestKey, name: body.name, account: '', status: null }); return respond({ id: body.requestKey });
      }
      return respond({ id: conns[0]?.id ?? 'c1' });
    }
    const m = path.match(/^\/api\/openchat\/managed\/connectors\/([^/]+)\/(status|start|login)$/); const c = m && conns.find(x => x.id === m[1]);
    if (!c) return respond({ success: false }, 404);
    if (m![2] === 'status') return c.status ? respond(c.status) : respond({ success: false }, 500);
    if (m![2] === 'start') return opts.failStart ? respond({ success: false }, opts.failStart) : (c.status ??= { phase: 'auth_required' }, respond({ phase: 'booting' }));
    c.status = { phase: 'awaiting_qr', qrImage: 'SECRET_QR', expiresAt: 9e9 }; return respond(c.status);
  };
  return { fetcher, log, conns };
}
const ok = { phase: 'connected', metrics: { lastSuccessAt: 1 } };
const mk = (id: string, status: Record<string, unknown> | null, account = id.toUpperCase()): Conn => ({ id, name: 'n' + id, account, status });
const flow = (s: ReturnType<typeof server>, uuids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']) => { let i = 0; return createFlow({ fetcher: s.fetcher, now: () => 1_000_000, uuid: () => uuids[Math.min(i++, uuids.length - 1)] }); };
const posts = (s: ReturnType<typeof server>) => s.log.filter(l => l.startsWith('POST'));

describe('connection list: every saved connection is visible with its own state and one next action', () => {
  test('two or more connections → list, each with its own status and button', async () => {
    const s = server({ conns: [mk('a', ok), mk('b', { phase: 'stopped' }), mk('c', { phase: 'auth_required', errorCode: 'LOGGED_OUT' })] }); const f = flow(s);
    await f.enterKey(KEY); const v = f.view();
    expect(v.step).toBe('list'); expect(v.stepper).toEqual([]); expect(v.connections.map((c: any) => c.summary.cta.id)).toEqual(['open', 'reconnect', 'reconnect']);
    expect(v.connections.map((c: any) => c.summary.label)).toEqual(['接続中', '停止中', '認証が切れています']); expect(v.connections[0].accountName).toBe('A');
    expect(posts(s)).toEqual([]); // looking at the list changes nothing
  });
  test('no saved connection → the first-time confirm step, as before', async () => { const f = flow(server()); await f.enterKey(KEY); expect(f.view().step).toBe('confirm'); expect(f.view().adding).toBe(false); });
  test('revoked (disabled) connections are not listed', async () => {
    const s = server({ conns: [mk('a', ok), { ...mk('b', ok), enabled: 0 }] }); const f = flow(s); await f.enterKey(KEY); expect(f.view().connections.map((c: any) => c.id)).toEqual(['a']);
  });
  test('one connection whose status cannot be read does not hide the others', async () => {
    const s = server({ conns: [mk('a', ok), mk('b', null)] }); const f = flow(s); await f.enterKey(KEY);
    expect(f.view().connections.map((c: any) => c.summary.label)).toEqual(['接続中', '状態を確認できません']); expect(f.view().connections[1].summary.cta.id).toBe('reconnect');
  });
  test('the list never carries QR or PIN data', async () => {
    const s = server({ conns: [mk('a', { phase: 'awaiting_qr', qrImage: 'SECRET_QR' }), mk('b', { phase: 'awaiting_pin', pin: '9999' })] }); const f = flow(s); await f.enterKey(KEY);
    expect(JSON.stringify(f.view())).not.toMatch(/SECRET_QR|9999/); expect(f.view().connections.map((c: any) => c.summary.cta.id)).toEqual(['open', 'open']);
  });
  test('the list refreshes itself while anything is in progress, and goes quiet when everything is settled', async () => {
    const f = flow(server({ conns: [mk('a', { phase: 'awaiting_qr' })] })); await f.enterKey(KEY); expect(f.view().polling).toBe(true); expect(f.view().pollMs).toBe(5000);
    const g = flow(server({ conns: [mk('a', ok), mk('b', { phase: 'stopped' })] })); await g.enterKey(KEY); expect(g.view().polling).toBe(false);
  });
});

describe('summarizeConnection: one reason and one button for every way a connection can be unhealthy', () => {
  const now = 2_000_000;
  test.each([
    [{ phase: 'stopped' }, '停止中', 'reconnect'], [{ phase: 'auth_required' }, '認証が切れています', 'reconnect'], [{ phase: 'expired' }, 'QRの期限が切れました', 'reconnect'],
    [{ phase: 'identity_mismatch', errorCode: 'ACCOUNT_MISMATCH' }, '別のLINEアカウントで認証されました', 'reconnect'], [{ phase: 'connection_revoked', errorCode: 'HTTP_401' }, '接続が無効になりました', 'reconnect'],
    [{ phase: 'connection_error', errorCode: 'HARNESS_UNAVAILABLE' }, 'エラー（自動で再試行中）', 'reconnect'], [{ phase: 'awaiting_qr' }, 'LINEでの認証待ち', 'open'], [{ phase: 'awaiting_pin' }, 'LINEでの認証待ち', 'open'],
    [{ phase: 'booting' }, '準備中', 'open'], [{ phase: 'something_new' }, '状態を確認できません', 'reconnect'], [null, '状態を確認できません', 'reconnect'],
    [{ phase: 'connected', metrics: { lastSuccessAt: 1 } }, '接続中', 'open'], [{ phase: 'connected', metrics: {} }, '最初の同期を待っています', 'open'],
  ])('%j → %s / %s', (status, label, cta) => { const r = summarizeConnection(status, { now, connectedSince: now }); expect(r.label).toBe(label); expect(r.cta.id).toBe(cta); expect(r.reason).toMatch(/[ぁ-ん]/); });
  test('a stalled first sync offers to resume the sync (and says the login itself is fine)', () => {
    const r = summarizeConnection({ phase: 'connected', metrics: {}, errorCode: 'PERSONAL_SYNC_UNAVAILABLE' }, { now: now + FIRST_SYNC_GRACE_MS, connectedSince: now });
    expect(r).toMatchObject({ label: '同期が止まっています', cta: { id: 'reconnect', label: '同期を再開する' } }); expect(r.reason).toMatch(/認証は有効/);
  });
  test('a sync error right after login is shown as stalled at once, not after the wait', () => {
    expect(summarizeConnection({ phase: 'connected', metrics: {}, errorCode: 'PERSONAL_SYNC_UNAVAILABLE' }, { now, connectedSince: now })).toMatchObject({ label: '同期が止まっています', cta: { id: 'reconnect' } });
  });
  test('every unhealthy state tells the owner that saved conversations are kept', () => {
    for (const phase of ['stopped', 'auth_required', 'connection_revoked']) expect(summarizeConnection({ phase }, { now }).reason).toMatch(/消えません/);
  });
});

describe('reconnect: same connection, no new account, saved data untouched', () => {
  test('stopped → reconnect → start then QR on the SAME connection (no create, no delete)', async () => {
    const s = server({ conns: [mk('a', ok), mk('b', { phase: 'stopped' })] }); const f = flow(s); await f.enterKey(KEY);
    await f.reconnect('b');
    expect(posts(s)).toEqual(['POST /api/openchat/managed/connectors/b/start', 'POST /api/openchat/managed/connectors/b/login']);
    expect(f.view()).toMatchObject({ step: 'scan', phase: { qr: true } }); expect(s.log.some(l => l.startsWith('DELETE'))).toBe(false); expect(s.log.some(l => /connectors\/a\//.test(l) && l.startsWith('POST'))).toBe(false);
    expect(JSON.stringify(f.view())).not.toContain('SECRET_QR');
  });
  test('after the QR login the owner can go back to the list and see the other accounts unchanged', async () => {
    const s = server({ conns: [mk('a', ok), mk('b', { phase: 'stopped' })] }); const f = flow(s); await f.enterKey(KEY); await f.reconnect('b'); await f.backToList();
    expect(f.view().step).toBe('list'); expect(f.view().connections.map((c: any) => c.id)).toEqual(['a', 'b']); expect(f.view().connections[1].summary.label).toBe('LINEでの認証待ち');
  });
  test('stalled sync: resume sync restarts the connection without asking for a QR', async () => {
    const s = server({ conns: [mk('a', { phase: 'connected', metrics: {}, errorCode: 'PERSONAL_SYNC_UNAVAILABLE' })] }); const f = flow(s); await f.enterKey(KEY);
    await f.reconnect('a', { force: true }); expect(posts(s)).toEqual(['POST /api/openchat/managed/connectors/a/start']); expect(f.view().step).toBe('scan');
  });
  test('without force, a healthy connection is not restarted', async () => {
    const s = server({ conns: [mk('a', ok)] }); const f = flow(s); await f.enterKey(KEY); await f.reconnect('a'); expect(posts(s)).toEqual([]);
  });
  test('not yet confirmed notice → reconnect first asks for confirmation, sends nothing', async () => {
    const s = server({ accepted: false, conns: [mk('a', { phase: 'stopped' })] }); const f = flow(s); await f.enterKey(KEY); await f.reconnect('a');
    expect(f.view().step).toBe('confirm'); expect(posts(s)).toEqual([]);
    await f.begin({ noticeChecked: true, startChecked: true }); expect(posts(s)).toEqual(['POST /api/personal-line/consent', 'POST /api/openchat/managed/connectors/a/start', 'POST /api/openchat/managed/connectors/a/login']);
  });
  test('an unknown connection id is ignored', async () => { const s = server({ conns: [mk('a', ok)] }); const f = flow(s); await f.enterKey(KEY); await f.reconnect('zzz'); await f.open('zzz'); expect(posts(s)).toEqual([]); expect(f.view().step).toBe('list'); });
  test('start fails (503): the list stays, the message is shown, nothing is half-done', async () => {
    const s = server({ conns: [mk('a', { phase: 'stopped' })], failStart: 503 }); const f = flow(s); await f.enterKey(KEY); await f.reconnect('a');
    expect(f.view()).toMatchObject({ step: 'list', busy: false, error: expect.stringMatching(/一時的/) });
  });
});

describe('add another account', () => {
  test('list → add → confirm (one checkbox) → creates with a one-time key → QR → done → back to list shows both', async () => {
    const s = server({ conns: [mk('a', ok)] }); const f = flow(s); await f.enterKey(KEY);
    f.addAccount(); expect(f.view()).toMatchObject({ step: 'confirm', adding: true, addName: 'LINEアカウント 2', accepted: true });
    await f.begin({ startChecked: true });
    expect(posts(s)).toEqual(['POST /api/openchat/managed/connectors', 'POST /api/openchat/managed/connectors/00000000-0000-4000-8000-000000000001/start', 'POST /api/openchat/managed/connectors/00000000-0000-4000-8000-000000000001/login']);
    expect(s.log).toContain('BODY ' + JSON.stringify({ name: 'LINEアカウント 2', additional: true, requestKey: '00000000-0000-4000-8000-000000000001' }));
    expect(f.view()).toMatchObject({ step: 'scan', phase: { qr: true }, adding: false });
    await f.backToList(); expect(f.view().connections.map((c: any) => c.id)).toEqual(['a', '00000000-0000-4000-8000-000000000001']);
  });
  test('the first account stays untouched while a second is added', async () => {
    const s = server({ conns: [mk('a', ok)] }); const f = flow(s); await f.enterKey(KEY); f.addAccount(); await f.begin({ startChecked: true });
    expect(s.log.some(l => /connectors\/a\//.test(l) && l.startsWith('POST'))).toBe(false); expect(s.conns[0].status).toEqual(ok);
  });
  test('nothing is created until the owner confirms; going back cancels cleanly', async () => {
    const s = server({ conns: [mk('a', ok)] }); const f = flow(s); await f.enterKey(KEY); f.addAccount(); expect(posts(s)).toEqual([]);
    await f.backToList(); expect(f.view()).toMatchObject({ step: 'list', adding: false }); expect(posts(s)).toEqual([]);
  });
  test('without the checkbox nothing is sent', async () => { const s = server({ conns: [mk('a', ok)] }); const f = flow(s); await f.enterKey(KEY); f.addAccount(); await f.begin({}); expect(posts(s)).toEqual([]); expect(f.view().error).toMatch(/チェック/); });
  test('a failed start after creation retries the SAME new connection (no third account)', async () => {
    const s = server({ conns: [mk('a', ok)], failStart: 503 }); const f = flow(s); await f.enterKey(KEY); f.addAccount(); await f.begin({ startChecked: true });
    expect(f.view().error).toMatch(/一時的/); expect(s.conns.length).toBe(2);
    await f.begin({ startChecked: true }); expect(s.conns.length).toBe(2); expect(posts(s).filter(l => l === 'POST /api/openchat/managed/connectors')).toHaveLength(1);
  });
  test('at the limit the add button explains why, sends nothing, and shows the limit', async () => {
    const s = server({ limit: 2, conns: [mk('a', ok), mk('b', ok)] }); const f = flow(s); await f.enterKey(KEY);
    expect(f.view()).toMatchObject({ atLimit: true, limit: 2 }); f.addAccount();
    expect(f.view()).toMatchObject({ step: 'list', error: expect.stringMatching(/2件まで/) }); expect(posts(s)).toEqual([]);
  });
  test('the server refusing at the limit (a stale list, another tab) is explained and the list is reloaded', async () => {
    const s = server({ hostingLimit: false, serverLimit: 1, conns: [mk('a', ok)] }); const f = flow(s); await f.enterKey(KEY);
    expect(f.view().atLimit).toBe(false); f.addAccount(); await f.begin({ startChecked: true });
    expect(f.view()).toMatchObject({ step: 'list', adding: false, error: expect.stringMatching(/上限/) }); expect(f.view().connections).toHaveLength(1);
  });
  test('"request already used" gets a fresh key so the next click works', async () => {
    const f = createFlow({ now: () => 1, uuid: (() => { let n = 0; return () => `00000000-0000-4000-8000-00000000000${++n}`; })(), fetcher: async (p: string, i: RequestInit = {}) => {
      if (p === '/api/openchat/managed/connectors' && i.method === 'POST') return new Response(JSON.stringify({ success: false, code: 'request_reused' }), { status: 409 });
      return server({ conns: [mk('a', ok)] }).fetcher(p, i); } });
    await f.enterKey(KEY); f.addAccount(); const first = f.state.addKey; await f.begin({ startChecked: true }); expect(f.state.addKey).not.toBe(first); expect(f.view().error).toMatch(/もう一度/);
  });
  test('after a first-ever connection completes, the list offers a second account', async () => {
    const s = server(); const f = flow(s); await f.enterKey(KEY); expect(f.view().step).toBe('confirm'); expect(f.view().adding).toBe(false);
  });
  test('reset forgets the list and the add state', async () => { const s = server({ conns: [mk('a', ok)] }); const f = flow(s); await f.enterKey(KEY); f.addAccount(); f.reset(); expect(f.view()).toMatchObject({ step: 'key', connections: [], adding: false }); });
});

describe('review fixes', () => {
  test('opening an in-progress login shows its QR screen, not the list', async () => {
    const s = server({ conns: [mk('a', { phase: 'awaiting_qr', qrImage: 'SECRET_QR', expiresAt: 9e9 })] }); const f = flow(s); await f.enterKey(KEY); await f.open('a');
    expect(f.view()).toMatchObject({ step: 'scan', phase: { qr: true } }); expect(JSON.stringify(f.view())).not.toContain('SECRET_QR');
  });
  test('each add asks for the start confirmation afresh (noticeRev advances), a retry of the same add does not', async () => {
    const s = server({ conns: [mk('a', ok)], failStart: 503 }); const f = flow(s); await f.enterKey(KEY); const r0 = f.view().noticeRev; f.addAccount(); const r1 = f.view().noticeRev; expect(r1).toBeGreaterThan(r0);
    await f.begin({ startChecked: true }); expect(f.view().noticeRev).toBe(r1); await f.backToList(); f.addAccount(); expect(f.view().noticeRev).toBeGreaterThan(r1);
  });
  test('"resume sync" survives the notice confirmation: start is still sent for a connected-but-stalled session', async () => {
    const s = server({ accepted: false, conns: [mk('a', { phase: 'connected', metrics: {}, errorCode: 'PERSONAL_SYNC_UNAVAILABLE' })] }); const f = flow(s); await f.enterKey(KEY);
    await f.reconnect('a', { force: true }); expect(f.view().step).toBe('confirm'); await f.begin({ noticeChecked: true, startChecked: true });
    expect(posts(s)).toEqual(['POST /api/personal-line/consent', 'POST /api/openchat/managed/connectors/a/start']);
  });
  test('a sync error on a connection that synced before is shown as stalled (the old success does not hide it)', () => {
    expect(summarizeConnection({ phase: 'connected', metrics: { lastSuccessAt: 5 }, errorCode: 'PERSONAL_SYNC_UNAVAILABLE' }, { now: 9, connectedSince: 1 })).toMatchObject({ label: '同期が止まっています', cta: { id: 'reconnect' } });
  });
  test('recoverable errors keep being watched, slowly; settled states do not', async () => {
    const f = flow(server({ conns: [mk('a', { phase: 'connection_error', errorCode: 'HARNESS_UNAVAILABLE' })] })); await f.enterKey(KEY); expect(f.view()).toMatchObject({ polling: true, pollMs: 15000 });
    const g = flow(server({ conns: [mk('a', { phase: 'stopped' }), mk('b', { phase: 'auth_required' })] })); await g.enterKey(KEY); expect(g.view().polling).toBe(false);
    const h = flow(server({ conns: [mk('a', { phase: 'connection_error' }), mk('b', { phase: 'awaiting_pin' })] })); await h.enterKey(KEY); expect(h.view().pollMs).toBe(5000);
  });
});

describe('explainApiError for the new answers', () => {
  test.each([['connection_limit', /上限/], ['request_reused', /もう一度/], ['migration_required', /migrations\/0005/]])('%s', (code, pattern) => { expect(explainApiError({ status: 409, code }).message).toMatch(pattern); });
});
