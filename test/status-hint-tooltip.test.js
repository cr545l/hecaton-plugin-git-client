// Status(왼쪽) 패널 호버 → 호스트 툴팁 검증.
//
// 호스트가 window.set_tooltip 을 주면 패널 줄 요약은 툴팁으로 띄우고 힌트바에는 쓰지 않는다.
// 힌트바는 리비전 요약 자리라, 패널 위로 마우스가 지나갈 때마다 바뀌면 안 된다.
// (툴팁이 없는 호스트의 힌트바 폴백은 status-hint-branch.test.js 가 검증한다.)
const test = require('node:test');
const assert = require('node:assert/strict');

const tips = [];
global.hecaton = {
  fs: {}, process: {}, terminal: {},
  window: {
    set_title: () => Promise.resolve(),
    set_tooltip: ({ text }) => { tips.push(text); return Promise.resolve({}); },
  },
  initialState: { cols: 140, rows: 40 },
  on: () => {},
  scroll: {
    region: () => Promise.resolve({ ok: true }),
    set: () => Promise.resolve({}),
    remove: () => Promise.resolve({}),
  },
};

const { state, ui } = require('../state');
const { render } = require('../render');
const tooltip = require('../tooltip');
const { stripAnsi } = require('../text');

const TERM_ROWS = 40;

const _origWrite = process.stdout.write.bind(process.stdout);
function captureRender() {
  const frame = [];
  process.stdout.write = (s) => { frame.push(String(s)); return true; };
  try { render(); } finally { process.stdout.write = _origWrite; }
  return frame.join('');
}

function hintLine(frame) {
  const marker = '\x1b[' + TERM_ROWS + ';1H';
  const idx = frame.lastIndexOf(marker);
  assert.ok(idx >= 0, '힌트바 행이 그려져야 한다');
  const rest = frame.substring(idx + marker.length);
  const next = rest.search(/\x1b\[\d+;\d+H/);
  return stripAnsi(next >= 0 ? rest.substring(0, next) : rest);
}

function setup(over) {
  tips.length = 0;
  tooltip.reset();
  state.loading = false; state.isGitRepo = true; state.gitNotFound = false;
  state.operationState = null; state.minimized = false; state.error = null;
  state.conflictView = null; state.mode = 'normal';
  state.refreshing = false; state.logLoading = false; state.logLoadingMore = false;
  state.freshTimeWindowMode = false;
  state.rightView = 'diff';
  state.branch = 'main';
  state.branches = [
    { name: 'main', isCurrent: true, upstream: 'origin/main', ahead: 0, behind: 0, upstreamGone: false },
    { name: 'develop', isCurrent: false, upstream: 'origin/develop', ahead: 3, behind: 4, upstreamGone: false },
  ];
  state.remoteBranches = ['origin/main', 'origin/develop'];
  state.remotes = ['origin'];
  state.stashes = [];
  state.worktrees = [{ path: 'C:/repo', branch: 'main', isMain: true, isCurrent: true }];
  state.isLinkedWorktree = false; state.ahead = 0; state.behind = 0;
  state.staged = []; state.unstaged = []; state.untracked = []; state.ignored = [];
  state.selectedFiles = new Set();
  state.diffLines = []; state.currentDiffFile = null;
  ui.termCols = 140; ui.termRows = TERM_ROWS; ui.cellW = 8; ui.cellH = 16;
  ui.collapsedSections = {}; ui.collapsedGroups = {};
  ui.leftPanelScrollOffset = 0; ui.leftPanelActiveBranch = null;
  ui.leftPanelCollapsed = false; ui.pinnedBranches = [];
  ui.hoveredLeftPanelRow = -1; ui.hoveredLogRow = -1;
  ui.dragging = null; ui.branchDragSource = null; ui.branchDropTarget = null;
  Object.assign(state, over || {});
}

function hover(match) {
  captureRender();
  const row = ui.leftPanelClickMap.findIndex(e => e && match(e));
  assert.ok(row >= 0, '대상 줄을 찾지 못했다');
  ui.hoveredLeftPanelRow = row;
  return hintLine(captureRender());
}

test('맨 윗줄 현재 브랜치 호버 → 요약은 툴팁으로, 힌트바에는 쓰지 않는다', () => {
  setup({ ahead: 2, behind: 1 });
  const hint = hover(e => e.action === 'goto-branch' && e.branch === 'main');

  const tip = tips[tips.length - 1];
  assert.match(tip, /main/);
  assert.match(tip, /origin\/main/);
  assert.match(tip, /push ↑2/);
  assert.match(tip, /pull ↓1/);
  assert.doesNotMatch(tip, /\x1b\[/, '툴팁 글자에 ANSI 가 섞이면 안 된다');
  assert.doesNotMatch(hint, /origin\/main|push ↑2/, '힌트바에는 브랜치 요약이 나오면 안 된다');
});

test('다른 브랜치 줄로 옮기면 그 줄의 요약으로 바뀐다', () => {
  setup();
  hover(e => e.action === 'goto-branch' && e.branch === 'main');
  hover(e => e.action === 'goto-branch' && e.branch === 'develop');

  assert.match(tips[tips.length - 1], /develop.*origin\/develop/);
});

test('같은 줄에 머무르면 툴팁을 다시 보내지 않는다', () => {
  setup();
  hover(e => e.action === 'goto-branch' && e.branch === 'main');
  const sent = tips.length;
  captureRender();
  captureRender();

  assert.equal(tips.length, sent, '같은 글자를 반복해 보내면 IPC 가 늘어난다');
});

test('호버가 풀리면 툴팁을 지운다', () => {
  setup();
  hover(e => e.action === 'goto-branch' && e.branch === 'main');
  ui.hoveredLeftPanelRow = -1;
  captureRender();

  assert.equal(tips[tips.length - 1], '');
});

test('최소화되면 툴팁을 지운다', () => {
  setup();
  hover(e => e.action === 'goto-branch' && e.branch === 'main');
  state.minimized = true;
  captureRender();
  state.minimized = false;

  assert.equal(tips[tips.length - 1], '');
});
