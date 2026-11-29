// 커밋 줄의 "자동 요약" 버튼 — 변경점을 LLM(OpenAI)으로 요약해 커밋 메시지를 채운다.
//
// 버튼은 amend 토글 오른쪽에 그려지고, 왼쪽 클릭은 요약 실행, 오른쪽 클릭은 설정 메뉴다.
// 화면에서 글자를 찾아 그 칸을 누르는 식으로 본다 — 그린 자리와 클릭 존이 어긋나면 여기서 걸린다.
// 네트워크는 hecaton.http.post 를 가로채 흉내 낸다. 실제 OpenAI 호출은 하지 않는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const COLS = 140, ROWS = 36;

const gitCalls = [];
const httpCalls = [];
const menus = [];
const dialogs = [];
const written = [];
let httpResult = null;
const fetchCalls = [];
// SSE 응답을 흉내 낸다. chunks 는 바이트 조각(문자열이면 UTF-8 로 바꾼다)이고, between(i) 는 i번째 조각을
// 내주기 직전에 불린다 — 받는 도중의 화면·사용자 입력을 끼워 넣는 자리다.
function sseFetch(chunks, { status = 200, between } = {}) {
  return async (url, init) => {
    fetchCalls.push({ url, init });
    let i = 0;
    const bytes = chunks.map(c => (typeof c === 'string' ? Buffer.from(c, 'utf8') : c));
    return {
      ok: status >= 200 && status < 300, status,
      text: async () => Buffer.concat(bytes).toString('utf8'),
      body: {
        getReader: () => ({
          read: async () => {
            if (between) await between(i);
            if (i >= bytes.length) return { done: true, value: undefined };
            return { done: false, value: new Uint8Array(bytes[i++]) };
          },
          cancel: async () => {},
        }),
      },
    };
  };
}
const sseDelta = (text) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n';
let gitStdout = () => '';
global.hecaton = {
  fs: {
    read_file: async () => ({ ok: false }),
    mkdir: async () => ({ ok: true }),
    write_file: async (p) => { written.push(p); return { ok: true }; },
  },
  env: { get: async () => ({ value: 'C:/data/git-client' }), get_home: async () => ({ path: 'C:/home' }) },
  terminal: {}, window: { set_title: async () => ({}), set_mouse_shape: async () => ({}) },
  process: {
    exec: async (p) => { gitCalls.push(p); return { ok: true, exit_code: 0, stdout: gitStdout(p.args), stderr: '' }; },
    spawn: async (p) => { gitCalls.push(p); return { ok: false }; },
  },
  http: { post: async (p) => { httpCalls.push(p); return typeof httpResult === 'function' ? httpResult(p) : httpResult; } },
  initialState: { cols: COLS, rows: ROWS }, on: () => {},
  menu: { show: async (p) => { menus.push(p); return {}; } },
  dialog: { show: async (p) => { dialogs.push(p); return {}; } },
};
require('./helpers/git-mutation-host');
// 읽기도 exec 목으로 보낸다(운영에서는 spawn 스트림을 쓴다 — git-process.test.js 가 따로 본다).
require('../git-process').read = params => require('../permissions').execGit(params);

const { state, ui } = require('../state');
const { render } = require('../render');
const { handleMouseData, handleContextMenuRequest } = require('../input');
const { handleContextMenuAction, handleDialogResult } = require('../context-menu');
const { isWide } = require('../text');
const { t } = require('../i18n');
const summary = require('../commit-summary');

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

const LABEL = t('ui.autoSummary');
const DIFF = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';

function reset(config) {
  gitCalls.length = 0; httpCalls.length = 0; menus.length = 0; dialogs.length = 0; written.length = 0;
  httpResult = { ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: 'fix: 오타 수정' } }] }) };
  gitStdout = (args) => (args.includes('--stat') ? ' a.txt | 2 +-\n' : args.includes('log') ? '이전 커밋\n' : args.includes('diff') ? DIFF : 'abc\n');
  summary.reset(config === undefined ? { openai: { apiKey: 'sk-test-1234567890' } } : config);
  // 기본은 스트리밍 없이(http.post 폴백) — 실제 fetch 로 바깥에 나가면 안 된다. 스트리밍 테스트가 따로 끼운다.
  fetchCalls.length = 0;
  summary.setFetch(null);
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
    hoveredCommitButton: false, hoveredCommitAmend: false, hoveredCommitClear: false, hoveredCommitSummary: false,
  });
}

