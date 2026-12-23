// Scene table consumed by scene.mjs.
// Add entries to SCENES as `name: { desc, seed?, steps, clip? }`.
//  - desc supplies a one-line description for list.
//  - seed(ctx) creates data. Skip existing titles via ctx.ensureSessions([{title, parent?}]) to avoid duplicates on reruns.
//    Store IDs and other step inputs in ctx.vars. Avoid send because it issues engine requests.
//  - steps run in order with individual timeouts. Each has { name, request?, click?(selector), wait?(visible selector), waitExpr?(renderer JS condition), run?(ctx => ...) }.
//  - clip selects a capture region (string or ctx => selector) and defaults to the whole window.
// Use stable IDs and data attributes without modifying the renderer. Keep source locations in the task report.

const sidebarOpen = [
  { name: '사이드바 열기', run: async ctx => {
    const hidden = await ctx.evaluate(`document.getElementById('sidebar')?.classList.contains('hidden') ?? false`);
    if (hidden) await ctx.click('#sidebar-toggle');
  } },
  { name: '사이드바 보임', wait: '#sidebar:not(.hidden) #session-list' },
];

const rowSelector = id => `#session-list .session-item[data-session-id="${id}"]`;

/** Poll an async renderer expression (e.g. window.lair.remote.*) until truthy or timed out. Report the last value on failure. */
async function waitAsync(ctx, expression, label, ms = 30000) {
  const end = Date.now() + ms;
  let last = '';
  while (Date.now() < end) {
    try {
      const value = await ctx.evaluate(`(async () => { const v = await (${expression}); return { ok: Boolean(v && v.ok !== false), note: v && v.note }; })()`);
      if (value?.ok) return value.note;
      last = value?.note ?? '';
    } catch (reason) { last = reason.message; }
    await new Promise(done => setTimeout(done, 1000));
  }
  throw new Error(`${label} 기다림 ${Math.round(ms / 1000)}초 초과${last ? `(마지막: ${String(last).slice(0, 120)})` : ''}`);
}

const openSettingsPage = (page, ready) => [
  { name: '설정 단추', run: async ctx => {
    const open = await ctx.evaluate(`!document.getElementById('settings-panel')?.classList.contains('hidden')`);
    if (!open) await ctx.click('#settings-btn');
  } },
  { name: `설정 ${page} 쪽`, click: `#settings-panel button[data-page="${page}"]` },
  { name: `${page} 쪽 보임`, wait: ready },
];

