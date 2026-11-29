// 커밋 메시지 영역 — 긴 줄을 "…" 로 자르지 않고 접어서 보여 주고, 넘치면 휠로 넘기며,
// 위 구분선을 끌어 높이를 바꾼다.
//
// 화면을 실제로 그려 그 칸을 누르고 굴리는 식으로 본다 — 그린 자리와 입력 판정이 어긋나면 여기서 걸린다.
const test = require('node:test');
const assert = require('node:assert/strict');
const COLS = 140, ROWS = 36;

global.hecaton = {
  fs: { read_file: async () => ({ ok: false }), mkdir: async () => ({ ok: true }), write_file: async () => ({ ok: true }) },
  env: { get: async () => ({ value: 'C:/data/git-client' }), get_home: async () => ({ path: 'C:/home' }) },
  terminal: {}, window: { set_title: async () => ({}), set_mouse_shape: async () => ({}) },
  process: {
    exec: async () => ({ ok: true, exit_code: 0, stdout: '', stderr: '' }),
    spawn: async () => ({ ok: false }),
  },
  http: { post: async () => ({ ok: false }) },
  initialState: { cols: COLS, rows: ROWS }, on: () => {},
  menu: { show: async () => ({}) },
  dialog: { show: async () => ({}) },
};
require('./helpers/git-mutation-host');
require('../git-process').read = params => require('../permissions').execGit(params);

const { state, ui } = require('../state');
const { render } = require('../render');
const { handleMouseData, handleKey } = require('../input');
const { isWide } = require('../text');
const { CSI } = require('../ansi');
const commitWrap = require('../commit-wrap');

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
// 메시지 영역의 i번째 줄에 그려진 글자(패널 폭만큼).
function msgRowText(screen, i) {
  const cells = screen.get(ui.commitInputRow + i) || new Map();
  let s = '';
  for (let c = ui.commitInputColStart; c <= ui.commitInputColEnd; c++) if (cells.has(c)) s += cells.get(c);
  return s;
}
function msgAreaText(screen) {
  let s = '';
  for (let i = 0; i < ui.commitMsgVisibleLines; i++) s += msgRowText(screen, i) + '\n';
  return s;
}
const wheel = (down, col, row) => quiet(() => handleMouseData(`\x1b[<${down ? 65 : 64};${col};${row}M`));
const click = (col, row) => quiet(() => handleMouseData(`\x1b[<0;${col};${row}M\x1b[<0;${col};${row}m`));

function reset(msg) {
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
    mode: 'commit', commitMsg: msg, commitCursor: msg.length, commitAmend: false,
  });
  Object.assign(ui, {
    termCols: COLS, termRows: ROWS, cellW: 8, cellH: 16,
    collapsedSections: {}, collapsedGroups: {}, collapsedFileDirs: {}, fileTreeView: false,
    leftPanelCollapsed: false, middlePanelCollapsed: false, rightPanelCollapsed: false,
    leftPanelScrollOffset: 0, hoveredTitleZoneIndex: -1, hoveredFileHeaderIdx: -1, hoveredFileRow: -1,
    hoveredCommitButton: false, hoveredCommitAmend: false, hoveredCommitClear: false, hoveredCommitSummary: false,
    hoveredDivider: null, dragging: null,
    commitMsgRows: 0, commitTopLine: 0, commitScrollSeen: '',
  });
}

// ── 줄바꿈 배치(순수 함수) ──

test('폭을 넘는 줄은 낱말 사이에서 접고, 낱말이 폭보다 길면 글자 단위로 접는다', () => {
  const msg = 'aaa bbb ccc';
  assert.deepEqual(commitWrap.wrap(msg, 8).map(r => msg.substring(r.start, r.end)), ['aaa bbb ', 'ccc']);
  const long = 'x'.repeat(25);
  assert.deepEqual(commitWrap.wrap(long, 10).map(r => r.end - r.start), [10, 10, 5]);
});