test('자동 요약 버튼은 amend 토글 오른쪽에 그려지고 클릭 존이 그 칸을 가리킨다', () => {
  reset();
  const screen = paint(frame());
  const btn = find(screen, LABEL);
  const amend = find(screen, t('ui.amendLastCommit').trim());
  assert.ok(btn, '버튼이 그려져야 한다');
  assert.ok(amend && btn.row === amend.row && btn.col > amend.col, 'amend 토글과 같은 줄 오른쪽이어야 한다');
  const z = ui.commitSummaryZone;
  assert.ok(z, '클릭 존이 있어야 한다');
  assert.equal(z.row, btn.row);
  assert.ok(z.colStart <= btn.col && btn.col <= z.colEnd);
  assert.ok(z.colStart > ui.commitAmendZone.colEnd, 'amend 토글의 존과 겹치면 안 된다');
});

test('히스토리 탭처럼 커밋 영역이 없으면 존도 없다', () => {
  reset();
  state.rightView = 'log';
  frame();
  assert.equal(ui.commitSummaryZone, null);
});

test('패널이 좁아 버튼이 다 들어가지 않으면 그리지 않는다', () => {
  reset();
  ui.termCols = 60;
  const screen = paint(frame());
  if (ui.commitSummaryZone) {
    // 들어갈 만큼 넓게 잡혔다면 글자도 온전히 있어야 한다.
    assert.ok(find(screen, LABEL));
  } else {
    assert.equal(find(screen, LABEL), null, '잘린 버튼을 남기면 안 된다');
  }
});

test('누르면 스테이지된 변경을 보내고 받은 메시지로 커밋 모드에 들어간다', async () => {
  reset();
  await press(find(paint(frame()), LABEL));
  assert.equal(httpCalls.length, 1, '요청이 한 번 나가야 한다');
  const req = httpCalls[0];
  assert.equal(req.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(req.headers.Authorization, 'Bearer sk-test-1234567890');
  assert.equal(req.body.model, summary.DEFAULT_MODEL);
  const user = req.body.messages.find(m => m.role === 'user').content;
  assert.match(user, /\+new/, 'diff 가 실려야 한다');
  assert.match(user, /이전 커밋/, '최근 커밋 제목이 실려야 한다');
  const diffCall = gitCalls.find(c => c.args.includes('diff') && !c.args.includes('--stat'));
  assert.ok(diffCall.args.includes('--cached'), '스테이지된 변경을 읽어야 한다');
  assert.equal(diffCall.args.includes('HEAD~1'), false);
  assert.equal(state.mode, 'commit');
  assert.equal(state.commitMsg, 'fix: 오타 수정');
  assert.equal(state.commitCursor, state.commitMsg.length);
  assert.equal(summary.isBusy(), false);
});

test('마지막 커밋 수정 중이면 부모 대비 커밋 전체를 요약한다', async () => {
  reset();
  state.staged = [];
  state.mode = 'commit'; state.commitAmend = true; state.commitMsg = '이전 메시지'; state.commitCursor = 6;
  await press(find(paint(frame()), LABEL));
  const diffCall = gitCalls.find(c => c.args.includes('diff') && !c.args.includes('--stat'));
  assert.ok(diffCall.args.includes('HEAD~1'), 'amend 는 HEAD~1 과 견준다');
  assert.equal(state.commitMsg, 'fix: 오타 수정');
  assert.equal(state.commitAmend, true, 'amend 상태는 그대로여야 한다');
});

test('스테이지가 비어 있으면 작업 트리 변경과 새 파일 이름을 보낸다', async () => {
  reset();
  state.staged = [];
  state.unstaged = [{ file: 'a.txt', status: 'M' }];
  state.untracked = [{ file: 'new-file.js', status: '?' }];
  assert.equal(summary.blockedReason(), null);
  await press(find(paint(frame()), LABEL));
  assert.equal(httpCalls.length, 1);
  const diffCall = gitCalls.find(c => c.args.includes('diff') && !c.args.includes('--stat'));
  assert.equal(diffCall.args.includes('--cached'), false, '작업 트리를 읽어야 한다');
  const user = httpCalls[0].body.messages.find(m => m.role === 'user').content;
  assert.match(user, /\+new/);
  assert.match(user, /new-file\.js/, '새 파일 이름이 실려야 한다');
  assert.equal(state.commitMsg, 'fix: 오타 수정');
});

test('변경이 하나도 없으면 요청하지 않는다', async () => {
  reset();
  state.staged = [];
  assert.ok(summary.blockedReason());
  const screen = paint(frame());
  await press(find(screen, LABEL));
  assert.equal(httpCalls.length, 0);
  assert.equal(state.mode, 'normal');
});

test('키가 없으면 키 입력창을 열고, 저장하면 곧바로 요약한다', async () => {
  reset({});
  await press(find(paint(frame()), LABEL));
  assert.equal(httpCalls.length, 0, '키 없이 요청하면 안 된다');
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].type, 'input');
  assert.equal(dialogs[0].defaultValue, '', '입력창에 키를 미리 채우지 않는다');

  await quiet(() => handleDialogResult({ button_id: 'ok', value: '  sk-new-key-0000  ' }));
  assert.equal(written.length, 1, '설정 파일에 저장해야 한다');
  assert.match(written[0].path.replace(/\\/g, '/'), /^C:\/data\/git-client\/llm\.json$/, '저장소 폴더가 아니라 전역 데이터 폴더에 둔다');
  assert.equal(JSON.parse(written[0].content).openai.apiKey, 'sk-new-key-0000');
  assert.equal(httpCalls.length, 1, '저장 뒤 요약으로 이어져야 한다');
  assert.equal(httpCalls[0].headers.Authorization, 'Bearer sk-new-key-0000');
  assert.equal(state.commitMsg, 'fix: 오타 수정');
});

