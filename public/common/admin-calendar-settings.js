import { loadEnhancementBootstrap } from './admin-enhancement-bootstrap.js';
import { showAdminNotice } from './admin-notice.js';

const CALENDAR_SETTINGS_PAGE_SIZE = 8;
let calendarSettingsPage = 0;

const calendarSettingsState = {
  bootstrap: null,
  editingId: null,
};

const q = selector => document.querySelector(selector);

async function settingsApi(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    headers: options.body ? { 'Content-Type': 'application/json', ...(options.headers || {}) } : options.headers,
    ...options,
  });
  const data = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

function flash(message, error = false) {
  showAdminNotice(message, { error });
}

function roleName(id) {
  const role = calendarSettingsState.bootstrap?.roles?.find(item => String(item.id) === String(id));
  return role ? `@${role.name}` : (id ? `role:${id}` : 'なし');
}

function channelName(id) {
  const channel = calendarSettingsState.bootstrap?.channels?.find(item => String(item.id) === String(id));
  return channel ? `#${channel.name}` : `#${id}`;
}

function friendlyMonitorType(monitor) {
  return String(monitor?.triggerKeyword || '') === 'ラキショ' ? '抽選' : '通常投稿';
}

function option(value, label) {
  const node = document.createElement('option');
  node.value = String(value ?? '');
  node.textContent = label;
  return node;
}

function buildSelectOptions() {
  const channel = q('#calendarSettingChannel');
  const role = q('#calendarSettingRole');
  if (!channel || !role) return;
  channel.replaceChildren(option('', '投稿先チャンネルを選択'));
  for (const item of (calendarSettingsState.bootstrap.channels || []).filter(item => item.canManage === true)) {
    channel.append(option(item.id, `#${item.name}`));
  }
  role.replaceChildren(option('', '既定メンションなし'));
  for (const item of calendarSettingsState.bootstrap.roles || []) {
    role.append(option(item.id, `@${item.name}`));
  }
}

function resetMonitorForm() {
  calendarSettingsState.editingId = null;
  q('#calendarSettingForm')?.reset();
  if (q('#calendarSettingCalendarId')) {
    q('#calendarSettingCalendarId').value = calendarSettingsState.bootstrap?.mainCalendarId || '';
  }
  if (q('#calendarSettingSave')) q('#calendarSettingSave').textContent = '監視設定を追加';
  q('#calendarSettingCancel')?.classList.add('hidden');
}