test('한글은 두 칸으로 세어 접고, 빈 줄과 줄바꿈 문자는 그대로 줄이 된다', () => {
  const msg = '가나다라마\n\nab';
  const rows = commitWrap.wrap(msg, 6);
  assert.deepEqual(rows.map(r => msg.substring(r.start, r.end)), ['가나다', '라마', '', 'ab']);
  assert.deepEqual(rows.map(r => r.hard), [false, true, true, true]);
});

test('접힌 자리의 커서는 다음 줄 맨 앞으로 친다', () => {
  const rows = commitWrap.wrap('x'.repeat(25), 10);
  assert.equal(commitWrap.rowOf(rows, 9), 0);
  assert.equal(commitWrap.rowOf(rows, 10), 1);
  assert.equal(commitWrap.rowOf(rows, 25), 2, '메시지 끝은 마지막 줄');
});

// ── 화면 ──

test('긴 한 줄 메시지는 "…" 없이 여러 줄로 접혀 전부 보인다', () => {
  const words = Array.from({ length: 40 }, (_, i) => 'word' + i).join(' ');
  reset(words);
  const screen = paint(frame());
  assert.ok(ui.commitMsgVisibleLines > 1, '내용에 맞춰 영역이 자라야 한다');
  const text = msgAreaText(screen);
  assert.equal(text.includes('\u2026'), false, '말줄임표로 자르면 안 된다');
  assert.ok(text.includes('word0') && text.includes('word39'), '처음과 끝이 모두 보여야 한다');
});

test('영역보다 긴 메시지는 휠로 넘기고, 다시 그려도 넘긴 자리를 지킨다', async () => {
  const msg = Array.from({ length: 60 }, (_, i) => 'line' + i).join('\n');
  reset(msg);
  let screen = paint(frame());
  const visible = ui.commitMsgVisibleLines;
  assert.ok(ui.commitTotalRows > visible, '넘치는 상황이어야 한다');
  assert.ok(msgAreaText(screen).includes('line59'), '처음에는 커서(끝)를 따라간다');
  const topBefore = ui.commitTopLine;

  const col = ui.commitInputColStart + 5, row = ui.commitInputRow;
  const diffBefore = state.diffScrollOffset;
  await wheel(false, col, row);
  assert.ok(ui.commitTopLine < topBefore, '위로 굴리면 위쪽 줄이 나온다');
  const top = ui.commitTopLine;
  screen = paint(frame());
  assert.equal(ui.commitTopLine, top, '다시 그려도 커서 쪽으로 되돌아가면 안 된다');
  assert.ok(msgRowText(screen, 0).includes('line' + top), '맨 위 줄이 스크롤 자리와 맞아야 한다');
  assert.equal(ui.imeCursor, null, '커서 줄이 화면 밖이면 IME 커서를 두지 않는다');
  assert.equal(state.diffScrollOffset, diffBefore, '휠이 위의 차이 영역으로 새면 안 된다');

  for (let i = 0; i < 40; i++) await wheel(false, col, row);
  assert.equal(ui.commitTopLine, 0, '맨 위에서 멈춘다');
  for (let i = 0; i < 80; i++) await wheel(true, col, row);
  assert.equal(ui.commitTopLine, ui.commitTotalRows - visible, '맨 아래에서 멈춘다');
});

test('넘긴 뒤 글자를 치면 커서 줄로 돌아온다', async () => {
  const msg = Array.from({ length: 60 }, (_, i) => 'line' + i).join('\n');
  reset(msg);
  frame();
  ui.commitTopLine = 0;
  frame();
  assert.equal(ui.commitTopLine, 0);
  await quiet(() => handleKey('z'));
  const screen = paint(frame());
  assert.ok(msgAreaText(screen).includes('line59z'), '입력한 자리가 보여야 한다');
  assert.ok(ui.imeCursor);
});