test('키 입력을 취소하면 아무 일도 일어나지 않는다', async () => {
  reset({});
  await press(find(paint(frame()), LABEL));
  await quiet(() => handleDialogResult({ button_id: 'cancel', value: 'sk-ignored' }));
  assert.equal(written.length, 0);
  assert.equal(httpCalls.length, 0);
});

test('오른쪽 클릭하면 설정 메뉴가 뜨고 키는 가려서 보여 준다', async () => {
  reset();
  const btn = find(paint(frame()), LABEL);
  await quiet(() => handleContextMenuRequest(btn.col, btn.row));
  assert.equal(menus.length, 1);
  const items = menus[0].items;
  const ids = items.map(i => i.id).filter(Boolean);
  assert.deepEqual(ids, ['summary_info', 'summary_set_key', 'summary_set_model', 'summary_clear_key']);
  const info = items[0].label;
  assert.match(info, /OpenAI/);
  assert.equal(info.includes('sk-test-1234567890'), false, '키 전문을 메뉴에 내면 안 된다');
  assert.match(info, /7890$/);
  assert.equal(httpCalls.length, 0, '오른쪽 클릭은 요약을 실행하지 않는다');
});

test('메뉴에서 모델을 바꾸면 다음 요청에 쓰인다', async () => {
  reset();
  await quiet(() => handleContextMenuAction('summary_set_model'));
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].defaultValue, summary.DEFAULT_MODEL);
  await quiet(() => handleDialogResult({ button_id: 'ok', value: 'gpt-custom' }));
  await press(find(paint(frame()), LABEL));
  assert.equal(httpCalls[0].body.model, 'gpt-custom');
});

test('메뉴에서 키를 지우면 저장되고 다음 클릭은 다시 키를 묻는다', async () => {
  reset();
  await quiet(() => handleContextMenuAction('summary_clear_key'));
  assert.equal(JSON.parse(written[0].content).openai.apiKey, '');
  await press(find(paint(frame()), LABEL));
  assert.equal(httpCalls.length, 0);
  assert.equal(dialogs.length, 1);
});

test('요청이 실패하면 메시지를 건드리지 않고 오류를 알린다', async () => {
  reset();
  state.mode = 'commit'; state.commitMsg = '쓰던 글'; state.commitCursor = 4;
  httpResult = { ok: true, status: 401, body: JSON.stringify({ error: { message: 'Incorrect API key' } }) };
  await press(find(paint(frame()), LABEL));
  assert.equal(state.commitMsg, '쓰던 글');
  assert.ok(state.operationError, '오류 창이 떠야 한다');
  assert.equal(state.operationError.message, t('summary.invalidKey'));
  assert.equal(summary.isBusy(), false, '실패해도 버튼이 눌린 채 남으면 안 된다');
});