export const SCENES = {
  main: {
    desc: '빈 새 대화 한 칸 기본 화면(+ 메뉴의 첫 항목 새 대화)',
    steps: [
      { name: '+ 단추', click: '#new-chat-btn' },
      // src/renderer/context-menu.ts renders the menu in the shadow DOM of #lair-ctx-menu.
      { name: '메뉴 첫 항목', run: async ctx => {
        const item = `document.getElementById('lair-ctx-menu')?.shadowRoot?.querySelector('[role="menuitem"]')`;
        await ctx.waitExpr(item, '메뉴 항목');
        await ctx.evaluate(`${item}.click()`);
      } },
      { name: '입력칸 보임', wait: '#prompt-input' },
      { name: '메뉴 닫힘', waitExpr: `!document.getElementById('lair-ctx-menu')?.hasAttribute('data-open')` },
    ],
  },

  'many-sidebar': {
    desc: "표지 제목 'scene-many-1..200' 대화 200개가 있는 사이드바(자료는 처음 한 번만 만든다)",
    seed: async ctx => {
      const items = Array.from({ length: 200 }, (_, index) => ({ title: `scene-many-${index + 1}` }));
      const ids = await ctx.ensureSessions(items);
      ctx.vars.lastId = ids['scene-many-200'];
    },
    steps: [
      ...sidebarOpen,
      { name: '마지막 줄 보임', waitExpr: ctx => `document.querySelector(${JSON.stringify(rowSelector(ctx.vars.lastId))})` },
    ],
    clip: '#sidebar',
  },

  settings: {
    desc: '설정 화면 첫 탭',
    steps: [
      { name: '설정 단추', click: '#settings-btn' },
      { name: '설정 보임', wait: '#settings-panel:not(.hidden) .sv-page:not([hidden]) .sv-page-title' },
    ],
    clip: '#settings-panel',
  },

  subsession: {
    desc: '부모 대화와 하위 대화 둘이 사이드바에 들여 보이는 상태',
    seed: async ctx => {
      const ids = await ctx.ensureSessions([
        { title: 'scene-sub-parent' },
        { title: 'scene-sub-child-1', parent: 'scene-sub-parent' },
        { title: 'scene-sub-child-2', parent: 'scene-sub-parent' },
      ]);
      ctx.vars.parentId = ids['scene-sub-parent'];
      ctx.vars.childIds = [ids['scene-sub-child-1'], ids['scene-sub-child-2']];
      // Check parent relationships and attach only existing sessions that still lack a parent.
      const snapshot = await ctx.snapshot();
      for (const childId of ctx.vars.childIds) {
        const child = snapshot.sessions.find(item => item.id === childId);
        if (child && child.parentId !== ctx.vars.parentId) await ctx.request({ kind: 'session-set-parent', sessionId: childId, parentSessionId: ctx.vars.parentId });
      }
    },
    steps: [
      ...sidebarOpen,
      { name: '부모 줄 보임', waitExpr: ctx => `document.querySelector(${JSON.stringify(rowSelector(ctx.vars.parentId))})` },
      { name: '하위 줄 둘 들여씀', waitExpr: ctx => ctx.vars.childIds.map(id => `document.querySelector(${JSON.stringify(`${rowSelector(id)}.session-sub-l1`)})`).join(' && ') },
      { name: '부모 줄로 스크롤', run: ctx => ctx.evaluate(`document.querySelector(${JSON.stringify(rowSelector(ctx.vars.parentId))}).scrollIntoView({ block: 'start' })`) },
    ],
    clip: '#sidebar',
  },

  // Remote scenes require an existing tunnel and receiving app. Never read or capture connection links or tokens.
  'remote-cloudflare': {
    desc: '받는 쪽: Cloudflare 터널이 연결된 상태의 설정 › 원격 개요(시험 폴더에 이미 만든 터널이 있어야 한다. 실행을 기다리는 데 최대 45초)',
    steps: [
      { name: '터널 연결됨', run: ctx => waitAsync(ctx,
        `window.lair.remote.cloudflare({ kind: 'status' }).then(r => ({ ok: r?.status?.run?.state === 'ready', note: (r?.status?.run?.state ?? '?') + '/' + (r?.status?.run?.code ?? '') }))`,
        'Cloudflare 실행 ready', 45000) },
      ...openSettingsPage('remote', '#remote-route-card'),
      { name: '마법사가 Cloudflare 를 먼저 보임', waitExpr: `document.getElementById('remote-wizard-pick-cloudflare')?.getAttribute('aria-checked') === 'true'` },
      { name: '단계 다 완료', waitExpr: `document.getElementById('row-remote-wizard-pairing')` },
      // Hide the sensitive connection link and QR code before capture.
      { name: '링크 가리고 단계로 스크롤', run: ctx => ctx.evaluate(`(() => { document.getElementById('row-remote-wizard-pairing').style.visibility = 'hidden'; document.getElementById('remote-wizard-pick').scrollIntoView({ block: 'start' }); return true; })()`) },
    ],
    clip: '#settings-panel',
  },

  'remote-tailscale': {
    desc: '받는 쪽: 설정 › 원격의 다른 기기에서 쓰기 마법사에서 Tailscale 을 고른 화면(상태 읽기 최대 20초). 로그인·승인 단계 상자는 그 상태일 때 여기 펼쳐진다',
    steps: [
      ...openSettingsPage('remote', '#remote-route-card'),
      { name: 'Tailscale 고르기', run: ctx => ctx.evaluate(`(() => { document.getElementById('remote-wizard-pick-tailscale').click(); return true; })()`) },
      { name: 'Tailscale 상태 읽음', waitExpr: `(() => { const row = document.getElementById('row-remote-ts-serve'); return !!row && !row.querySelector('[data-role="ts-serve-reread"]')?.disabled; })()`, timeout: 20000 },
      { name: '마법사로 스크롤', run: ctx => ctx.evaluate(`(() => { const pairing = document.getElementById('row-remote-wizard-pairing'); if (pairing) pairing.style.visibility = 'hidden'; document.getElementById('remote-wizard-pick').scrollIntoView({ block: 'start' }); return true; })()`) },
    ],
    clip: '#settings-panel',
  },

  'remote-guest': {
    desc: '붙는 쪽: 다른 컴퓨터의 Lair 앱에 붙어 연결된 상태의 창 전체(등록은 장면이 하지 않는다. 연결을 기다리는 데 최대 30초)',
    steps: [
      { name: '손님 연결됨', run: ctx => waitAsync(ctx,
        `window.lair.remote.guest({ kind: 'state' }).then(s => ({ ok: s?.phase === 'connected', note: s?.phase ?? 'none' }))`,
        '다른 컴퓨터 연결 connected') },
      { name: '화면 준비', wait: '#app' },
    ],
  },
};