test('위/아래 화살표는 접힌 화면 줄 단위로 움직인다', async () => {
  reset('x'.repeat(10));
  frame();
  const w = ui.commitWrapW;
  reset('a'.repeat(w) + 'b'.repeat(w) + 'c'.repeat(5));
  frame();
  assert.equal(ui.commitTotalRows, 3);
  state.commitCursor = w + 3;                    // 둘째 화면 줄의 4번째 칸
  frame();
  await quiet(() => handleKey(CSI + 'A'));
  assert.equal(state.commitCursor, 3);
  await quiet(() => handleKey(CSI + 'B'));
  await quiet(() => handleKey(CSI + 'B'));
  assert.equal(state.commitCursor, 2 * w + 3);
  await quiet(() => handleKey(CSI + 'B'));
  assert.equal(state.commitCursor, 2 * w + 3, '더 내려갈 줄이 없으면 그대로');
});

test('메시지 줄을 누르면 그 글자 앞으로 커서가 간다', async () => {
  reset('first line\nsecond line');
  frame();
  await click(ui.commitInputColStart + 1 + 3, ui.commitInputRow);       // 'first' 의 's' 위
  assert.equal(state.commitCursor, 3);
  frame();
  await click(ui.commitInputColStart + 1 + 6, ui.commitInputRow + 1);   // 'second' 뒤 공백 위
  assert.equal(state.commitCursor, 'first line\n'.length + 6);
});

test('구분선을 위로 끌면 메시지 영역이 늘고, 내용이 짧아도 그 높이를 지킨다', async () => {
  reset('short');
  frame();
  assert.equal(ui.commitMsgVisibleLines, 1);
  const sep = ui.commitSeparatorRow;
  const btnRow = ui.commitButtonZone.row;
  const col = ui.commitInputColStart + 10;

  await quiet(() => handleMouseData(`\x1b[<0;${col};${sep}M`));
  assert.equal(ui.dragging, 'commit');
  await quiet(() => handleMouseData(`\x1b[<32;${col};${sep - 4}M`));
  await quiet(() => handleMouseData(`\x1b[<0;${col};${sep - 4}m`));
  assert.equal(ui.dragging, null);
  assert.equal(ui.commitMsgRows, 5);
  frame();
  assert.equal(ui.commitMsgVisibleLines, 5);
  assert.equal(ui.commitSeparatorRow, sep - 4, '구분선이 끈 자리에 있어야 한다');
  assert.equal(ui.commitButtonZone.row, btnRow, 'Commit 버튼 줄은 바닥에 그대로');

  // 커밋 모드를 벗어나도 높이는 그대로다.
  state.mode = 'normal';
  frame();
  assert.equal(ui.commitSeparatorRow, sep - 4);
});

test('구분선을 제자리에서 눌렀다 떼면 자동 높이가 고정값으로 바뀌지 않는다', async () => {
  reset('short');
  frame();
  const sep = ui.commitSeparatorRow;
  const col = ui.commitInputColStart + 10;
  await quiet(() => handleMouseData(`\x1b[<0;${col};${sep}M\x1b[<32;${col};${sep}M\x1b[<0;${col};${sep}m`));
  assert.equal(ui.commitMsgRows, 0);
});

test('끌어 키워도 위쪽 내용이 남고, 한 줄 밑으로는 줄지 않는다', async () => {
  reset('short');
  frame();
  const sep = ui.commitSeparatorRow;
  const col = ui.commitInputColStart + 10;
  await quiet(() => handleMouseData(`\x1b[<0;${col};${sep}M\x1b[<32;${col};1M\x1b[<0;${col};1m`));
  frame();
  assert.equal(ui.commitMsgVisibleLines, ui.commitMsgRowsMax);
  const bodyTop = ui.lastLayout.startRow + ui.lastLayout.titleRows + 1;
  assert.ok(ui.commitSeparatorRow - bodyTop >= 2, '차이 영역이 두 줄은 남아야 한다');

  const sep2 = ui.commitSeparatorRow;
  await quiet(() => handleMouseData(`\x1b[<0;${col};${sep2}M\x1b[<32;${col};${ROWS}M\x1b[<0;${col};${ROWS}m`));
  frame();
  assert.equal(ui.commitMsgVisibleLines, 1);
});