function startMonitorEdit(monitor) {
  calendarSettingsState.editingId = Number(monitor.id);
  q('#calendarSettingChannel').value = String(monitor.channelId);
  q('#calendarSettingCalendarId').value = monitor.calendarId || '';
  q('#calendarSettingTrigger').value = monitor.triggerKeyword || '';
  q('#calendarSettingRole').value = monitor.defaultMentionRoleId || '';
  q('#calendarSettingSave').textContent = '変更を保存';
  q('#calendarSettingCancel').classList.remove('hidden');
  q('#calendarSettingForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function monitorCard(monitor) {
  const card = document.createElement('div');
  card.className = 'calendar-setting-card';

  const body = document.createElement('div');
  const title = document.createElement('strong');
  title.textContent = `${channelName(monitor.channelId)} · ${friendlyMonitorType(monitor)}`;
  const calendar = document.createElement('div');
  calendar.className = 'muted calendar-setting-id';
  calendar.textContent = monitor.calendarId;
  const mention = document.createElement('div');
  mention.className = 'muted';
  mention.textContent = `既定メンション: ${roleName(monitor.defaultMentionRoleId)}`;
  body.append(title, calendar, mention);

  if (monitor.canManage !== true) {
    const badge = document.createElement('div');
    badge.className = 'muted reactus-readonly-badge';
    badge.textContent = '閲覧のみ';
    body.append(badge);
    card.append(body);
    return card;
  }

  const actions = document.createElement('div');
  actions.className = 'event-actions';
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'small';
  edit.textContent = '編集';
  edit.addEventListener('click', () => startMonitorEdit(monitor));
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'small danger';
  remove.textContent = '削除';
  remove.addEventListener('click', async () => {
    const ok = window.confirm(
      `${channelName(monitor.channelId)} の【${monitor.triggerKeyword}】監視設定を削除しますか？\n\n` +
      'Googleカレンダー上の予定は削除されませんが、この設定を使う既存予定はReactusから投稿されなくなります。',
    );
    if (!ok) return;
    try {
      remove.disabled = true;
      await settingsApi('/api/admin/calendar-monitors/delete', {
        method: 'POST',
        body: JSON.stringify({ id: monitor.id }),
      });
      await refreshCalendarSettings('カレンダー監視設定を削除しました。');
    } catch (error) {
      remove.disabled = false;
      flash(error.message, true);
    }
  });
  actions.append(edit, remove);
  card.append(body, actions);
  return card;
}

function setPaginationText(node, value) {
  if (node && node.textContent !== value) node.textContent = value;
}

function ensureCalendarSettingsControls() {
  const list = q('#calendarSettingList');
  if (!list) return null;
  let controls = q('#calendarSettingControls');
  if (controls) return controls;

  controls = document.createElement('div');
  controls.id = 'calendarSettingControls';
  controls.className = 'calendar-setting-controls';

  const search = document.createElement('input');
  search.id = 'calendarSettingSearch';
  search.type = 'search';
  search.placeholder = '投稿先・カレンダーで検索';
  search.autocomplete = 'off';

  const nav = document.createElement('div');
  nav.className = 'tools-row';
  const prev = document.createElement('button');
  prev.id = 'calendarSettingPrev';
  prev.type = 'button';
  prev.className = 'small';
  prev.textContent = '← 前へ';
  const status = document.createElement('span');
  status.id = 'calendarSettingStatus';
  status.className = 'muted';
  const next = document.createElement('button');
  next.id = 'calendarSettingNext';
  next.type = 'button';
  next.className = 'small';
  next.textContent = '次へ →';

  prev.addEventListener('click', () => {
    calendarSettingsPage = Math.max(0, calendarSettingsPage - 1);
    applyCalendarSettingsPage();
  });
  next.addEventListener('click', () => {
    calendarSettingsPage += 1;
    applyCalendarSettingsPage();
  });
  search.addEventListener('input', () => {
    calendarSettingsPage = 0;
    applyCalendarSettingsPage();
  });

  nav.append(prev, status, next);
  controls.append(search, nav);
  list.before(controls);
  return controls;
}

function applyCalendarSettingsPage() {
  const list = q('#calendarSettingList');
  const controls = ensureCalendarSettingsControls();
  if (!list || !controls) return;
  const cards = [...list.querySelectorAll(':scope > .calendar-setting-card')];
  if (!cards.length) {
    controls.hidden = true;
    return;
  }
  controls.hidden = false;

  const query = String(q('#calendarSettingSearch')?.value || '')
    .trim()
    .toLocaleLowerCase('ja');
  const matched = cards.filter(card => !query || card.textContent.toLocaleLowerCase('ja').includes(query));
  const totalPages = Math.max(1, Math.ceil(matched.length / CALENDAR_SETTINGS_PAGE_SIZE));
  calendarSettingsPage = Math.min(calendarSettingsPage, totalPages - 1);
  const visible = new Set(matched.slice(
    calendarSettingsPage * CALENDAR_SETTINGS_PAGE_SIZE,
    (calendarSettingsPage + 1) * CALENDAR_SETTINGS_PAGE_SIZE,
  ));
  const matchedSet = new Set(matched);
  for (const card of cards) card.style.display = matchedSet.has(card) && visible.has(card) ? '' : 'none';

  const prev = q('#calendarSettingPrev');
  const next = q('#calendarSettingNext');
  const status = q('#calendarSettingStatus');
  if (prev) prev.disabled = calendarSettingsPage === 0;
  if (next) next.disabled = calendarSettingsPage >= totalPages - 1;
  setPaginationText(status, query
    ? `${matched.length}件一致 · ${calendarSettingsPage + 1} / ${totalPages}ページ`
    : `${cards.length}件 · ${calendarSettingsPage + 1} / ${totalPages}ページ`);
}

function renderMonitors() {
  const list = q('#calendarSettingList');
  if (!list) return;
  list.replaceChildren();
  const monitors = calendarSettingsState.bootstrap?.monitors || [];
  calendarSettingsPage = 0;
  if (!monitors.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = 'カレンダー監視設定はまだありません。';
    list.append(empty);
    applyCalendarSettingsPage();
    return;
  }
  for (const monitor of monitors) list.append(monitorCard(monitor));
  applyCalendarSettingsPage();
}

function installStyles() {
  if (q('#calendarSettingsStyles')) return;
  const style = document.createElement('style');
  style.id = 'calendarSettingsStyles';
  style.textContent = `
    .reactus-calendar-settings-fold{margin-top:14px;padding-top:12px;border-top:1px solid #273341}
    .reactus-calendar-settings-fold details{margin-top:0}
    .reactus-calendar-settings-fold summary{cursor:pointer;font-weight:700;color:#c7d1dc}
    .reactus-calendar-settings-fold details>.hint{margin:10px 0 0}
    .calendar-settings-details{margin-top:0}
    .calendar-settings-details>summary{cursor:pointer;font-weight:700;font-size:1.02rem}
    .calendar-settings-body{display:grid;gap:18px;margin-top:16px}
    .calendar-settings-block{display:grid;gap:10px;padding:14px;border:1px solid #293746;border-radius:12px;background:#0d141c}
    .calendar-settings-row{display:flex;gap:8px;align-items:end;flex-wrap:wrap}
    .calendar-settings-row>label{flex:1;min-width:220px}
    .calendar-setting-controls{display:grid;gap:8px;margin-bottom:10px}
    .calendar-setting-list{display:grid;gap:8px}
    .calendar-setting-card{display:flex;gap:12px;justify-content:space-between;align-items:center;padding:12px;border:1px solid #293746;border-radius:10px;background:#101821}
    .calendar-setting-id{overflow-wrap:anywhere;margin-top:4px}
    @media(max-width:720px){.calendar-setting-card{align-items:flex-start;flex-direction:column}.calendar-setting-card .event-actions{width:100%}}
  `;
  document.head.append(style);
}

function installPanel() {
  if (q('#calendarSettingsPanel')) return true;
  const mount = q('#calendarSettingsMount');
  if (!mount) return false;

  const panel = document.createElement('section');
  panel.id = 'calendarSettingsPanel';
  panel.className = 'reactus-calendar-settings-fold';
  panel.innerHTML = `
    <details class="calendar-settings-details">
      <summary>カレンダー連携設定</summary>
      <p class="hint">普段は変更不要です。Googleカレンダーや投稿先を変更するときだけ開いてください。</p>
      <div class="calendar-settings-body">
        <div id="mainCalendarSettings" class="calendar-settings-block">
          <strong>メインカレンダー</strong>
          <p class="hint">新しい監視設定を作るときの既定値です。既存の監視設定は自動変更されません。</p>
          <div class="calendar-settings-row">
            <label><span>GoogleカレンダーID</span><input id="mainCalendarIdInput" type="text" autocomplete="off" placeholder="example@gmail.com"></label>
            <button id="saveMainCalendar" type="button" class="small">保存</button>
            <button id="clearMainCalendar" type="button" class="small danger">解除</button>
          </div>
          <p id="mainCalendarPermissionHint" class="hint hidden">メインカレンダーの変更にはサーバー管理者権限が必要です。</p>
        </div>

        <div class="calendar-settings-block">
          <strong>投稿先とカレンダーの設定</strong>
          <form id="calendarSettingForm">
            <div class="grid two">
              <label><span>投稿先チャンネル</span><select id="calendarSettingChannel" required></select></label>
              <label><span>Googleカレンダーから直接作る予定の合図</span><input id="calendarSettingTrigger" maxlength="100" required placeholder="例: ご連絡"></label>
            </div>
            <p class="hint">Reactus管理画面から予定を作るときは、この合図を意識する必要はありません。Googleカレンダーで予定を直接作る場合だけ使います。抽選は「ラキショ」です。</p>
            <div class="grid two">
              <label><span>GoogleカレンダーID</span><input id="calendarSettingCalendarId" required autocomplete="off" placeholder="example@gmail.com"></label>
              <label><span>いつも付けるメンション</span><select id="calendarSettingRole"></select></label>
            </div>
            <p class="hint">予定ごとのメンション設定は、予定作成画面でこの既定値を上書きできます。</p>
            <div class="actions">
              <button id="calendarSettingSave" type="submit" class="primary">投稿先の設定を追加</button>
              <button id="calendarSettingCancel" type="button" class="small hidden">編集をやめる</button>
            </div>
          </form>
          <div id="calendarSettingList" class="calendar-setting-list"></div>
        </div>
      </div>
    </details>`;

  mount.append(panel);
  return true;
}

function syncPanelFromBootstrap() {
  const bootstrap = calendarSettingsState.bootstrap;
  if (!bootstrap) return;
  buildSelectOptions();
  ensureCalendarSettingsControls();
  q('#mainCalendarIdInput').value = bootstrap.mainCalendarId || '';
  if (!calendarSettingsState.editingId) {
    q('#calendarSettingCalendarId').value = bootstrap.mainCalendarId || '';
  }

  const canMain = Boolean(bootstrap.permissions?.manageMainCalendar);
  q('#mainCalendarIdInput').disabled = !canMain;
  q('#saveMainCalendar').disabled = !canMain;
  q('#clearMainCalendar').disabled = !canMain || !bootstrap.mainCalendarId;
  q('#mainCalendarPermissionHint').classList.toggle('hidden', canMain);
  renderMonitors();
}

async function refreshCalendarSettings(message) {
  calendarSettingsState.bootstrap = await loadEnhancementBootstrap({ force: true });
  resetMonitorForm();
  syncPanelFromBootstrap();
  document.dispatchEvent(new CustomEvent('reactus:schedules-mutated', {
    detail: { action: 'settings', source: 'calendar-settings' },
  }));
  if (message) flash(message);
}

function wirePanel() {
  syncPanelFromBootstrap();

  q('#saveMainCalendar').addEventListener('click', async () => {
    const button = q('#saveMainCalendar');
    try {
      button.disabled = true;
      await settingsApi('/api/admin/main-calendar', {
        method: 'POST',
        body: JSON.stringify({ calendarId: q('#mainCalendarIdInput').value }),
      });
      await refreshCalendarSettings('メインカレンダーを更新しました。');
    } catch (error) {
      flash(error.message, true);
    } finally {
      syncPanelFromBootstrap();
    }
  });

  q('#clearMainCalendar').addEventListener('click', async () => {
    if (!window.confirm('メインカレンダーの既定設定を解除しますか？\n既存の監視設定や予定は削除されません。')) return;
    const button = q('#clearMainCalendar');
    try {
      button.disabled = true;
      await settingsApi('/api/admin/main-calendar', {
        method: 'POST',
        body: JSON.stringify({ clear: true }),
      });
      await refreshCalendarSettings('メインカレンダーの既定設定を解除しました。');
    } catch (error) {
      flash(error.message, true);
    } finally {
      syncPanelFromBootstrap();
    }
  });

  q('#calendarSettingCancel').addEventListener('click', resetMonitorForm);
  q('#calendarSettingForm').addEventListener('submit', async event => {
    event.preventDefault();
    const save = q('#calendarSettingSave');
    const payload = {
      channelId: q('#calendarSettingChannel').value,
      calendarId: q('#calendarSettingCalendarId').value,
      triggerKeyword: q('#calendarSettingTrigger').value,
      mentionRoleId: q('#calendarSettingRole').value || null,
    };
    if (calendarSettingsState.editingId) payload.id = calendarSettingsState.editingId;
    try {
      save.disabled = true;
      const editing = Boolean(calendarSettingsState.editingId);
      await settingsApi(editing ? '/api/admin/calendar-monitors/update' : '/api/admin/calendar-monitors', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      await refreshCalendarSettings(editing ? 'カレンダー監視設定を更新しました。' : 'カレンダー監視設定を追加しました。');
    } catch (error) {
      flash(error.message, true);
    } finally {
      save.disabled = false;
    }
  });
}

async function initializeCalendarSettings() {
  installStyles();
  if (!installPanel()) return;
  try {
    calendarSettingsState.bootstrap = await loadEnhancementBootstrap();
    wirePanel();
    const message = sessionStorage.getItem('reactusSettingsFlash');
    if (message) {
      sessionStorage.removeItem('reactusSettingsFlash');
      flash(message);
    }
  } catch (error) {
    const details = q('#calendarSettingsPanel details');
    if (details) {
      details.open = true;
      const body = q('.calendar-settings-body');
      if (body) body.innerHTML = `<p class="muted"></p>`;
      if (body?.firstElementChild) body.firstElementChild.textContent = error.message;
    }
  }
}

void initializeCalendarSettings();