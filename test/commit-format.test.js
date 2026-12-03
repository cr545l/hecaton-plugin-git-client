// 커밋 줄의 "서식" 드롭다운 — 자동 요약이 따를 커밋 메시지 서식을 고르고, 추가하고, 지운다.
//
// 서식 목록과 선택은 API 키와 같은 전역 설정 파일(llm.json)에 둔다 — 모든 저장소·창이 함께 쓴다.
// 고른 서식은 메시지 칸에 넣지 않고 요약 프롬프트에만 들어간다(사용자 결정, 2026-12-03).
// 설정 파일은 메모리 파일 시스템으로 흉내 내고, 네트워크는 hecaton.http.post 를 가로챈다.
const test = require('node:test');
const assert = require('node:assert/strict');
const COLS = 200, ROWS = 36;

const files = new Map();
const httpCalls = [];
const menus = [];
const dialogs = [];
const tips = [];
global.hecaton = {
  fs: {
    read_file: async ({ path: p }) => (files.has(p) ? { ok: true, content: files.get(p) } : { ok: false }),
    mkdir: async () => ({ ok: true }),
    write_file: async ({ path: p, content }) => { files.set(p, content); return { ok: true }; },
  },
  env: { get: async () => ({ value: 'C:/data/git-client' }), get_home: async () => ({ path: 'C:/home' }) },
  terminal: {},
  window: {
    set_title: async () => ({}), set_mouse_shape: async () => ({}),
    set_tooltip: async ({ text }) => { tips.push(text); return {}; },
  },
  process: {
    exec: async (p) => {
      const a = p.args || [];
      const stdout = a.includes('--stat') ? ' a.txt | 2 +-\n' : a.includes('log') ? 'prev\n'
        : a.includes('diff') ? 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n' : 'abc\n';
      return { ok: true, exit_code: 0, stdout, stderr: '' };
    },
    spawn: async () => ({ ok: false }),
  },
  http: {
    post: async (p) => {
      httpCalls.push(p);
      return { ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: 'feat(a): x' } }] }) };
    },
  },
  initialState: { cols: COLS, rows: ROWS }, on: () => {},
  menu: { show: async (p) => { menus.push(p); return {}; } },
  dialog: { show: async (p) => { dialogs.push(p); return {}; } },
};
require('./helpers/git-mutation-host');
require('../git-process').read = params => require('../permissions').execGit(params);

const path = require('path');
const { state, ui } = require('../state');
const { render } = require('../render');
const { handleMouseData, handleContextMenuRequest } = require('../input');
const { handleContextMenuAction, handleDialogResult } = require('../context-menu');
const { isWide } = require('../text');
const { t } = require('../i18n');
const summary = require('../commit-summary');

const CONFIG = path.join('C:/data/git-client', 'llm.json');

