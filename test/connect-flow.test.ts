import { describe, expect, test } from 'vitest';
// @ts-expect-error plain browser ES module, no type declarations
import * as flowModule from '../apps/worker/public/connect-flow.js';
import app from '../apps/worker/src/index.js';

const { normalizeKey, explainApiError, describePhase, syncState, createFlow, FIRST_SYNC_GRACE_MS, AI_PROMPT, errorHint } = flowModule as any;
const KEY = 'ab12'.repeat(16);

describe('normalizeKey: validates a pasted key on the spot and says what is wrong', () => {
  test('accepts a clean 64-char key and strips Bearer, quotes, trailing comma', () => {
    for (const raw of [KEY, `  ${KEY}\n`, `Bearer ${KEY}`, `"${KEY}",`, `"ADMIN_API_KEY": "${KEY}",`, `{\n  "ADMIN_API_KEY": "${KEY}",\n  "OPENCHAT_MANAGED_SECRET": "zzzz"\n}`]) {
      expect(normalizeKey(raw)).toEqual({ key: KEY, issue: null });
    }
  });
  test.each([
    ['', 'empty'], ['   ', 'empty'], ['abc def'.padEnd(40, 'x'), 'whitespace'], ['https://example.com/key', 'url'],
    ['あ'.repeat(40), 'non_ascii'], ['ａｂｃ'.repeat(12), 'non_ascii'], ['short', 'short'], ['a'.repeat(31), 'short'],
  ])('rejects %j as %s with a Japanese message', (raw, code) => {
    const r = normalizeKey(raw); expect(r.key).toBe(''); expect(r.issue.code).toBe(code); expect(r.issue.message).toMatch(/[ぁ-ん]/);
  });
  test('the issue message never echoes the secret', () => { expect(JSON.stringify(normalizeKey('Zq9' + 'x'.repeat(10)))).not.toContain('Zq9xxx'); });
});

describe('explainApiError', () => {
  test.each([
    [{ status: 401 }, /管理キーが違います/], [{ status: 403 }, /別のサイト/], [{ status: 409 }, /QR接続がまだ有効/],
    [{ status: 409, code: 'personal_line_notice_required' }, /注意事項/], [{ status: 429 }, /待って/], [{ status: 503 }, /一時的/],
    [{ kind: 'timeout' }, /応答がありません/], [{ kind: 'network' }, /接続できません/], [{ status: 418 }, /HTTP 418/],
  ])('%j', (input, pattern) => { expect(explainApiError(input).message).toMatch(pattern); });
  test('only 401 marks the key as the problem', () => { expect(explainApiError({ status: 401 }).keyProblem).toBe(true); expect(explainApiError({ status: 503 }).keyProblem).toBeUndefined(); });
});

describe('describePhase covers every phase the connector can report', () => {
  const now = 1_000_000;
  const phases = ['booting', 'restoring', 'authenticating', 'awaiting_qr', 'awaiting_pin', 'expired', 'auth_required', 'identity_mismatch', 'connection_revoked', 'connection_error', 'stopped', 'connected', 'something_new'];
  test.each(phases)('%s gives a title, a body and a defined step', phase => {
    const d = describePhase({ phase, metrics: { lastSuccessAt: 1 } }, { now });
    expect(d.title).toBeTruthy(); expect(d.body).toBeTruthy(); expect(['scan', 'done']).toContain(d.step);
  });
  test('terminal failures always offer exactly one way forward', () => {
    for (const phase of ['expired', 'auth_required', 'identity_mismatch', 'connection_revoked', 'stopped']) expect(describePhase({ phase }, { now }).action?.id).toBe('retry');
  });
  test('QR and PIN phases request the right visuals and report the countdown', () => {
    expect(describePhase({ phase: 'awaiting_qr', expiresAt: now + 42_500 }, { now })).toMatchObject({ qr: true, countdown: 43 });
    expect(describePhase({ phase: 'awaiting_pin', expiresAt: now - 5 }, { now })).toMatchObject({ pin: true, countdown: 0 });
  });
  test('error codes become advice; unknown codes stay silent', () => {
    expect(describePhase({ phase: 'identity_mismatch', errorCode: 'ACCOUNT_MISMATCH' }, { now }).body).toMatch(/別のLINEアカウント/);
    expect(errorHint('NOPE')).toBe(''); expect(errorHint('HTTP_401')).toMatch(/拒否/);
  });
  test('login success is not completion: first sync is awaited, then flagged as stalled without blaming the token', () => {
    const connected = { phase: 'connected', metrics: {} };
    expect(syncState(connected, now, now + 1000)).toBe('syncing');
    expect(syncState(connected, now, now + FIRST_SYNC_GRACE_MS)).toBe('stalled');
    expect(syncState({ ...connected, metrics: { lastSuccessAt: 5 } }, now, now + 9e9)).toBe('synced');
    const stalled = describePhase(connected, { now: now + FIRST_SYNC_GRACE_MS, connectedSince: now });
    expect(stalled).toMatchObject({ step: 'scan', tone: 'warn' }); expect(stalled.body).toMatch(/失効とは限りません/);
    expect(describePhase({ phase: 'connected', metrics: { lastSuccessAt: 5 } }, { now }).step).toBe('done');
  });
});

