import { afterEach, expect, test } from 'vitest';
import { createRequire } from 'node:module';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { readFileSync } from 'node:fs';
import app from '../apps/worker/src/index.js';
const key = 'synthetic-' + 'owner-'.repeat(6);
const dbs: InstanceType<typeof DatabaseSync>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function fixture() {
  const sql = new DatabaseSync(':memory:'); dbs.push(sql);
  for (const name of ['0001_conversations.sql', '0002_managed.sql', '0003_automation.sql', '0004_personal_line_consents.sql', '0005_multi_connection.sql']) sql.exec(readFileSync('apps/worker/migrations/' + name, 'utf8'));
  const db = { prepare(query: string) { let args: any[] = []; const stmt = { bind(...values: any[]) { args = values; return stmt; }, async first() { return sql.prepare(query).get(...args) ?? null; }, async all() { return { results: sql.prepare(query).all(...args) }; }, async run() { const r = sql.prepare(query).run(...args); return { meta: { changes: Number(r.changes) } }; } }; return stmt; }, async batch(statements: any[]) { sql.exec('BEGIN'); try { const out = []; for (const s of statements) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } } };
  const env: any = { ADMIN_API_KEY: key, DB: db, OPENCHAT_AUTOMATION_ENABLED: 'false' };
  const call = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => app.request('https://personal.example' + path, { method, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env);
  const seed = () => {
    sql.prepare('INSERT INTO openchat_connectors(id,name,token_hash,created_at,created_by,heartbeat_at) VALUES(?,?,?,?,?,?)').run('conn1', 'Fixture', 'synthetic', new Date().toISOString(), 'owner', new Date().toISOString());
    sql.prepare("INSERT INTO openchat_rooms(id,connector_id,external_id,name,kind,enabled) VALUES('chat1','conn1','u00000000000000000000000000000000','Fixture','personal',1)").run();
  };
  return { sql, env, call, seed };
}
test('every personal API requires a bearer, with fail-closed missing-secret configuration', async () => {
  const x = fixture();
  for (const path of ['/api/openchat/hosting', '/api/openchat/rooms', '/api/openchat/connectors', '/api/openchat/managed/connectors/x/status']) {
    expect((await x.call(path, 'GET', undefined, { Authorization: '' })).status).toBe(401);
  }
  x.env.ADMIN_API_KEY = ''; expect((await x.call('/api/openchat/hosting')).status).toBe(401);
});
test('rejects cross-origin requests even with a valid bearer', async () => { const x = fixture(); const r = await x.call('/api/openchat/rooms', 'GET', undefined, { Origin: 'https://other.example' }); expect(r.status).toBe(403); expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull(); });
test('connector callbacks reject an owner key as a connector credential', async () => { const x = fixture(); expect((await x.call('/openchat-connector/heartbeat', 'POST', {})).status).toBe(401); });
test('fresh independent schema is usable and no managed service is falsely advertised', async () => { const x = fixture(); expect(await (await x.call('/api/openchat/rooms')).json()).toEqual({ success: true, data: [] }); const r: any = await (await x.call('/api/openchat/hosting')).json(); expect(r.data.managedAvailable).toBe(false); });
test('real SQL outbox deduplicates identical sends and refuses changed contents', async () => {
  const x = fixture(); x.seed(); const send = (text: string) => x.call('/api/openchat/rooms/chat1/messages', 'POST', { text, requestId: 'stable-1' });
  const first: any = await (await send('Approved')).json(); expect(first.data.state).toBe('queued');
  expect(await (await send('Approved')).json()).toEqual(first); expect((await send('Changed')).status).toBe(409);
  expect(x.sql.prepare('SELECT count(*) n FROM openchat_outbox').get()?.n).toBe(1);
});
test('personal attachments are rejected and an offline connection cannot queue sends', async () => {
  const x = fixture(); x.seed(); expect((await x.call('/api/openchat/rooms/chat1/messages', 'POST', { text: 'x', mediaId: 'media', requestId: 'r1' })).status).toBe(409);
  x.sql.prepare('UPDATE openchat_connectors SET heartbeat_at=NULL').run(); expect((await x.call('/api/openchat/rooms/chat1/messages', 'POST', { text: 'x', requestId: 'r2' })).status).toBe(503);
  expect(x.sql.prepare('SELECT count(*) n FROM openchat_outbox').get()?.n).toBe(0);
});
test('disabling a conversation cancels queued work and retains history', async () => {
  const x = fixture(); x.seed(); await x.call('/api/openchat/rooms/chat1/messages', 'POST', { text: 'Approved', requestId: 'r1' });
  x.sql.prepare("INSERT INTO openchat_messages(id,room_id,external_id,sender_external_id,sender_name,content_type,body,timestamp_ms) VALUES('m1','chat1','e1','u1','Fixture','text','retained',1)").run();
  expect((await x.call('/api/openchat/rooms/chat1', 'PATCH', { enabled: false })).status).toBe(200);
  expect(x.sql.prepare('SELECT state FROM openchat_outbox').get()?.state).toBe('failed'); expect(x.sql.prepare('SELECT body FROM openchat_messages').get()?.body).toBe('retained');
});

test('asset responses keep security headers and fetch the index without a canonical redirect', async () => {
  const x = fixture(); let assetPath = '';
  x.env.ASSETS = { async fetch(request: Request) { assetPath = new URL(request.url).pathname; return new Response('setup', { headers: { 'Cache-Control': 'public', 'Content-Type': 'text/html' } }); } };
  const r = await x.call('/console/personal'); expect(r.status).toBe(200); expect(assetPath).toBe('/');
  expect(r.headers.get('Cache-Control')).toBe('no-store'); expect(r.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'"); expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
});

test('connection creation and QR login require explicit current notice acceptance', async () => {
 const x = fixture();
 for (const path of ['/api/openchat/managed/connectors', '/api/openchat/managed/connectors/fixture/start', '/api/openchat/managed/connectors/fixture/login']) {
  const response = await x.call(path, 'POST', {name:'Fixture'}); expect(response.status).toBe(409); expect(await response.json()).toHaveProperty('code','personal_line_notice_required');
 }
 const notice: any = await (await x.call('/api/personal-line/notice')).json(); expect(notice.data.accepted).toBe(false);
 expect((await x.call('/api/personal-line/consent', 'POST', {version:'old',accepted:true})).status).toBe(400);
 expect((await x.call('/api/personal-line/consent', 'POST', {version:notice.data.version,accepted:false})).status).toBe(400);
 expect((await x.call('/api/personal-line/consent', 'POST', {version:notice.data.version,accepted:true})).status).toBe(200);
 expect((await (await x.call('/api/personal-line/notice')).json() as any).data.accepted).toBe(true);
 await x.call('/api/personal-line/consent','POST',{version:notice.data.version,accepted:true});
 expect(x.sql.prepare('SELECT count(*) n FROM personal_line_consents').get()?.n).toBe(1);
 const result: any = await (await x.call('/api/openchat/managed/connectors', 'POST', {name:'Fixture'})).json(); expect(result.code).not.toBe('personal_line_notice_required');
});

test('adding another personal LINE account: capped, idempotent per request key, concurrent-safe, and the old single-account call is unchanged', async () => {
  const x = fixture(); Object.assign(x.env, { OPENCHAT_MANAGED_URL: 'https://manager.example', OPENCHAT_MANAGED_SECRET: 's'.repeat(32), OPENCHAT_TENANT_ID: 'tenant1', OPENCHAT_MAX_CONNECTIONS: '3' });
  const notice: any = await (await x.call('/api/personal-line/notice')).json(); await x.call('/api/personal-line/consent', 'POST', { version: notice.data.version, accepted: true });
  const count = () => Number(x.sql.prepare("SELECT count(*) n FROM openchat_connectors WHERE mode='managed' AND enabled=1").get()?.n);
  const k = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const add = (n: number, name = 'A') => x.call('/api/openchat/managed/connectors', 'POST', { name, additional: true, requestKey: k(n) });
  expect((await (await x.call('/api/openchat/hosting')).json() as any).data.maxConnections).toBe(3);
  // The legacy call (MCP, retries) never creates a second account.
  const first: any = await (await x.call('/api/openchat/managed/connectors', 'POST', { name: 'one' })).json(); expect(count()).toBe(1);
  expect((await (await x.call('/api/openchat/managed/connectors', 'POST', { name: 'again' })).json() as any).data.id).toBe(first.data.id); expect(count()).toBe(1);
  // additional: needs a well-formed one-time key
  expect((await x.call('/api/openchat/managed/connectors', 'POST', { name: 'A', additional: true })).status).toBe(400);
  expect((await x.call('/api/openchat/managed/connectors', 'POST', { name: 'A', additional: true, requestKey: 'not-a-uuid' })).status).toBe(400);
  const second: any = await (await add(1)).json(); expect(second.data.id).toBe(k(1)); expect(count()).toBe(2);
  expect((await (await add(1)).json() as any).data.id).toBe(k(1)); expect(count()).toBe(2); // double click / retry: same connection
  expect((await (await x.call('/api/openchat/managed/connectors', 'POST', { name: 'x' })).json() as any).data.id).toBe(first.data.id);
  // the token is stored encrypted, bound to the connection id, and never returned
  expect(JSON.stringify(second)).not.toMatch(/oc_[a-f0-9]{64}/); expect(String(x.sql.prepare('SELECT managed_token t FROM openchat_connectors WHERE id=?').get(k(1))?.t)).not.toMatch(/oc_/);
  // three at once at limit-1 → exactly one wins
  const race = await Promise.all([add(2), add(3), add(4)]); expect(race.map(r => r.status).sort()).toEqual([200, 409, 409]); expect(count()).toBe(3);
  const denied: any = await race.find(r => r.status === 409)!.json(); expect(denied).toMatchObject({ success: false, code: 'connection_limit', limit: 3, count: 3 }); expect(denied.error).toMatch(/3件まで/);
  // revoking frees a slot; a revoked key cannot be reused to resurrect it
  x.sql.prepare('UPDATE openchat_connectors SET enabled=0 WHERE id=?').run(k(1)); expect(count()).toBe(2);
  const reused: any = await (await add(1)).json(); expect(reused.code).toBe('request_reused'); expect(count()).toBe(2);
  expect((await add(5)).status).toBe(200); expect(count()).toBe(3);
  // the notice gate still applies to additional accounts
  x.sql.prepare('DELETE FROM personal_line_consents').run(); const gated: any = await (await add(6)).json(); expect(gated.code).toBe('personal_line_notice_required');
});