function paint(out) {
  const screen = new Map();
  let row = 1, col = 1, i = 0;
  while (i < out.length) {
    if (out.charCodeAt(i) === 0x1b) {
      const n = out[i + 1];
      if (n === '[') {
        let j = i + 2;
        while (j < out.length && !/[@-~]/.test(out[j])) j++;
        if (out[j] === 'H') { const [r, c] = out.substring(i + 2, j).split(';').map(Number); row = r || 1; col = c || 1; }
        i = j + 1; continue;
      }
      if (n === ']') { const j = out.indexOf('\x07', i); i = j < 0 ? out.length : j + 1; continue; }
      if (n === 'P') { const j = out.indexOf('\x1b\\', i); i = j < 0 ? out.length : j + 2; continue; }
      i += 2; continue;
    }
    const cp = out.codePointAt(i);
    if (cp === 10 || cp === 13) { i++; continue; }
    if (!screen.has(row)) screen.set(row, new Map());
    screen.get(row).set(col, String.fromCodePoint(cp));
    col += isWide(cp) ? 2 : 1;
    i += cp > 0xFFFF ? 2 : 1;
  }
  return screen;
}
function find(screen, text) {
  for (let r = 3; r <= ROWS - 2; r++) {
    const cells = screen.get(r) || new Map();
    let line = '', cols = [];
    for (let c = 1; c <= COLS; c++) if (cells.has(c)) { line += cells.get(c); cols.push(c); }
    const idx = line.indexOf(text);
    if (idx >= 0) return { row: r, col: cols[idx] };
  }
  return null;
}
function frame() {
  let out = ''; const old = process.stdout.write;
  process.stdout.write = s => { out += s; return true; };
  try { render(); } finally { process.stdout.write = old; }
  return out;
}
async function quiet(fn) {
  const old = process.stdout.write;
  process.stdout.write = function (s, ...rest) {
    if (typeof s === 'string' && s.charCodeAt(0) === 0x1b) return true;
    return old.call(process.stdout, s, ...rest);
  };
  try { await fn(); await new Promise(r => setTimeout(r, 30)); } finally { process.stdout.write = old; }
}
const press = ({ col, row }) => quiet(() => handleMouseData(`\x1b[<0;${col};${row}M\x1b[<0;${col};${row}m`));
// 버튼 없이 움직이기(SGR 35) — 호버만 바뀐다.
const hoverAt = ({ col, row }) => quiet(() => handleMouseData(`\x1b[<35;${col};${row}M`));
const lastTip = () => tips[tips.length - 1];
const act = (id) => quiet(() => handleContextMenuAction(id));
const answer = (value) => quiet(() => handleDialogResult({ button_id: 'ok', value }));
const saved = () => JSON.parse(files.get(CONFIG));
const lastMenu = () => menus[menus.length - 1].items;
const FORMAT = t('ui.commitFormat');

// 기본은 빈 목록 — 기본 서식(프리셋)이 끼면 목록 검증이 흐려진다. 프리셋은 아래에서 따로 본다.
function reset(config) {
  files.clear(); httpCalls.length = 0; menus.length = 0; dialogs.length = 0;
  summary.reset(Object.assign({ openai: { apiKey: 'sk-test-1234567890' }, formats: [] }, config || {}));
  summary.setFetch(null);
  if (config) files.set(CONFIG, JSON.stringify(Object.assign({ openai: { apiKey: 'sk-test-1234567890' } }, config)));
  Object.assign(state, {
    cwd: 'C:/repo', loading: false, isGitRepo: true, gitNotFound: false, minimized: false, error: null,
    operationState: null, operationError: null, conflictView: null, indexLocked: false, rebaseMessage: '',
    pendingDialogAction: null, pendingDialogTarget: null,
    branch: 'main', branches: [{ name: 'main', isCurrent: true, upstream: 'origin/main' }],
    remoteBranches: ['origin/main'], remotes: ['origin'], stashes: [],
    worktrees: [{ path: 'C:/repo', branch: 'main', isMain: true, isCurrent: true }],
    isLinkedWorktree: false, ahead: 0, behind: 0,
    staged: [{ file: 'a.txt', status: 'M' }],
    unstaged: [], untracked: [], ignored: [],
    selectedFiles: new Set(), cursor: 0, scrollOffset: 0, filesScrollX: 0,
    rightView: 'diff', diffView: 'unified', currentDiffFile: 'a.txt', diffLines: [],
    diffScrollOffset: 0, diffScrollX: 0, diffLoading: false,
    mode: 'normal', commitMsg: '', commitCursor: 0, commitAmend: false,
  });
  Object.assign(ui, {
    termCols: COLS, termRows: ROWS, cellW: 8, cellH: 16,
    collapsedSections: {}, collapsedGroups: {}, collapsedFileDirs: {}, fileTreeView: false,
    leftPanelCollapsed: false, middlePanelCollapsed: false, rightPanelCollapsed: false,
    leftPanelScrollOffset: 0, hoveredTitleZoneIndex: -1, hoveredFileHeaderIdx: -1, hoveredFileRow: -1,
    hoveredCommitButton: false, hoveredCommitAmend: false, hoveredCommitClear: false,
    hoveredCommitSummary: false, hoveredCommitFormat: false,
  });
}