type Reply = { status?: number; body?: unknown };
function server(opts: { accepted?: boolean; rows?: unknown[]; statuses?: Array<Record<string, unknown>>; fail?: Record<string, Reply>; hosting?: unknown } = {}) {
  const log: string[] = []; let accepted = opts.accepted ?? false; let rows = opts.rows ?? []; const statuses = [...(opts.statuses ?? [{ phase: 'auth_required' }, { phase: 'auth_required' }, { phase: 'awaiting_qr' }])];
  const fetcher = async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'; log.push(method + ' ' + path);
    const respond = (data: unknown, status = 200) => new Response(JSON.stringify(status === 200 ? { success: true, data } : data), { status });
    const forced = opts.fail?.[method + ' ' + path]; if (forced) return respond(forced.body ?? { success: false }, forced.status ?? 500);
    if ((init.headers as Record<string, string>).Authorization !== 'Bearer ' + KEY) return respond({ success: false }, 401);
    if (path === '/api/personal-line/notice') return respond({ version: 'v1', title: 't', sections: [], acknowledgement: 'a', accepted });
    if (path === '/api/personal-line/consent') { accepted = true; return respond({ accepted: true }); }
    if (path === '/api/openchat/hosting') return respond(opts.hosting ?? { managedAvailable: true });
    if (path === '/api/openchat/connectors') return respond(rows);
    if (path === '/api/openchat/managed/connectors') { rows = [{ id: 'c1', mode: 'managed', enabled: 1 }]; return respond({ id: 'c1' }); }
    if (path.endsWith('/status')) return statuses.length > 1 ? respond(statuses.shift()) : respond(statuses[0]);
    return respond({ phase: 'authenticating' });
  };
  return { fetcher, log };
}
const flowOf = (s: ReturnType<typeof server>, now = () => 1_000_000) => createFlow({ fetcher: s.fetcher, now });