test('기다리는 동안 메시지를 고치면 덮어쓰지 않는다', async () => {
  reset();
  state.mode = 'commit';
  httpResult = async () => {
    state.commitMsg = '직접 쓴 메시지';
    return { ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: 'feat: 요약' } }] }) };
  };
  await press(find(paint(frame()), LABEL));
  assert.equal(state.commitMsg, '직접 쓴 메시지');
});

test('요청이 도는 동안 버튼은 눌린 모양이고 git 쓰기 작업으로 잡히지 않는다', async () => {
  reset();
  let release;
  let seen = null;
  httpResult = () => new Promise(resolve => { release = resolve; });
  const btn = find(paint(frame()), LABEL);
  await press(btn);
  seen = { busy: summary.isBusy(), spinnerActive: state.spinnerActive, frame: frame() };
  release({ ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: 'done' } }] }) });
  await quiet(async () => {});
  assert.equal(seen.busy, true);
  assert.equal(seen.spinnerActive, false, '스테이징·fetch 를 막으면 안 된다');
  assert.match(seen.frame, /\x1b\[7m|\x1b\[[0-9;]*;7m/, '눌린(반전) 모양이어야 한다');
  assert.equal(summary.isBusy(), false);
  assert.equal(state.commitMsg, 'done');
});

// ── 스트리밍 ──