test('서식 드롭다운은 자동 요약 버튼 오른쪽에 그려지고 클릭 존이 그 칸을 가리킨다', () => {
  reset();
  const screen = paint(frame());
  const btn = find(screen, FORMAT + ' ▾');
  const sum = find(screen, t('ui.autoSummary'));
  assert.ok(btn && sum, '두 버튼이 모두 그려져야 한다');
  assert.ok(btn.row === sum.row && btn.col > sum.col, '자동 요약과 같은 줄 오른쪽이어야 한다');
  const z = ui.commitFormatZone;
  assert.ok(z && z.row === btn.row && z.colStart <= btn.col && btn.col <= z.colEnd);
  assert.ok(z.colStart > ui.commitSummaryZone.colEnd, '자동 요약 존과 겹치면 안 된다');
});

test('누르면 "서식 없음"이 체크된 메뉴가 뜨고, 목록이 비면 제거는 막힌다', async () => {
  reset();
  await press(find(paint(frame()), FORMAT + ' ▾'));
  const items = lastMenu();
  assert.equal(items[0].label, t('summary.format.none'));
  assert.equal(items[0].checked, true);
  assert.ok(items.some(i => i.id === 'summary_format_add'));
  assert.equal(items.find(i => i.id === 'summary_format_remove').enabled, false);
  assert.equal(httpCalls.length, 0, '드롭다운은 요약을 돌리지 않는다');
});

test('추가하면 전역 설정에 저장되고 곧바로 선택되며 버튼에 이름이 보인다', async () => {
  reset();
  await act('summary_format_add');
  assert.equal(dialogs.length, 1, '입력창이 떠야 한다');
  await answer('  feat(범위): 제목  ');
  assert.deepEqual(saved().formats, ['feat(범위): 제목']);
  assert.equal(saved().format, 'feat(범위): 제목');
  assert.equal(saved().openai.apiKey, 'sk-test-1234567890', 'API 키를 잃으면 안 된다');
  assert.ok(find(paint(frame()), FORMAT + ': feat(범위): 제목 ▾'), '고른 서식 이름이 버튼에 보여야 한다');
});

test('입력창의 \\n 은 줄바꿈으로 저장하고, 버튼에는 첫 줄만 보인다', async () => {
  reset();
  await act('summary_format_add');
  await answer('[JIRA-000] 제목\\n\\n- 본문');
  assert.equal(saved().format, '[JIRA-000] 제목\n\n- 본문');
  assert.ok(find(paint(frame()), FORMAT + ': [JIRA-000] 제목 … ▾'));
});

test('고른 서식은 요약 프롬프트에 들어가고, 메시지 칸에는 넣지 않는다', async () => {
  reset({ formats: ['feat(scope): subject', 'fix: subject'], format: 'fix: subject' });
  await press(find(paint(frame()), t('ui.autoSummary')));
  assert.equal(httpCalls.length, 1);
  const sys = httpCalls[0].body.messages.find(m => m.role === 'system').content;
  assert.match(sys, /Required format:\nfix: subject/);
  assert.doesNotMatch(sys, /feat\(scope\)/, '고르지 않은 서식은 보내지 않는다');
  assert.equal(state.commitMsg, 'feat(a): x', '메시지는 모델 응답 그대로다');
});

test('"서식 없음"이면 프롬프트에 서식 지시가 없다', async () => {
  reset({ formats: ['fix: subject'], format: '' });
  await press(find(paint(frame()), t('ui.autoSummary')));
  const sys = httpCalls[0].body.messages.find(m => m.role === 'system').content;
  assert.doesNotMatch(sys, /Required format/);
});