describe('createFlow end to end against a fake API', () => {
  test('first-time owner: paste key → one confirm → QR, with the minimum calls in the right order', async () => {
    const s = server({ statuses: [{ phase: 'auth_required' }, { phase: 'auth_required' }, { phase: 'awaiting_qr', qrImage: 'x' }] }); const f = flowOf(s);
    await f.enterKey(KEY); expect(f.view().step).toBe('confirm'); expect(f.view().accepted).toBe(false);
    await f.begin({ noticeChecked: true, startChecked: true });
    expect(f.view()).toMatchObject({ step: 'scan', error: null, phase: { qr: true } });
    expect(s.log.filter(l => l.startsWith('POST'))).toEqual(['POST /api/personal-line/consent', 'POST /api/openchat/managed/connectors', 'POST /api/openchat/managed/connectors/c1/start', 'POST /api/openchat/managed/connectors/c1/login']);
  });
  test('without both checkboxes nothing is sent that changes state', async () => {
    const s = server(); const f = flowOf(s); await f.enterKey(KEY); const before = s.log.length;
    await f.begin({ noticeChecked: false, startChecked: true }); expect(f.view().error).toMatch(/注意事項/);
    await f.begin({ noticeChecked: true, startChecked: false }); expect(f.view().error).toMatch(/チェック/);
    expect(s.log.length).toBe(before);
  });
  test('returning owner who already confirmed does not tick the notice again', async () => {
    const s = server({ accepted: true, rows: [{ id: 'c1', mode: 'managed', enabled: 1 }], statuses: [{ phase: 'auth_required' }, { phase: 'awaiting_qr' }] }); const f = flowOf(s);
    await f.enterKey(KEY); expect(f.view().accepted).toBe(true); expect(f.view().step).toBe('list');
    await f.reconnect('c1'); expect(f.view().step).toBe('scan');
    expect(s.log).not.toContain('POST /api/personal-line/consent'); expect(s.log).not.toContain('POST /api/openchat/managed/connectors');
  });
  test('already connected: shows the list as healthy, opens to done, and never asks for QR', async () => {
    const s = server({ accepted: true, rows: [{ id: 'c1', mode: 'managed', enabled: 1 }], statuses: [{ phase: 'connected', accountName: 'A', metrics: { lastSuccessAt: 1 } }] }); const f = flowOf(s);
    await f.enterKey(KEY); expect(f.view().step).toBe('list'); expect(f.view().connections[0].summary).toMatchObject({ tone: 'success', cta: { id: 'open' } });
    await f.open('c1'); expect(f.view().step).toBe('done'); expect(f.view().prompt).toBe(AI_PROMPT);
    expect(s.log.some(l => l.endsWith('/login'))).toBe(false);
  });
  test('wrong key: stays on step 1 with a Japanese reason and forgets the key', async () => {
    const f = flowOf(server()); await f.enterKey('z'.repeat(64));
    expect(f.view()).toMatchObject({ step: 'key', keyIssue: { code: 'unauthorized' } }); expect(f.state.key).toBe('');
  });
  test('malformed key is rejected locally with zero requests', async () => {
    const s = server(); const f = flowOf(s); await f.enterKey('too short'); expect(s.log).toEqual([]); expect(f.view().keyIssue.code).toBe('whitespace');
  });
  test('QR/login failure shows an actionable message and stays retryable', async () => {
    const s = server({ fail: { 'POST /api/openchat/managed/connectors/c1/login': { status: 503 } } }); const f = flowOf(s);
    await f.enterKey(KEY); await f.begin({ noticeChecked: true, startChecked: true });
    expect(f.view().error).toMatch(/一時的/); expect(f.view().busy).toBe(false); expect(f.view().step).not.toBe('done');
  });
  test('notice-required answer from the server sends the owner back to the confirm step', async () => {
    const s = server({ accepted: true, rows: [{ id: 'c1', mode: 'managed', enabled: 1 }], statuses: [{ phase: 'auth_required' }], fail: { 'POST /api/openchat/managed/connectors/c1/start': { status: 409, body: { success: false, code: 'personal_line_notice_required' } } } });
    const f = flowOf(s); await f.enterKey(KEY); await f.reconnect('c1');
    expect(f.view()).toMatchObject({ step: 'confirm' });
  });
  test('self-host without a managed service is reported up front', async () => {
    const f = flowOf(server({ hosting: { managedAvailable: false } })); await f.enterKey(KEY); expect(f.view().managedUnavailable).toBe(true);
  });
  test('polling walks QR → PIN → connected(first sync) → done and keeps QR/PIN out of the view model', async () => {
    let t = 1_000_000; const s = server({ statuses: [{ phase: 'auth_required' }, { phase: 'awaiting_qr', qrImage: 'SECRET_QR' }, { phase: 'awaiting_pin', pin: '1234' }, { phase: 'connected', metrics: {} }, { phase: 'connected', metrics: { lastSuccessAt: 9 } }] });
    const f = flowOf(s, () => t); await f.enterKey(KEY); await f.begin({ noticeChecked: true, startChecked: true });
    expect(f.view().phase.qr).toBe(true); await f.poll(); expect(f.view().phase.pin).toBe(true);
    await f.poll(); expect(f.view().phase.title).toMatch(/最初の同期/); expect(f.view().step).toBe('scan');
    await f.poll(); expect(f.view().step).toBe('done'); expect(JSON.stringify(f.view())).not.toMatch(/SECRET_QR|1234/);
  });
  test('first sync: waits, then flags a stall from when this page saw the login (not runtime boot), and keeps watching', async () => {
    let t = 5_000_000; const s = server({ accepted: true, rows: [{ id: 'c1', mode: 'managed', enabled: 1 }], statuses: [{ phase: 'connected', metrics: { startedAt: 1 }, errorCode: 'PERSONAL_SYNC_UNAVAILABLE' }] });
    const f = flowOf(s, () => t); await f.enterKey(KEY); await f.open('c1');
    expect(f.view().phase.title).toMatch(/最初の同期/); expect(f.view().polling).toBe(true);
    t += FIRST_SYNC_GRACE_MS + 1; await f.poll();
    expect(f.view().phase).toMatchObject({ tone: 'warn', syncWatch: true, action: null }); expect(f.view().polling).toBe(true); expect(f.view().phase.body).toMatch(/LINEから会話を取得できません/);
  });
  test('begin never interrupts a login that is already under way', async () => {
    const s = server({ accepted: true, rows: [{ id: 'c1', mode: 'managed', enabled: 1 }], statuses: [{ phase: 'restoring' }] }); const f = flowOf(s);
    await f.enterKey(KEY); await f.reconnect('c1'); expect(s.log.filter(l => l.startsWith('POST'))).toEqual([]); expect(f.view().step).toBe('scan');
  });
  test('a second key paste during validation is ignored', async () => {
    const s = server(); const f = flowOf(s); const first = f.enterKey(KEY); await f.enterKey('z'.repeat(64)); await first; expect(f.view().step).toBe('confirm');
  });
  test('when the server demands a newer notice, the notice is re-read and the owner must confirm again', async () => {
    let version = 'v1'; const s = server({ accepted: true, rows: [{ id: 'c1', mode: 'managed', enabled: 1 }], statuses: [{ phase: 'auth_required' }] });
    const f = createFlow({ now: () => 1, fetcher: async (p: string, i: RequestInit) => {
      if (p.endsWith('/start')) return new Response(JSON.stringify({ success: false, code: 'personal_line_notice_required' }), { status: 409 });
      if (p === '/api/personal-line/notice') return new Response(JSON.stringify({ success: true, data: { version: 'v2', title: 'new', sections: [], acknowledgement: 'a', accepted: false } }));
      return s.fetcher(p, i); } });
    await f.enterKey(KEY); const rev = f.view().noticeRev; await f.reconnect('c1');
    expect(f.view()).toMatchObject({ step: 'confirm', accepted: false, notice: { version: 'v2' } }); expect(f.view().noticeRev).toBeGreaterThan(rev); void version;
  });
  test('a saved session that is restoring after start is not forced into a QR login', async () => {
    const s = server({ accepted: true, rows: [{ id: 'c1', mode: 'managed', enabled: 1 }], statuses: [{ phase: 'connection_error', errorCode: 'HARNESS_UNAVAILABLE' }, { phase: 'connection_error' }, { phase: 'restoring' }] }); const f = flowOf(s);
    await f.enterKey(KEY); await f.reconnect('c1');
    expect(s.log.filter(l => l.startsWith('POST'))).toEqual(['POST /api/openchat/managed/connectors/c1/start']); expect(f.view().phase.polling).toBe(true);
  });
  test('consent rejected for an outdated version reloads the notice and clears the confirmation', async () => {
    const s = server(); let served = 'v1';
    const f = createFlow({ now: () => 1, fetcher: async (p: string, i: RequestInit) => {
      if (p === '/api/personal-line/notice') { const v = served; served = 'v2'; return new Response(JSON.stringify({ success: true, data: { version: v, title: 't', sections: [], acknowledgement: 'a', accepted: false } })); }
      if (p === '/api/personal-line/consent') return new Response('{"success":false}', { status: 400 });
      return s.fetcher(p, i); } });
    await f.enterKey(KEY); const rev = f.view().noticeRev; await f.begin({ noticeChecked: true, startChecked: true });
    expect(f.view()).toMatchObject({ step: 'confirm', notice: { version: 'v2' }, error: expect.stringMatching(/更新されました/) }); expect(f.view().noticeRev).toBeGreaterThan(rev);
  });
  test('a status answer that arrives after "forget the key" cannot bring the wizard back', async () => {
    let release: () => void = () => {}; const gate = new Promise<void>(r => { release = r; });
    const s = server({ accepted: true, rows: [{ id: 'c1', mode: 'managed', enabled: 1 }], statuses: [{ phase: 'connected', accountName: 'LATE', metrics: { lastSuccessAt: 1 } }] });
    let hold = false; const f = createFlow({ now: () => 1, fetcher: async (p: string, i: RequestInit) => { if (hold && p.endsWith('/status')) await gate; return s.fetcher(p, i); } });
    await f.enterKey(KEY); await f.open('c1'); expect(f.view().step).toBe('done'); hold = true;
    const pending = f.poll(); await Promise.resolve(); f.reset(); release(); await pending;
    expect(f.view().step).toBe('key'); expect(JSON.stringify(f.view())).not.toContain('LATE');
  });
  test('connection_error keeps being watched, slowly, beyond the two-minute QR window', async () => {
    let t = 0; const s = server({ accepted: true, rows: [{ id: 'c1', mode: 'managed', enabled: 1 }], statuses: [{ phase: 'connection_error', errorCode: 'HARNESS_UNAVAILABLE' }] });
    const f = flowOf(s, () => t); await f.enterKey(KEY); await f.reconnect('c1'); t += 600_000; await f.poll();
    expect(f.view().polling).toBe(true); expect(f.view().phase.pollMs).toBe(10000);
  });
  test('reset forgets the key and returns to step 1', async () => {
    const f = flowOf(server()); await f.enterKey(KEY); f.reset(); expect(f.view().step).toBe('key'); expect(f.state.key).toBe('');
  });
});

