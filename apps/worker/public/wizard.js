import { createFlow, GUIDE_MEDIA } from './connect-flow.js';

const el = (tag, attrs = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (v === false || v == null) continue; if (k === 'class') node.className = v; else if (k.startsWith('on')) node.addEventListener(k.slice(2), v); else node.setAttribute(k, v === true ? '' : v); }
  node.append(...kids.flat(Infinity).filter(x => x != null && x !== false));
  return node;
};

function mediaSlot(name) {
  const m = GUIDE_MEDIA[name];
  if (m?.video) return el('video', { class: 'media', controls: true, preload: 'none', src: m.video, 'aria-label': m.caption });
  if (m?.image) return el('img', { class: 'media', src: m.image, alt: m.caption });
  return el('div', { class: 'media-slot', 'data-slot': name }, '図解・動画の差し込み口');
}

/** Render the flow into root. `fetcher` is real fetch in the page and a mock in the demo. */
export function mountWizard(root, { fetcher = fetch.bind(globalThis), now = () => Date.now(), initialKey = '' } = {}) {
  let view; let timer = null; let tick; let dead = false;
  const flow = createFlow({ fetcher, now, onChange: v => { view = v; render(); } });
  const draft = { notice: false, start: false, keyText: '' }; let noticeRev = 0;

  function schedule() {
    const wanted = !dead && view?.polling && !document.hidden && !view.busy;
    if (!wanted) { clearTimeout(timer); timer = null; return; }
    if (timer) return; // the per-second countdown re-render must not keep resetting the poll timer
    timer = setTimeout(() => { timer = null; flow.poll(); }, view.pollMs ?? view.phase?.pollMs ?? 3000);
  }
  const onVisible = () => { if (document.hidden) { clearTimeout(timer); timer = null; if (view) render(); } else flow.poll(); }; // hide QR/PIN at once, re-fetch when visible again
  document.addEventListener('visibilitychange', onVisible);

  function stepper() {
    if (!view.stepper.length) return null;
    return el('ol', { class: 'stepper', 'aria-label': '進み具合' }, view.stepper.map((s, i) =>
      el('li', { class: 'st-' + s.state, 'aria-current': s.state === 'current' ? 'step' : false }, el('b', {}, s.state === 'done' ? '✓' : String(i + 1)), el('span', {}, s.label))));
  }
  const err = () => view.error ? el('p', { class: 'msg error', role: 'alert' }, view.error) : null;

  function keyStep() {
    const input = el('input', { id: 'key', disabled: view.busy, type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: '貼り付けると自動で確認します', 'aria-describedby': 'key-msg' });
    input.value = draft.keyText;
    const check = () => { draft.keyText = ''; const v = input.value; input.value = ''; flow.enterKey(v); };
    input.addEventListener('paste', () => setTimeout(check, 0));
    input.addEventListener('change', () => { if (input.value) check(); });
    return el('div', { class: 'split' },
      el('div', {}, el('h2', {}, '管理キーを貼り付けてください'), view.error ? el('p', { class: 'msg error', role: 'alert' }, view.error) : null,
        el('label', { for: 'key' }, '管理キー（ADMIN_API_KEY）'), input,
        el('p', { id: 'key-msg', class: 'msg ' + (view.keyIssue ? 'error' : 'hint'), role: 'status' }, view.busy ? '確認しています…' : view.keyIssue ? view.keyIssue.message : 'キーはこの画面のメモリだけで保持します。AIとの会話には貼り付けないでください。')),
      el('aside', { class: 'help' }, el('h3', {}, 'どこにある？'), mediaSlot('key'),
        el('ol', {}, el('li', {}, 'セットアップに使ったフォルダを開く'), el('li', {}, el('code', {}, '.local/api-secrets.json'), ' を開く'), el('li', {}, el('code', {}, 'ADMIN_API_KEY'), ' の値（64文字）をコピー')),
        el('p', { class: 'hint' }, 'ファイルごと・行ごと貼っても、キーの部分だけを自動で取り出します。')));
  }

  const back = label => view.canGoBack ? el('button', { class: 'ghost', disabled: view.busy, onclick: () => flow.backToList() }, label) : null;

  function listStep() {
    const cards = view.connections.map((c, i) => {
      const sm = c.summary;
      const main = sm.cta.id === 'reconnect' ? el('button', { class: 'primary', disabled: view.busy, onclick: () => flow.reconnect(c.id, { force: sm.label === '同期が止まっています' }) }, sm.cta.label)
        : el('button', { class: 'ghost', disabled: view.busy, onclick: () => flow.open(c.id) }, sm.cta.label);
      return el('li', { class: 'conn tone-' + sm.tone, 'data-conn': c.id },
        el('div', { class: 'conn-head' }, el('b', {}, c.accountName || c.name || 'LINEアカウント ' + (i + 1)), el('span', { class: 'badge ' + sm.tone }, sm.label)),
        el('p', { class: 'msg ' + sm.tone }, sm.reason), el('div', { class: 'actions' }, main));
    });
    const room = view.limit != null ? `（${view.connections.length} / ${view.limit}）` : '';
    const add = el('button', { id: 'add-account', class: view.atLimit ? 'ghost' : 'primary', disabled: view.busy, 'aria-describedby': 'add-note', onclick: () => flow.addAccount() }, '＋ 別のLINEアカウントを追加');
    return el('div', {}, el('h2', {}, '接続しているLINEアカウント ' + room), err(), el('ul', { class: 'conns' }, cards),
      el('div', { class: 'actions' }, add),
      el('p', { id: 'add-note', class: 'hint' }, view.atLimit ? `上限（${view.limit}件）に達しています。使っていない接続を削除すると追加できます。` : '追加するアカウントも、同じ手順（確認→QR→番号）で接続します。いま接続中のアカウントには影響しません。'),
      el('div', { class: 'actions' }, el('button', { class: 'ghost', onclick: () => flow.reset() }, 'キーを消して終了')));
  }

  function confirmStep() {
    if (view.noticeRev !== noticeRev) { noticeRev = view.noticeRev; draft.notice = false; draft.start = false; } // a new notice version needs a fresh confirmation
    const notice = view.notice;
    const box = (id, text, key) => { const c = el('input', { id, type: 'checkbox' }); c.checked = draft[key]; c.addEventListener('change', () => { draft[key] = c.checked; update(); }); return el('label', { class: 'check', for: id }, c, el('span', {}, text)); };
    const go = el('button', { id: 'begin', class: 'primary', onclick: () => flow.begin({ noticeChecked: draft.notice, startChecked: draft.start }) }, view.accepted ? 'QRを表示する' : '確認して、QRを表示する');
    const update = () => { go.disabled = view.busy || view.managedUnavailable || !((view.accepted || draft.notice) && draft.start); };
    update();
    return el('div', {}, el('h2', {}, view.adding ? `「${view.addName}」を追加します。確認してください` : '始める前に、2つだけ確認してください'),
      view.managedUnavailable ? el('p', { class: 'msg error', role: 'alert' }, 'この環境では、QR接続がまだ有効になっていません。管理者設定（OPENCHAT_MANAGED_URL と OPENCHAT_MANAGED_SECRET）を確認してください。') : null,
      el('ul', { class: 'facts' },
        el('li', {}, '公式のAPIではなく「iPad方式」でログインします。'),
        el('li', {}, '同じアカウントで使っている別のiPad・PC版LINEは、ログアウトされることがあります。'),
        el('li', {}, '選んだ会話だけを保存します。過去の履歴は一括取得しません。')),
      view.accepted ? el('p', { class: 'msg ok' }, '注意事項（' + (notice?.version ?? '') + '）は確認済みです。') : el('details', { class: 'notice' }, el('summary', {}, notice?.title ?? '注意事項の全文'),
        (notice?.sections ?? []).map(s => [el('h3', {}, s.title), el('p', {}, s.text)])),
      view.accepted ? null : box('notice-agree', notice?.acknowledgement ?? '注意事項を確認しました。', 'notice'),
      box('start-agree', '自分のアカウントの接続を開始します。保存済みの連携対象があれば、同期を再開することを確認しました。', 'start'),
      el('div', { class: 'actions' }, go, back('一覧に戻る')), err());
  }

  function scanStep() {
    const p = view.phase;
    const pieces = [el('h2', { id: 'phase-title' }, p.title), el('p', { class: 'msg ' + p.tone, role: 'status', 'aria-live': 'polite' }, p.body)];
    if (p.qr && view.stateQr) pieces.push(el('img', { class: 'qr', alt: '自分のLINEアプリで読み取る認証QR', src: view.stateQr }));
    if (p.pin && view.statePin) pieces.push(el('p', { class: 'pin', 'aria-label': '確認番号' }, view.statePin));
    if (typeof p.countdown === 'number') pieces.push(el('p', { class: 'hint' }, `あと ${p.countdown} 秒で期限切れ。切れてもやり直せます。`));
    if (p.detail) pieces.push(el('p', { class: 'hint' }, 'エラーコード: ', el('code', {}, p.detail)));
    const actions = [];
    if (p.action) actions.push(el('button', { class: 'primary', disabled: view.busy, onclick: () => (p.action.id === 'refresh' ? flow.poll() : flow.retry()) }, p.action.label));
    if (!view.polling) actions.push(el('button', { class: 'ghost', disabled: view.busy, onclick: () => flow.poll() }, '状態を確認'));
    if (view.canGoBack) actions.push(back('一覧に戻る'));
    return el('div', { class: p.qr || p.pin ? 'split' : '' }, el('div', {}, pieces, actions.length ? el('div', { class: 'actions' }, actions) : null, err()),
      p.qr || p.pin ? el('aside', { class: 'help' }, el('h3', {}, '読み取り方'), mediaSlot('scan'),
        el('ol', {}, el('li', {}, 'スマホでLINEを開く'), el('li', {}, 'ホーム → 友だち追加 → QRコード'), el('li', {}, 'この画面のQRを読み取る'), el('li', {}, '番号が出たらスマホに入力')),
        el('p', { class: 'hint' }, 'QRと番号は他の人に見せないでください。')) : null);
  }

  function doneStep() {
    const p = view.phase;
    const copy = el('button', { class: 'ghost', onclick: async e => { try { await navigator.clipboard.writeText(view.prompt); e.target.textContent = 'コピーしました'; } catch { e.target.textContent = '選択してコピーしてください'; } } }, 'コピー');
    return el('div', { class: 'done' }, el('h2', {}, '✓ ' + p.title + (p.account ? '：' + p.account : '')),
      el('p', {}, '次にやることは1つだけです。使っているAI（Claudeなど）に、こう話しかけてください。'),
      el('div', { class: 'prompt' }, el('q', {}, view.prompt), copy),
      el('p', { class: 'hint' }, '連携する会話はAIが候補を出すので、その中から選びます。送信は、宛先と本文を確認して承認したときだけ行われます。'),
      el('div', { class: 'actions' }, el('button', { id: 'to-list', class: 'primary', disabled: view.busy, onclick: () => flow.backToList() }, '接続一覧へ（別のアカウントを追加）'), el('button', { class: 'ghost', onclick: () => flow.reset() }, 'キーを消して終了')));
  }

  function render() {
    if (dead) return;
    // QR / PIN are read straight from the latest status so they are never kept in the flow's public view.
    const st = flow.state.status;
    const visible = !document.hidden;
    view.stateQr = visible && st?.phase === 'awaiting_qr' && typeof st.qrImage === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(st.qrImage) && st.qrImage.length < 200000 ? st.qrImage : null;
    view.statePin = visible && st?.phase === 'awaiting_pin' && /^\d{4,12}$/.test(String(st.pin)) ? String(st.pin) : null;
    const body = view.step === 'key' ? keyStep() : view.step === 'list' ? listStep() : view.step === 'confirm' ? confirmStep() : view.step === 'scan' ? scanStep() : doneStep();
    root.replaceChildren(...[stepper(), el('section', { class: 'card', 'data-step': view.step }, body)].filter(Boolean));
    schedule();
  }
  clearInterval(tick);
  tick = setInterval(() => { if (view?.phase?.countdown != null && !document.hidden) { view = flow.view(); render(); } }, 1000);
  view = flow.view(); render();
  if (initialKey) flow.enterKey(initialKey);
  return { flow, destroy() { dead = true; clearTimeout(timer); clearInterval(tick); document.removeEventListener('visibilitychange', onVisible); } };
}