test('메뉴에서 고르면 선택이 바뀌고, "서식 없음"으로 되돌릴 수 있다', async () => {
  reset({ formats: ['a: 1', 'b: 2'], format: '' });
  await press(find(paint(frame()), FORMAT + ' ▾'));
  const pickB = lastMenu().find(i => i.label === 'b: 2');
  await act(pickB.id);
  assert.equal(saved().format, 'b: 2');

  await press(find(paint(frame()), FORMAT + ': b: 2 ▾'));
  assert.equal(lastMenu().find(i => i.label === 'b: 2').checked, true);
  await act(lastMenu()[0].id);
  assert.equal(saved().format, '');
  assert.deepEqual(saved().formats, ['a: 1', 'b: 2'], '선택만 풀고 목록은 그대로다');
});

test('제거하면 목록에서 빠지고, 고른 서식이었으면 "서식 없음"으로 돌아간다', async () => {
  reset({ formats: ['a: 1', 'b: 2'], format: 'b: 2' });
  await press(find(paint(frame()), FORMAT + ': b: 2 ▾'));
  const removeMenu = lastMenu().find(i => i.id === 'summary_format_remove');
  assert.equal(removeMenu.enabled, true);
  await act(removeMenu.children.find(c => c.label === 'b: 2').id);
  assert.deepEqual(saved().formats, ['a: 1']);
  assert.equal(saved().format, '');
  assert.ok(find(paint(frame()), FORMAT + ' ▾'));
});

test('오른쪽 클릭도 같은 메뉴를 연다', async () => {
  reset();
  const at = find(paint(frame()), FORMAT + ' ▾');
  await quiet(() => handleContextMenuRequest(at.col, at.row));
  assert.ok(lastMenu().some(i => i.id === 'summary_format_add'));
});

test('다른 창이 설정 파일을 바꿨으면 메뉴를 열 때 따라잡고, 번호가 아니라 글자로 고른다', async () => {
  reset({ formats: ['a: 1', 'b: 2'], format: '' });
  await press(find(paint(frame()), FORMAT + ' ▾'));
  const pickB = lastMenu().find(i => i.label === 'b: 2').id;
  // 메뉴가 떠 있는 동안 다른 창이 'a: 1' 을 지웠다 — 같은 번호가 이제 다른 서식을 가리킨다.
  files.set(CONFIG, JSON.stringify({ openai: { apiKey: 'sk-test-1234567890' }, formats: ['b: 2', 'c: 3'], format: '' }));
  await act(pickB);
  assert.equal(saved().format, 'b: 2');
  assert.deepEqual(saved().formats, ['b: 2', 'c: 3'], '다른 창이 넣은 서식을 지우면 안 된다');
});

test('목록에 없는 선택값은 받아들이지 않는다', () => {
  reset();
  summary.reset({ formats: ['a: 1'], format: 'zzz' });
  assert.equal(summary.currentFormat(), '');
});

// ── 기본 서식(프리셋) ──

test('설치 직후(설정 파일 없음) 메뉴에 기본 서식이 있고, 선택은 "서식 없음"이다', async () => {
  reset();
  summary.reset(null);   // 아직 아무것도 읽지 않은 첫 실행
  files.clear();
  await press(find(paint(frame()), FORMAT + ' ▾'));
  const items = lastMenu();
  assert.equal(items[0].checked, true, '고르기 전까지 요약 동작은 예전과 같아야 한다');
  const picks = items.filter(i => typeof i.id === 'string' && /^summary_format_pick:\d+$/.test(i.id));
  assert.equal(picks.length, summary.DEFAULT_FORMATS.length);
  assert.ok(picks.some(i => i.label === '<type>(<scope>): <subject>'));
  assert.equal(items.find(i => i.id === 'summary_format_remove').enabled, true, '기본 서식도 지울 수 있다');
});

test('API 키만 저장돼 있던 기존 설정에도 기본 서식이 붙는다', async () => {
  reset();
  summary.reset(null);
  files.set(CONFIG, JSON.stringify({ openai: { apiKey: 'sk-test-1234567890', model: 'm' } }));
  await press(find(paint(frame()), FORMAT + ' ▾'));
  const labels = lastMenu().map(i => i.label);
  assert.ok(labels.includes('[<ISSUE-KEY>] <subject>'));
});