describe('worker serves the wizard and the mock demo, with the strict CSP intact', () => {
  const env: any = { ADMIN_API_KEY: 'k'.repeat(40), ASSETS: { fetch: async (r: Request) => new Response('asset:' + new URL(r.url).pathname) } };
  test.each(['/setup.js', '/wizard.js', '/connect-flow.js', '/demo.js', '/style.css'])('%s is public static', async path => {
    const r = await app.request('https://p.example' + path, {}, env); expect(r.status).toBe(200); expect(await r.text()).toBe('asset:' + path);
    expect(r.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
  });
  test('every module/stylesheet the pages import is served by the Worker (run_worker_first would 404 it)', async () => {
    const { readFileSync } = await import('node:fs'); const dir = 'apps/worker/public/';
    const refs = new Set<string>();
    for (const file of ['index.html', 'demo.html', 'setup.js', 'wizard.js', 'demo.js', 'connect-flow.js']) for (const m of readFileSync(dir + file, 'utf8').matchAll(/(?:from\s+|src=|href=)["']\.?\/?([\w.-]+\.(?:js|css))["']/g)) refs.add('/' + m[1]);
    expect(refs.size).toBeGreaterThanOrEqual(5);
    for (const path of refs) expect((await app.request('https://p.example' + path, {}, env)).status, path).toBe(200);
  });
  test('demo.html needs no inline style (CSP style-src self)', async () => { const { readFileSync } = await import('node:fs'); expect(readFileSync('apps/worker/public/demo.html', 'utf8')).not.toMatch(/<style|style=/); });
  test('/demo maps to demo.html and exposes no API', async () => {
    expect(await (await app.request('https://p.example/demo', {}, env)).text()).toBe('asset:/demo');
    expect((await app.request('https://p.example/api/personal-line/notice', {}, env)).status).toBe(401);
  });
});