test('스트리밍으로 받는 글이 오는 대로 메시지 칸에 채워진다', async () => {
  reset();
  const seen = [];
  summary.setFetch(sseFetch(
    [sseDelta('fix: '), sseDelta('오타 '), sseDelta('수정'), 'data: [DONE]\n\n'],
    { between: () => { seen.push({ msg: state.commitMsg, mode: state.mode, busy: summary.isBusy() }); } },
  ));
  await press(find(paint(frame()), LABEL));
  assert.equal(fetchCalls.length, 1);
  assert.equal(httpCalls.length, 0, '스트리밍이 되면 http.post 는 쓰지 않는다');
  const init = fetchCalls[0].init;
  assert.equal(fetchCalls[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(init.headers.Authorization, 'Bearer sk-test-1234567890');
  assert.equal(JSON.parse(init.body).stream, true);
  // 조각 넷([DONE] 포함)과 끝 신호 — 읽기는 다섯 번이고, 각 읽기 직전의 칸 내용이다.
  assert.deepEqual(seen.map(s => s.msg), ['', 'fix: ', 'fix: 오타 ', 'fix: 오타 수정', 'fix: 오타 수정'], '조각마다 칸이 자라야 한다');
  assert.equal(seen[1].mode, 'commit', '첫 조각에서 커밋 모드로 들어간다');
  assert.equal(seen[3].busy, true, '받는 동안은 버튼이 눌려 있다');
  assert.equal(state.commitMsg, 'fix: 오타 수정');
  assert.equal(state.commitCursor, state.commitMsg.length);
  assert.equal(summary.isBusy(), false);
});

test('조각 경계에서 줄이나 한글 한 글자가 끊겨 와도 깨지지 않는다', async () => {
  reset();
  const whole = Buffer.from(sseDelta('한글 메시지') + sseDelta(' 끝') + 'data: [DONE]\n\n', 'utf8');
  // 3바이트씩 자르면 줄 중간과 한글 바이트 중간이 모두 걸린다.
  const pieces = [];
  for (let i = 0; i < whole.length; i += 3) pieces.push(whole.subarray(i, i + 3));
  summary.setFetch(sseFetch(pieces));
  await press(find(paint(frame()), LABEL));
  assert.equal(state.commitMsg, '한글 메시지 끝');
});

test('받는 도중에 메시지를 고치면 거기서 멈추고 고친 글을 둔다', async () => {
  reset();
  summary.setFetch(sseFetch(
    [sseDelta('feat: '), sseDelta('요약'), sseDelta(' 더'), 'data: [DONE]\n\n'],
    { between: (i) => { if (i === 2) state.commitMsg = 'feat: 직접 고침'; } },
  ));
  await press(find(paint(frame()), LABEL));
  assert.equal(state.commitMsg, 'feat: 직접 고침');
  assert.equal(summary.isBusy(), false);
});

test('받는 도중에 커밋 모드를 나가면 다시 끌고 들어가지 않는다', async () => {
  reset();
  summary.setFetch(sseFetch(
    [sseDelta('feat: '), sseDelta('요약'), 'data: [DONE]\n\n'],
    { between: (i) => { if (i === 1) state.mode = 'normal'; } },
  ));
  await press(find(paint(frame()), LABEL));
  assert.equal(state.mode, 'normal');
  assert.equal(state.commitMsg, 'feat: ');
});

test('받는 도중에 오류가 오면 누르기 전의 메시지로 되돌리고 알린다', async () => {
  reset();
  state.mode = 'commit'; state.commitMsg = ''; state.commitCursor = 0;
  summary.setFetch(sseFetch([sseDelta('feat: 쓰다 만'), 'data: ' + JSON.stringify({ error: { message: 'overloaded' } }) + '\n\n']));
  await press(find(paint(frame()), LABEL));
  assert.equal(state.commitMsg, '');
  assert.ok(state.operationError);
  assert.match(state.operationError.message, /overloaded/);
});

test('스트리밍 요청이 401 이면 키 오류로 알리고 다시 보내지 않는다', async () => {
  reset();
  summary.setFetch(sseFetch([JSON.stringify({ error: { message: 'Incorrect API key' } })], { status: 401 }));
  await press(find(paint(frame()), LABEL));
  assert.equal(state.operationError.message, t('summary.invalidKey'));
  assert.equal(httpCalls.length, 0);
});

test('fetch 가 연결조차 못 하면 http.post 로 한 번에 받는다', async () => {
  reset();
  summary.setFetch(async () => { throw new TypeError('fetch failed'); });
  await press(find(paint(frame()), LABEL));
  assert.equal(httpCalls.length, 1);
  assert.equal(httpCalls[0].body.stream, undefined, '폴백은 스트리밍을 요청하지 않는다');
  assert.equal(state.commitMsg, 'fix: 오타 수정');
});

// ── 순수 함수 ──

test('trimDiff 는 큰 파일을 잘라 다른 파일이 밀려나지 않게 한다', () => {
  const big = 'diff --git a/big b/big\n' + '+x\n'.repeat(5000);
  const small = 'diff --git a/small b/small\n+hello\n';
  const out = summary.trimDiff(big + small, 200, 1000);
  assert.match(out, /truncated/);
  assert.match(out, /\+hello/, '작은 파일은 남아야 한다');
  assert.ok(out.length < 1000);
});

test('trimDiff 는 전체 한도를 넘는 파일을 빼고 그 수를 적는다', () => {
  const file = (n) => `diff --git a/f${n} b/f${n}\n` + '+y\n'.repeat(40);
  const out = summary.trimDiff(file(1) + file(2) + file(3), 1000, 300);
  assert.match(out, /a\/f1/);
  assert.match(out, /more file\(s\) omitted/);
});

test('cleanMessage 는 코드 울타리와 감싼 따옴표를 걷어 낸다', () => {
  assert.equal(summary.cleanMessage('```\nfix: a\n\n- b\n```'), 'fix: a\n\n- b');
  assert.equal(summary.cleanMessage('"fix: a"'), 'fix: a');
  assert.equal(summary.cleanMessage('fix: "a" 처리'), 'fix: "a" 처리');
});

test('parseCompletion 은 실패 종류를 가려 알린다', () => {
  assert.equal(summary.parseCompletion({ ok: false, error_code: 'access_denied' }).error, t('summary.networkDenied'));
  assert.equal(summary.parseCompletion({ status: 401, body: '{}' }).error, t('summary.invalidKey'));
  assert.match(summary.parseCompletion({ status: 429, body: JSON.stringify({ error: { message: 'Rate limit' } }) }).error, /Rate limit/);
  assert.match(summary.parseCompletion({ status: 500, body: 'oops' }).error, /HTTP 500/);
  assert.equal(summary.parseCompletion({ status: 200, body: JSON.stringify({ choices: [{ message: { content: '  ' } }] }) }).error, t('summary.emptyResponse'));
  assert.equal(summary.parseCompletion({ status: 200, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) }).message, 'ok');
});

test('maskKey 는 끝 네 글자만 남긴다', () => {
  assert.equal(summary.maskKey(''), '');
  assert.equal(summary.maskKey('short'), '••••');
  assert.equal(summary.maskKey('sk-abcdefgh1234'), 'sk-…1234');
});