test('기본 서식을 골라 요약하면 그 서식이 프롬프트에 들어가고, 키·모델은 그대로 저장된다', async () => {
  reset();
  summary.reset(null);
  files.set(CONFIG, JSON.stringify({ openai: { apiKey: 'sk-test-1234567890', model: 'm' } }));
  await press(find(paint(frame()), FORMAT + ' ▾'));
  await act(lastMenu().find(i => i.label === '[<ISSUE-KEY>] <subject>').id);
  assert.equal(saved().format, '[<ISSUE-KEY>] <subject>');
  assert.equal(saved().openai.model, 'm');
  assert.deepEqual(saved().formats, summary.DEFAULT_FORMATS, '고르면 기본 서식 목록이 그대로 저장된다');

  await press(find(paint(frame()), t('ui.autoSummary')));
  const sys = httpCalls[0].body.messages.find(m => m.role === 'system').content;
  assert.match(sys, /Required format:\n\[<ISSUE-KEY>\] <subject>/);
});

test('기본 서식을 모두 지우면 다시 살아나지 않는다', async () => {
  reset();
  summary.reset(null);
  files.clear();
  for (let n = summary.DEFAULT_FORMATS.length; n > 0; n--) {
    await press(find(paint(frame()), FORMAT + ' ▾'));
    const remove = lastMenu().find(i => i.id === 'summary_format_remove');
    await act(remove.children[0].id);
  }
  assert.deepEqual(saved().formats, []);
  // 새로 시작한 창(캐시 없음)이 같은 파일을 읽어도 빈 목록이다.
  summary.reset(null);
  await press(find(paint(frame()), FORMAT + ' ▾'));
  assert.equal(lastMenu().find(i => i.id === 'summary_format_remove').enabled, false);
});

// ── 서식 미리보기 툴팁 ──

test('드롭다운에 마우스를 올리면 고른 서식 전문을 줄바꿈 그대로 툴팁으로 보인다', async () => {
  const fmt = '<type>(<scope>): <subject>' + String.fromCharCode(10, 10) + '- <change>';
  reset({ formats: [fmt], format: fmt });
  const at = find(paint(frame()), FORMAT + ': ');
  await hoverAt(at);
  assert.equal(lastTip(), t('summary.format.tooltipTitle') + String.fromCharCode(10, 10) + fmt);
});

test('"서식 없음"이면 최근 커밋을 따른다고 알린다', async () => {
  reset();
  await hoverAt(find(paint(frame()), FORMAT + ' ▾'));
  assert.equal(lastTip(), t('summary.format.tooltipNone'));
});

test('버튼을 벗어나거나 눌러 메뉴를 열면 툴팁을 지운다', async () => {
  reset({ formats: ['fix: x'], format: 'fix: x' });
  const at = find(paint(frame()), FORMAT + ': ');
  await hoverAt(at);
  assert.match(lastTip(), /fix: x/);
  await hoverAt({ col: 1, row: ROWS - 1 });
  assert.equal(lastTip(), '', '벗어나면 지워야 한다');

  await hoverAt(at);
  assert.match(lastTip(), /fix: x/);
  await press(at);
  frame();
  assert.equal(lastTip(), '', '메뉴가 뜨면 툴팁이 메뉴를 가리면 안 된다');
});

test('다른 서식을 고르면 다음 호버에서 새 서식을 보인다', async () => {
  reset({ formats: ['a: 1', 'b: 2'], format: 'a: 1' });
  const at = find(paint(frame()), FORMAT + ': ');
  await press(at);
  await act(lastMenu().find(i => i.label === 'b: 2').id);
  await hoverAt(find(paint(frame()), FORMAT + ': '));
  assert.match(lastTip(), /b: 2$/);
});
