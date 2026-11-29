const { readRebaseProgress } = require('./rebase-progress');
const { t } = require('./i18n');
const { state, ui, isCollapsedFileDir, toggleCollapsedFileDir, collapsedFileDirsVersion } = require('./state');
const { gitExec, gitExecChecked, gitReadJob, gitProcessSucceeded, gitStatusSplit, gitStatusPorcelain, gitStatusPaths, statusPathsFit, parseStatusPorcelain, statusSnapshotFromOutput, gitWorktreeListRaw, parseWorktreeList, gitReflogRecoveries, gitReadConflictFile, splitUpstreamRef, parseUpstreamTrack } = require('./git');

const FRESH_TIME_WINDOWS = [
  { get label() { return t('refresh.pending'); }, days: 0 },
  { get label() { return t('refresh.7Days'); },  days: 7 },
  { get label() { return t('refresh.14Days'); }, days: 14 },
  { get label() { return t('refresh.30Days'); }, days: 30 },
  { get label() { return t('refresh.60Days'); }, days: 60 },
  { get label() { return t('refresh.90Days'); }, days: 90 },
];
const FRESH_LOG_MAX_COUNT = 1000;
const perms = require('./permissions');
const coordinate = require('./coordinate');
const { calcGraphRows } = require('./graph');
const { acquireSpinner, releaseSpinner, beginPanelLoading, endPanelLoading, startSettleOp, endSettleOp } = require('./spinner');
const { applyWindowTitle } = require('./title');
const { stripDiffFileHeaders } = require('./text');
const { lineKeys, anchorOffset } = require('./scroll-anchor');

function findHeadCommitHash(commits) {
  for (const c of commits) {
    if (c.refs && (c.refs.includes('HEAD') || c.refs.startsWith('HEAD'))) {
      return c.hash;
    }
  }
  return null;
}

// Large histories need a linear-time approximation. The exact Fork-style
// reorder below repeatedly walks ancestors and becomes a visible cost once the
// initial page grows into several thousand commits.
function reorderForkStyleFast(commits) {
  if (commits.length <= 1) return commits;

  const byHash = new Map();
  for (const c of commits) byHash.set(c.hash, c);

  const headHash = findHeadCommitHash(commits);
  if (!headHash) return commits;

  const fpChain = [];
  const fpSet = new Set();
  let cur = headHash;
  while (cur && byHash.has(cur)) {
    fpChain.push(cur);
    fpSet.add(cur);
    const c = byHash.get(cur);
    cur = c.parents.length > 0 ? c.parents[0] : null;
  }

  const forkMemo = new Map();
  function firstParentFork(hash) {
    const path = [];
    let h = hash;
    let fork = null;
    while (h) {
      if (fpSet.has(h)) {
        fork = h;
        break;
      }
      if (forkMemo.has(h)) {
        fork = forkMemo.get(h);
        break;
      }
      const c = byHash.get(h);
      if (!c || c.parents.length === 0) break;
      path.push(h);
      h = c.parents[0];
    }
    for (const p of path) forkMemo.set(p, fork);
    return fork;
  }

  const branchesByFork = new Map();
  for (const c of commits) {
    if (fpSet.has(c.hash)) continue;
    const fork = firstParentFork(c.hash);
    if (!fork) continue;
    if (!branchesByFork.has(fork)) branchesByFork.set(fork, []);
    branchesByFork.get(fork).push(c);
  }

  const result = [];
  const inserted = new Set();
  for (const fpHash of fpChain) {
    const group = branchesByFork.get(fpHash);
    if (group) {
      for (const c of group) {
        if (!inserted.has(c.hash)) {
          result.push(c);
          inserted.add(c.hash);
        }
      }
    }
    if (!inserted.has(fpHash)) {
      result.push(byHash.get(fpHash));
      inserted.add(fpHash);
    }
  }

  for (const c of commits) {
    if (!inserted.has(c.hash)) result.push(c);
  }
  return result;
}

// Fork-style reorder: DFS traversal of the branch tree.
// HEAD's first-parent chain is the trunk; at each commit,
// branches that fork from it are recursively inserted before it.
function reorderForkStyle(commits) {
  if (commits.length <= 1) return commits;
  if (commits.length > 1500) return reorderForkStyleFast(commits);

  const byHash = new Map();
  for (const c of commits) byHash.set(c.hash, c);

  // Find HEAD commit
  const headHash = findHeadCommitHash(commits);
  if (!headHash) return commits;

  // Build first-parent chain from HEAD
  const fpChain = []; // ordered list of hashes on HEAD's first-parent path
  const fpSet = new Set();
  let cur = headHash;
  while (cur && byHash.has(cur)) {
    fpChain.push(cur);
    fpSet.add(cur);
    const c = byHash.get(cur);
    cur = c.parents.length > 0 ? c.parents[0] : null;
  }

  // For any commit, find its closest ancestor on a given chain (BFS up parents)
  function findAncestorIn(hash, chainSet) {
    const visited = new Set();
    const queue = [hash];
    while (queue.length > 0) {
      const h = queue.shift();
      if (visited.has(h)) continue;
      visited.add(h);
      if (chainSet.has(h)) return h;
      const c = byHash.get(h);
      if (c) {
        for (const p of c.parents) queue.push(p);
      }
    }
    return null;
  }

  // Collect all non-fp commits and group by their fork point on fpChain
  const commitSet = new Set(commits.map(c => c.hash));
  const branchTips = []; // non-fp commits that are branch tips (no child points to them as first-parent)
  const childOf = new Map(); // hash → list of commits whose first parent is hash
  for (const c of commits) {
    if (c.parents.length > 0 && byHash.has(c.parents[0])) {
      if (!childOf.has(c.parents[0])) childOf.set(c.parents[0], []);
      childOf.get(c.parents[0]).push(c.hash);
    }
  }

  // Group non-fp commits by their fork point on the fp chain
  const branchesByFork = new Map(); // fpHash → [commit objects in topo-order]
  for (const c of commits) {
    if (fpSet.has(c.hash)) continue;
    const fork = findAncestorIn(c.hash, fpSet);
    if (!fork) continue;
    if (!branchesByFork.has(fork)) branchesByFork.set(fork, []);
    branchesByFork.get(fork).push(c);
  }

  // Within each fork group, recursively sub-sort:
  // build a sub-first-parent chain for each branch tip, and nest sub-branches
  function sortBranchGroup(groupCommits) {
    if (groupCommits.length <= 1) return groupCommits;

    const groupSet = new Set(groupCommits.map(c => c.hash));

    // Find tip commits in this group (commits not referenced as first-parent by another group commit)
    const hasChild = new Set();
    for (const c of groupCommits) {
      if (c.parents.length > 0 && groupSet.has(c.parents[0])) {
        hasChild.add(c.parents[0]);
      }
    }
    const tips = groupCommits.filter(c => !hasChild.has(c.hash));

    // For each tip, collect its first-parent chain within the group
    const result = [];
    const placed = new Set();

    for (const tip of tips) {
      // Walk first-parent chain within group
      const chain = [];
      let h = tip.hash;
      while (h && groupSet.has(h) && !placed.has(h)) {
        chain.push(h);
        placed.add(h);
        const cc = byHash.get(h);
        h = cc && cc.parents.length > 0 ? cc.parents[0] : null;
      }
      // Find sub-branches: group commits whose ancestor is on this chain but not on the chain itself
      const chainSet = new Set(chain);
      const subBranches = new Map();
      for (const gc of groupCommits) {
        if (placed.has(gc.hash) || chainSet.has(gc.hash)) continue;
        const anc = findAncestorIn(gc.hash, chainSet);
        if (!anc) continue;
        if (!subBranches.has(anc)) subBranches.set(anc, []);
        subBranches.get(anc).push(gc);
      }
      // Walk chain, inserting sub-branches at fork points
      for (const ch of chain) {
        const subs = subBranches.get(ch);
        if (subs) {
          const sorted = sortBranchGroup(subs);
          for (const s of sorted) {
            if (!placed.has(s.hash)) {
              result.push(s);
              placed.add(s.hash);
            }
          }
        }
        result.push(byHash.get(ch));
      }
    }

    // Append any remaining
    for (const c of groupCommits) {
      if (!placed.has(c.hash)) result.push(c);
    }
    return result;
  }

  // Build final result: walk fp chain, insert sorted branch groups before each fp commit
  const result = [];
  const inserted = new Set();

  for (const fpHash of fpChain) {
    const group = branchesByFork.get(fpHash);
    if (group) {
      const sorted = sortBranchGroup(group);
      for (const c of sorted) {
        if (!inserted.has(c.hash)) {
          result.push(c);
          inserted.add(c.hash);
        }
      }
    }
    if (!inserted.has(fpHash)) {
      result.push(byHash.get(fpHash));
      inserted.add(fpHash);
    }
  }

  // Append remaining commits not on fp chain and not grouped
  for (const c of commits) {
    if (!inserted.has(c.hash)) {
      result.push(c);
    }
  }

  return result;
}

// Branch groups express a display preference, but merges can connect groups in
// either direction. Emit only commits whose loaded children are already placed,
// choosing the earliest preferred position among them. All parents (including
// merge parents) must stay below their children or the graph leaves open lanes
// pointing at commits it has already drawn.
function orderChildrenBeforeParents(commits) {
  const positions = new Map(commits.map((commit, index) => [commit.hash, index]));
  const childCounts = new Array(commits.length).fill(0);
  for (const commit of commits) {
    for (const parent of commit.parents) {
      const index = positions.get(parent);
      if (index !== undefined) childCounts[index]++;
    }
  }

  // A min-heap keeps the preferred order without repeatedly scanning or sorting
  // the ready commits in large histories.
  const ready = [];
  function addReady(index) {
    let slot = ready.length;
    ready.push(index);
    while (slot > 0) {
      const parent = (slot - 1) >> 1;
      if (ready[parent] < index) break;
      ready[slot] = ready[parent];
      slot = parent;
    }
    ready[slot] = index;
  }
  function takeReady() {
    const index = ready[0];
    const last = ready.pop();
    if (ready.length > 0) {
      let slot = 0;
      while (slot * 2 + 1 < ready.length) {
        let child = slot * 2 + 1;
        if (child + 1 < ready.length && ready[child + 1] < ready[child]) child++;
        if (last < ready[child]) break;
        ready[slot] = ready[child];
        slot = child;
      }
      ready[slot] = last;
    }
    return index;
  }

  for (let index = 0; index < commits.length; index++) {
    if (childCounts[index] === 0) addReady(index);
  }
  const result = [];
  while (ready.length > 0) {
    const commit = commits[takeReady()];
    result.push(commit);
    for (const parent of commit.parents) {
      const index = positions.get(parent);
      // Parents outside the loaded page still get an outgoing graph edge; they
      // do not participate in ordering the commits available on this page.
      if (index !== undefined && --childCounts[index] === 0) addReady(index);
    }
  }
  return result;
}

let refreshCount = 0;
let _diffSeq = 0;

function ensureConflictSelections(conflictView) {
  if (!conflictView) {
    ui.mergeChunkCursor = 0;
    ui.mergeChunkSelections = {};
    return;
  }

  const nextSelections = {};
  for (let i = 0; i < conflictView.chunks.length; i++) {
    if (conflictView.chunks[i].type !== 'conflict') continue;
    const sel = ui.mergeChunkSelections[i];
    if (sel === 'ours' || sel === 'theirs' || sel === 'both') {
      nextSelections[i] = sel;
    }
  }
  ui.mergeChunkSelections = nextSelections;
  const conflictIndices = conflictView.chunks
    .map((chunk, idx) => chunk.type === 'conflict' ? idx : -1)
    .filter(idx => idx >= 0);
  if (conflictIndices.length === 0) {
    ui.mergeChunkCursor = 0;
  } else if (!conflictIndices.includes(ui.mergeChunkCursor)) {
    ui.mergeChunkCursor = conflictIndices[0];
  }
}
let _logDetailSeq = 0;
let _freshDetailSeq = 0;
let _logSeq = 0;
let _logRecoverySeq = 0;
let _freshSeq = 0;
let _backgroundRefreshCount = 0;

function renderNow() {
  require('./render').render();
}

function refreshInBackground(options = {}, followup = {}) {
  if (!state.cwd) return Promise.resolve();
  _backgroundRefreshCount++;
  // followup.message 는 이 refresh가 어떤 작업에 딸린 것인지 알려 주는 이름이다
  // (예: rename 뒤의 갱신은 계속 "Rename branch..."). 이름 없는 refresh가 나중에
  // 겹쳐 들어와도 그 이름을 "Refreshing..."으로 끌어내리지 않는다 — 무슨 작업이
  // 진행 중인지가 갱신 중이라는 사실보다 중요하다.
  if (followup.message) {
    state.refreshMessage = followup.message;
  } else if (!state.refreshing || !state.refreshMessage) {
    state.refreshMessage = t('refresh.refreshing');
  }
  // 걸린 시간 표시의 기준. 겹쳐 들어온 갱신은 가장 먼저 시작한 것의 시각을 이어 쓴다.
  if (!state.refreshing) state.refreshingSince = Date.now();
  state.refreshing = true;
  // followup.settle 은 "이 갱신이 끝나야 방금 한 쓰기 작업이 화면에 반영된다"는 표시다.
  // 그때까지 목록은 작업 직전 상태 그대로이므로 새 쓰기를 받으면 안 된다 — 예를 들어
  // 커밋 직후 이 구간에 Unstage 를 누르면 이미 커밋된 53개 파일을 상대로 명령이 나간다.
  // 낙관적 갱신(applyStageToState 등)으로 목록을 이미 맞춰 둔 호출부는 넘기지 않는다.
  //
  // 막을 범위는 원래 작업이 붙잡던 자원 그대로다 — 낡는 것은 그 작업이 바꾼 부분뿐이다.
  // 리네임 뒷정리 중의 파일 목록은 낡지 않았으므로 스테이징은 그대로 열려 있어야 한다.
  // scopes 를 따로 넘기지 않으면 아직 살아 있는 원래 작업의 것을 물려받는다.
  // followup.button 은 원래 작업을 시킨 상단 버튼이다 — 뒷정리가 끝날 때까지 그 버튼을
  // 눌린 채로 둔다(spinner.startSettleOp 참고).
  let settleOp = null;
  if (followup.settle) {
    settleOp = startSettleOp(followup.message || state.refreshMessage, followup.scopes, followup.button);
  }
  acquireSpinner();
  renderNow();

  const refreshOptions = { ...options, silent: true };
  return refreshAsync(refreshOptions)
    .then(() => {
      if (followup.refreshLog && state.rightView === 'log') refreshLog();
      if (followup.refreshFresh && state.rightView === 'fresh') refreshFresh();
    })
    .catch(err => {
      state.error = (err && (err.message || String(err))) || t('refresh.refreshFailed');
    })
    .finally(() => {
      _backgroundRefreshCount = Math.max(0, _backgroundRefreshCount - 1);
      if (settleOp) endSettleOp(settleOp);
      // releaseSpinner가 마지막 updateTitle을 부르므로, 타이틀에 남을 처리상태
      // 플래그를 먼저 내려야 스피너가 사라진 타이틀로 원복된다.
      if (_backgroundRefreshCount === 0) {
        state.refreshing = false;
        state.refreshMessage = '';
      }
      releaseSpinner();
      renderNow();
    });
}

// ── 워킹트리 파일 목록 ──
// state.cursor / state.selectedFiles / ui.fileLineMap 이 전부 이 목록의 인덱스를 가리키므로,
// 화면에 보이는 줄과 1:1 이어야 한다. 트리 모드에서 디렉토리 줄이 생기면 그것도 한 줄이니
// 여기서 함께 내보낸다 — 렌더만 따로 트리를 만들면 커서가 보이는 줄을 건너뛰게 된다.
//
// 항목의 모양:
//   파일  { kind:'file', section, type, index, status, file, name, depth }
//   폴더  { kind:'dir',  section, type:'dir', dir, name, depth, collapsed, files:[파일 항목…] }
// 평면 모드의 파일 항목도 같은 모양이라(depth 0, name = 경로 전체) 아래쪽 코드가 모드를
// 따질 일이 없다. 폴더는 file 을 갖지 않는다 — 파일 경로를 받는 자리에 섞여 들어가면
// 존재하지 않는 경로로 git 을 부르게 되므로, 일부러 없는 값으로 걸리게 둔다.

// 구획(section)은 헤더 하나로 묶이는 범위다. untracked 는 화면에서 Unstaged 헤더 아래에
// 함께 놓이므로 같은 구획으로 본다.
function sectionOf(type) {
  if (type === 'unstaged' || type === 'untracked') return 'unstaged';
  return type;
}

function rawFileEntries() {
  const list = [];
  for (let i = 0; i < state.unstaged.length; i++) {
    list.push({ type: 'unstaged', index: i, status: state.unstaged[i].status, file: state.unstaged[i].file });
  }
  for (let i = 0; i < state.untracked.length; i++) {
    list.push({ type: 'untracked', index: i, status: '?', file: state.untracked[i].file });
  }
  for (let i = 0; i < state.staged.length; i++) {
    list.push({ type: 'staged', index: i, status: state.staged[i].status, file: state.staged[i].file });
  }
  if (ui.collapsedSections.ignored === false) {
    for (let i = 0; i < state.ignored.length; i++) {
      list.push({ type: 'ignored', index: i, status: '!', file: state.ignored[i].file });
    }
  }
  return list;
}

// 대소문자를 먼저 무시하고 비교한다 — 파일 탐색기와 같은 차례로 놓여야 눈이 따라간다.
// 같으면 원문으로 갈라 'A' 와 'a' 가 매번 자리를 바꾸지 않게 한다.
function compareName(a, b) {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la !== lb) return la < lb ? -1 : 1;
  return a < b ? -1 : (a > b ? 1 : 0);
}

function splitPath(file) {
  return String(file || '').replace(/\\/g, '/').split('/').filter(Boolean);
}

// 한 구획의 파일들을 폴더/파일 줄로 펼쳐 out 에 이어 붙인다.
// 폴더가 먼저, 그다음 파일 — 둘 다 이름순.
//
// 한 번의 후위 순회로 줄(rows)과 하위 파일 목록(files)을 함께 올려 보낸다. 폴더 줄이
// 들고 있는 files 는 화면에 놓인 바로 그 파일 줄 객체들이라, 폴더로 고른 대상과 파일로
// 고른 대상이 같은 것을 가리킨다(다중 선택 중복 제거가 여기에 기댄다).
function pushTreeRows(out, section, entries) {
  const root = { dirs: new Map(), files: [] };
  for (const e of entries) {
    const parts = splitPath(e.file);
    let node = root;
    for (let d = 0; d < parts.length - 1; d++) {
      let child = node.dirs.get(parts[d]);
      if (!child) { child = { dirs: new Map(), files: [] }; node.dirs.set(parts[d], child); }
      node = child;
    }
    node.files.push({ ...e, kind: 'file', section, name: parts[parts.length - 1] || e.file });
  }

  function walk(node, prefix, depth) {
    const rows = [];
    const files = [];
    for (const name of Array.from(node.dirs.keys()).sort(compareName)) {
      const dir = prefix ? prefix + '/' + name : name;
      const sub = walk(node.dirs.get(name), dir, depth + 1);
      const collapsed = isCollapsedFileDir(section, dir);
      // 접혀 있어도 대표하는 대상은 그대로다 — 접어 둔 폴더에 무시나 담기를 걸 수 있어야 한다.
      rows.push({ kind: 'dir', section, type: 'dir', dir, name, depth, collapsed, files: sub.files });
      if (!collapsed) rows.push(...sub.rows);
      files.push(...sub.files);
    }
    for (const f of node.files.sort((a, b) => compareName(a.name, b.name))) {
      const row = { ...f, depth };
      rows.push(row);
      files.push(row);
    }
    return { rows, files };
  }

  out.push(...walk(root, '', 0).rows);
}

// 목록은 렌더·호버·클릭마다 여러 번 불린다. 변경이 수천 개면 한 번 만드는 데도 QuickJS 에서
// 수 ms 가 들어 같은 입력이면 직전 결과를 돌려준다. 파일 배열은 늘 통째로 갈아 끼우거나
// 길이가 바뀌는 식으로만 고쳐지므로(applyStageToState 등) 참조와 길이로 변화를 잡는다.
// 돌려준 목록과 그 항목은 읽기 전용으로 다룬다.
let _fileListCache = null;
function fileListCacheKey() {
  return [state.unstaged, state.unstaged.length, state.untracked, state.untracked.length,
    state.staged, state.staged.length, state.ignored, state.ignored.length,
    ui.fileTreeView, ui.collapsedSections.ignored === false,
    ui.collapsedFileDirs, collapsedFileDirsVersion()];
}

function buildFileList() {
  const key = fileListCacheKey();
  const cached = _fileListCache;
  if (cached && cached.key.every((v, i) => v === key[i])) return cached.list;
  const list = buildFileListUncached();
  _fileListCache = { key, list };
  return list;
}

function buildFileListUncached() {
  const raw = rawFileEntries();
  if (!ui.fileTreeView) {
    return raw.map(e => ({ ...e, kind: 'file', section: sectionOf(e.type), name: e.file, depth: 0 }));
  }
  const out = [];
  for (const section of ['unstaged', 'staged', 'ignored']) {
    const entries = raw.filter(e => sectionOf(e.type) === section);
    if (entries.length > 0) pushTreeRows(out, section, entries);
  }
  return out;
}

// Stage All 이 넘길 경로 — 상태 목록의 변경 전부(추적 파일 변경 + 추적하지 않는 항목).
// 화면 목록(buildFileList)이 아니라 상태 원본을 쓴다: 트리 모드에서 접힌 폴더의 파일도
// 빠지면 안 된다. 목록이 전부라고 확신할 수 없으면 null — 그때는 git 이 직접 찾는다.
function stageAllPaths() {
  if (state.untrackedComplete !== true) return null;
  const paths = [...(state.unstaged || []), ...(state.untracked || [])].map(e => e && e.file).filter(Boolean);
  return paths.length > 0 ? paths : null;
}

// 폴더 줄이 가리키는 것은 그 아래 파일 전부다. 스테이징·discard 처럼 파일 단위로 도는
// 동작은 전부 여기를 거쳐 폴더를 펼친 뒤 다룬다 — 그래야 폴더에 커서를 두고 's' 를
// 눌러도 뜻대로 움직인다. 겹치는 파일(폴더와 그 안의 파일을 함께 고른 경우)은 한 번만.
function expandFileTargets(items) {
  const out = [];
  const seen = new Set();
  for (const item of items || []) {
    if (!item) continue;
    for (const f of (item.kind === 'dir' ? item.files : [item])) {
      if (!f || !f.file) continue;
      const key = f.type + ':' + f.file;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }
  }
  return out;
}

// 다중 선택을 목록 재구성 너머로 잇기 위한 식별자. 인덱스는 목록이 바뀌면 다른 줄을
// 가리키므로 그대로 들고 갈 수 없다.
function targetKey(item) {
  if (!item) return '';
  return item.kind === 'dir' ? 'dir:' + item.section + ':' + item.dir : item.type + ':' + item.file;
}

// 커서가 놓인 구획의 범위 [start, end). 다중 선택은 이 범위를 넘지 않는다 — 담을 것과
// 내릴 것이 한 선택에 섞이면 실행 결과를 예측할 수 없다.
function sectionRangeAt(list, idx) {
  const item = list[idx];
  if (!item) return [0, list.length];
  let start = idx;
  let end = idx + 1;
  while (start > 0 && list[start - 1].section === item.section) start--;
  while (end < list.length && list[end].section === item.section) end++;
  return [start, end];
}

function selectedItem() {
  const list = buildFileList();
  if (list.length === 0) return null;
  return list[Math.min(state.cursor, list.length - 1)];
}

function clampCursor() {
  const list = buildFileList();
  if (list.length === 0) state.cursor = 0;
  else state.cursor = Math.min(state.cursor, list.length - 1);
}

// 폴더를 접거나 편다. 목록이 통째로 다시 만들어져 인덱스를 믿을 수 없으므로, 커서는
// 그 폴더를 경로로 다시 찾아 옮긴다. 접힌 안쪽으로 사라진 다중 선택은 remap 이 걷어낸다 —
// 보이지 않는 줄을 고른 채로 두면 화면에 없는 파일에 대고 명령이 나간다.
function toggleFileDir(dirItem, fallbackIdx) {
  if (!dirItem || dirItem.kind !== 'dir') return;
  state._prevFileList = buildFileList();
  toggleCollapsedFileDir(dirItem.section, dirItem.dir);
  remapSelectedFiles();
  const after = buildFileList();
  const key = targetKey(dirItem);
  const at = after.findIndex(item => targetKey(item) === key);
  state.cursor = at >= 0 ? at : Math.min(fallbackIdx || 0, Math.max(0, after.length - 1));
  clampCursor();
  updateDiff();
}

// 트리 ↔ 평면 전환. 줄의 뜻이 통째로 달라지므로 커서와 선택을 경로 기준으로 다시 잡고,
// 폴더에 커서가 남았을 때를 대비해 diff 도 갱신한다.
function setFileTreeView(on) {
  const next = !!on;
  if (ui.fileTreeView === next) return;
  const before = buildFileList();
  const cursorKey = targetKey(before[Math.min(state.cursor, before.length - 1)]);
  state._prevFileList = before;
  ui.fileTreeView = next;
  remapSelectedFiles();
  const after = buildFileList();
  // 평면에서 보던 파일은 트리에서도 그대로 있다. 접힌 폴더 안으로 들어가 사라졌다면
  // 커서만 처음으로 되돌린다.
  const idx = after.findIndex(item => targetKey(item) === cursorKey);
  state.cursor = idx >= 0 ? idx : 0;
  clampCursor();
  updateDiff();
}

// ── 즉시 state 업데이트 (git status 호출 없이 로컬 state만 조작) ──

function applyStageToState(filePaths) {
  _lastUserRefreshTime = Date.now();
  const fileSet = new Set(filePaths);
  state._prevFileList = buildFileList();
  state.staged = state.staged.filter(f => !fileSet.has(f.file));
  // unstaged → staged 이동
  const remainUnstaged = [];
  for (const f of state.unstaged) {
    if (fileSet.has(f.file)) {
      // unstaged에서 제거하고 staged에 추가 (status 유지)
      state.staged.push({ status: f.status, file: f.file });
    } else {
      remainUnstaged.push(f);
    }
  }
  state.unstaged = remainUnstaged;
  // untracked → staged 이동 (status는 'A')
  const remainUntracked = [];
  for (const f of state.untracked) {
    if (fileSet.has(f.file)) {
      state.staged.push({ status: 'A', file: f.file });
    } else {
      remainUntracked.push(f);
    }
  }
  state.untracked = remainUntracked;
  applyWindowTitle();
  remapSelectedFiles();
  clampCursor();
  updateDiff();
}

function applyUnstageToState(filePaths) {
  _lastUserRefreshTime = Date.now();
  const fileSet = new Set(filePaths);
  state._prevFileList = buildFileList();
  state.unstaged = state.unstaged.filter(f => !fileSet.has(f.file));
  state.untracked = state.untracked.filter(f => !fileSet.has(f.file));
  // staged → unstaged/untracked 이동
  const remainStaged = [];
  for (const f of state.staged) {
    if (fileSet.has(f.file)) {
      if (f.status === 'A') {
        // 새 파일은 untracked으로 되돌림
        state.untracked.push({ file: f.file });
      } else {
        // 수정된 파일은 unstaged로 이동
        state.unstaged.push({ status: f.status, file: f.file });
      }
    } else {
      remainStaged.push(f);
    }
  }
  state.staged = remainStaged;
  applyWindowTitle();
  remapSelectedFiles();
  clampCursor();
  updateDiff();
}

function remapSelectedFiles() {
  if (state.selectedFiles.size === 0) return;
  const oldList = state._prevFileList || [];
  const selectedPaths = new Set();
  for (const idx of state.selectedFiles) {
    if (idx < oldList.length) selectedPaths.add(targetKey(oldList[idx]));
  }
  state.selectedFiles.clear();
  if (selectedPaths.size > 0) {
    const newList = buildFileList();
    for (let i = 0; i < newList.length; i++) {
      if (selectedPaths.has(targetKey(newList[i]))) state.selectedFiles.add(i);
    }
  }
}

let _refreshRunning = false;
let _refreshQueued = false;
let _refreshQueuedOpts = {};
let _refreshQueuedWaiters = [];

function refreshNeedsStatus(options) {
  return options.metadataOnly !== true;
}

function refreshNeedsMeta(options) {
  return options.statusOnly !== true;
}

function completedWrites() {
  const counter = require('./git-process').completedWrites;
  return typeof counter === 'function' ? counter() : 0;
}

// 이 조회가 시작된 뒤 쓰기 명령이 끝났으면, 조회 결과는 그 쓰기 이전의 저장소일 수 있다.
// 무시 패턴이 무거운 워크트리에서 20초 걸린 status 가 스테이징 직후에 도착해, 방금 담은
// 33개를 다시 Unstaged 로 되돌려 20초 동안 보여 줬다(실측). 그런 결과는 적용하지 않고
// status 를 한 번 더 예약한다 — 쓰기 뒤의 저장소를 본 조회만 목록을 바꾼다.
function supersededByWrite(writesAtStart) {
  if (completedWrites() === writesAtStart) return false;
  queueStatusRefresh();
  return true;
}

// 지금 도는 refresh 가 끝나면 전체 status 를 한 번 더 돌린다.
function queueStatusRefresh() {
  _refreshQueuedOpts = _refreshQueued
    ? mergeRefreshOptions(_refreshQueuedOpts, { statusOnly: true, silent: true })
    : { statusOnly: true, silent: true };
  _refreshQueued = true;
}

function mergeRefreshOptions(existing, incoming) {
  const merged = { ...existing, ...incoming };
  // 경로 한정 조회(paths)는 합치는 양쪽이 다 경로 한정일 때만 남긴다. 하나라도 전체 조회면
  // 전체 조회가 그 경로들까지 읽으므로 따로 둘 이유가 없다.
  if (Array.isArray(existing.paths) && Array.isArray(incoming.paths)) {
    merged.paths = [...new Set([...existing.paths, ...incoming.paths])];
    merged.dropEntries = [...new Set([...(existing.dropEntries || []), ...(incoming.dropEntries || [])])];
  } else {
    delete merged.paths;
    delete merged.dropEntries;
  }
  const needsStatus = refreshNeedsStatus(existing) || refreshNeedsStatus(incoming);
  const needsMeta = refreshNeedsMeta(existing) || refreshNeedsMeta(incoming);

  if (needsStatus && !needsMeta) {
    merged.statusOnly = true;
    delete merged.metadataOnly;
  } else if (!needsStatus && needsMeta) {
    merged.metadataOnly = true;
    delete merged.statusOnly;
  } else {
    delete merged.statusOnly;
    delete merged.metadataOnly;
  }

  if (existing.includeIgnored || incoming.includeIgnored) merged.includeIgnored = true;
  if (existing.loadBranch || incoming.loadBranch) merged.loadBranch = true;
  if (existing.loadGuiConfig || incoming.loadGuiConfig) merged.loadGuiConfig = true;
  if (existing.singleProcessStatus || incoming.singleProcessStatus) merged.singleProcessStatus = true;
  if (existing.fastFirstPaint || incoming.fastFirstPaint) merged.fastFirstPaint = true;
  if (existing.statusTimeout || incoming.statusTimeout) {
    merged.statusTimeout = Math.max(existing.statusTimeout || 0, incoming.statusTimeout || 0);
  }
  if (existing.silent === true && incoming.silent === true) merged.silent = true;
  else delete merged.silent;

  return merged;
}

// 캐싱된 gui config — 전체 refresh 시에만 갱신
let _cachedUntrackedFlag = '-unormal';
let _cachedMaxFilesDisplayed = 5000;
let _guiConfigLoaded = false;
let _guiConfigCwd = '';
let _guiConfigAt = 0;
const GUI_CONFIG_TTL_MS = 60000;

// 메타 데이터 캐시 — .git 내부 mtime fingerprint가 동일하면 재호출 생략.
// 대상: stash, for-each-ref(branches/remotes), remote 이름, worktrees. 이 창의 메모리 캐시이고,
// 미스가 나면 저장소 단위 공유(loadRepoMeta)로 넘어간다. ahead/behind 는 for-each-ref 의
// upstream:track 에서 읽으므로 따로 담지 않는다(upstream 없는 브랜치의 보조 조회 결과만 담는다).
// user.* config는 지문으로 좇을 수 없어 TTL 캐시를 따로 둔다(readCommitterConfig).
// status는 워킹트리 변경을 잡아야 하므로 항상 새로 호출한다.
let _metaCache = null;
let _metaFingerprint = '';
let _metaCacheCwd = '';

function configLookupCompleted(result) {
  // `git config --get-regexp` uses exit 1 for a valid "no matching key" result.
  return !!(result && (result.ok || result.exitCode === 1));
}

// `--show-scope` 출력("<scope>\t<key> <value>")을 종전의 2회 조회와 같은 모양으로 되돌린다.
// git은 우선순위가 낮은 scope부터 내보내므로 같은 키가 여러 번 나오면 뒤에 온 값이 이긴다.
// local 판정에 worktree scope는 넣지 않는다 — `config --local` 조회도 그것까지 세지는 않았다.
function parseScopedUserConfig(raw) {
  const effective = [];
  const effectiveIdx = new Map();
  const local = [];
  for (const line of (raw || '').split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const scope = line.substring(0, tab);
    const entry = line.substring(tab + 1);
    const sp = entry.indexOf(' ');
    const key = sp === -1 ? entry : entry.substring(0, sp);
    if (effectiveIdx.has(key)) effective[effectiveIdx.get(key)] = entry;
    else { effectiveIdx.set(key, effective.length); effective.push(entry); }
    if (scope === 'local') local.push(entry);
  }
  return { effective: effective.join('\n'), local: local.join('\n') };
}

async function queryCommitterConfig(cwd) {
  // effective 값과 "로컬에 지정되어 있는지"를 한 번의 조회로 얻는다. 예전에는 전체 조회와
  // --local 조회를 따로 걸어 refresh마다 프로세스를 두 개 썼다 — 프로세스 생성이 비싼
  // 환경에서는 이 하나가 그대로 체감 지연이 된다.
  const scoped = await gitExecChecked(['--no-optional-locks', 'config', '--show-scope', '--get-regexp', '^user\\.'], cwd);
  if (configLookupCompleted(scoped)) {
    return { ok: true, ...parseScopedUserConfig(scoped.text) };
  }
  // --show-scope 미지원(git 2.26 미만)이거나 조회 자체가 실패한 경우 — 종전 방식으로 되돌린다.
  const [effective, local] = await Promise.all([
    gitExecChecked(['--no-optional-locks', 'config', '--get-regexp', '^user\\.'], cwd),
    gitExecChecked(['--no-optional-locks', 'config', '--local', '--get-regexp', '^user\\.'], cwd),
  ]);
  return {
    ok: configLookupCompleted(effective) && configLookupCompleted(local),
    effective: effective.text,
    local: local.text,
  };
}

// committer 조회는 fingerprint 캐시에 넣지 않는다 — user.* 는 전역 config 에서도 오고,
// include/includeIf 로 딸려 오는 파일까지 mtime 으로 좇을 수는 없다. 대신 TTL 을 둔다.
// fetch 직후처럼 refresh 가 연달아 도는 구간에서 같은 값을 다시 읽지 않게 하는 것이 목적이다.
//
// 그 목적을 실제로 달성하려면 창이 fetch 한 번보다 길어야 한다. 10초로는 모자랐다 —
// 2026-09-02 실측으로 사내 GitLab 에 붙는 fetch 는 인증 헬퍼 비용만으로 9초가 넘고,
// 그러면 fetch 직전에 읽어 둔 값이 fetch 가 끝날 때쯤 이미 만료되어 후속 refresh 가
// config 를 또 읽는다. 정확히 아끼려던 그 한 번을 못 아낀다.
//
// 늘려도 위험하지 않다. 플러그인에서 committer 를 고치면 invalidateCommitterCache() 가
// 즉시 무효화하고, 실제 커밋은 git 이 config 를 직접 읽으므로 이 캐시의 영향을 받지
// 않는다 — 낡을 수 있는 것은 밖에서 바꾼 설정의 표시뿐이고, 그것도 이 창을 넘기면 따라온다.
//
// 같은 저장소의 다른 창이 TTL 안에 읽어 둔 값이 있으면 그것을 쓴다(configShareKey) — 낡을 수
// 있는 정도는 창 하나일 때와 같다(읽은 지 TTL 이내).
const COMMITTER_CACHE_TTL_MS = 60000;
let _committerCache = null;
let _committerCacheCwd = '';
let _committerCacheAt = 0;
// 이 창이 committer 를 고쳤다 — 다음 조회는 남이 저장한 값을 쓰지 않고 직접 읽어 다시 저장한다.
let _committerForceShared = false;

function validSharedCommitter(value) {
  return !!value && typeof value.effective === 'string' && typeof value.local === 'string';
}

async function readCommitterConfig(cwd) {
  const now = Date.now();
  if (_committerCache && _committerCacheCwd === cwd && (now - _committerCacheAt) < COMMITTER_CACHE_TTL_MS) {
    return _committerCache;
  }
  const force = _committerForceShared;
  _committerForceShared = false;
  const key = await configShareKey().catch(() => '');
  const { value, shared } = await coordinate.sharedRepoQuery('userconfig', key, async () => {
    let own = await queryCommitterConfig(cwd);
    // A failed host/Git call used to look like an unset config and was cached.
    // Retry once so a brief startup failure does not leave placeholders behind.
    if (!own.ok) own = await queryCommitterConfig(cwd);
    return { value: own, share: own.ok ? { effective: own.effective, local: own.local } : undefined };
  }, { force, maxAgeMs: COMMITTER_CACHE_TTL_MS, validate: validSharedCommitter });
  const result = shared ? { ok: true, effective: value.effective, local: value.local } : value;
  // 실패한 조회는 캐시하지 않는다 — 성공할 때까지 매번 다시 시도해야 한다.
  if (result.ok) {
    _committerCache = result;
    _committerCacheCwd = cwd;
    _committerCacheAt = now;
  }
  return result;
}

// 사용자가 플러그인에서 committer 를 직접 고쳤을 때처럼, 다음 refresh 가 반드시 다시 읽어야 하는 경우.
function invalidateCommitterCache() {
  _committerCache = null;
  _committerCacheCwd = '';
  _committerCacheAt = 0;
  _committerForceShared = true;
}

// 브랜치가 올라가 있는 리모트 이름 — 없으면 '' (아직 push 하지 않은 로컬 전용 브랜치).
// upstream이 우선이지만, 다른 도구가 `git push origin HEAD`처럼 추적 설정 없이 올린 브랜치는
// upstream이 비어 있어도 리모트에는 존재한다. 그래서 같은 이름의 원격 브랜치까지 확인해,
// 커밋 데코레이션에 origin/…이 보이는데 왼쪽 패널에는 @origin이 없는 어긋남을 없앤다.
function branchRemoteFor(branch) {
  if (!branch) return '';
  const fromUpstream = splitUpstreamRef(branch.upstream, state.remotes).remote;
  if (fromUpstream) return fromUpstream;
  // 여러 리모트에 같은 이름이 있을 수 있어 관례대로 origin을 먼저 본다.
  const ordered = state.remotes.includes('origin')
    ? ['origin', ...state.remotes.filter(r => r !== 'origin')]
    : state.remotes;
  for (const r of ordered) {
    if (state.remoteBranches.includes(r + '/' + branch.name)) return r;
  }
  return '';
}

function currentBranchRemote() {
  return branchRemoteFor(state.branches.find(b => b.isCurrent));
}

// for-each-ref 타임아웃. gitExec 기본값 5초는 ref가 많은 저장소에서 메타 조회 8개를
// 동시에 spawn할 때(특히 Windows) 빠듯하다. 여기서 타임아웃이 나면 브랜치 목록이
// 통째로 비므로 status와 같은 수준으로 여유를 준다.
const REFS_TIMEOUT_MS = 15000;

// .git/refs 하위 loose ref 트리의 지문. 계산은 meta-signature.js 에 있다 — 서비스도 같은 것을 쓴다.
// read_dir을 제공하지 않는 호스트나 스캔 실패 시 ''를 반환해, 호출자가 기존 mtime 지문만으로
// 판단하도록(= 종전 동작) 폴백한다.
function computeRefsTreeSignature(gitDir) {
  return require('./meta-signature').computeRefsTreeSignature(hecaton, gitDir, t('refresh.truncated'));
}

// linked worktree에서는 HEAD/logs/HEAD만 per-worktree git dir에 있고
// config·packed-refs·refs·worktrees는 공용 git dir(--git-common-dir)에 있다.
// 두 경로를 구분하지 않으면 워크트리에서 브랜치/원격/워크트리 변경을 영영 놓친다.
//
// FETCH_HEAD는 일부러 넣지 않는다. 이 지문이 지키는 것은 stash·for-each-ref·remote·
// worktree·ahead-behind 다섯 가지인데, 그중 어느 것도 FETCH_HEAD를 읽지 않는다.
// 반면 FETCH_HEAD는 가져온 것이 없는 fetch에도 매번 다시 쓰이므로, 넣어 두면
// "원격에 변화 없음"이라는 가장 흔한 fetch가 매번 메타 조회 전량 재실행으로 이어진다.
// fetch가 실제로 무언가를 가져왔다면 refs 트리나 packed-refs가 바뀌므로 그 쪽에서 잡힌다.
function metaFingerprintTargets(gitDir, commonDir) {
  const sep = (process.platform === 'win32') ? '\\' : '/';
  const common = commonDir || gitDir;
  const targets = [
    gitDir + sep + 'HEAD',
    gitDir + sep + 'logs' + sep + 'HEAD',
    common + sep + 'config',
    common + sep + 'packed-refs',
    common + sep + 'refs',
    common + sep + 'worktrees',
  ];
  if (common !== gitDir) targets.push(gitDir + sep + 'refs');
  return targets;
}

async function statMtimeOrMissing(path) {
  try {
    const r = await hecaton.fs.stat({ path });
    return (r && r.exists) ? (r.mtime_ms || 0) : -1;
  } catch { return -1; }
}

async function computeMetaFingerprint(cwd, gitDir, commonDir) {
  if (!gitDir) return '';
  const common = commonDir || gitDir;
  const targets = metaFingerprintTargets(gitDir, common);
  const [stats, refsSig] = await Promise.all([
    Promise.all(targets.map(statMtimeOrMissing)),
    computeRefsTreeSignature(common).catch(() => ''),
  ]);
  return stats.join('|') + '' + refsSig;
}

// 링크된 워크트리마다의 HEAD 시각 — "이름=mtime" 을 이름순으로 잇는다. `worktree list` 와
// 히스토리의 HEAD 표시는 다른 워크트리의 HEAD 까지 읽는데, 분리된 HEAD 에서 커밋하면 그
// 워크트리의 HEAD 파일만 바뀌고 refs 트리는 그대로다.
async function linkedWorktreeHeadsSignature(common) {
  const sep = (process.platform === 'win32') ? '\\' : '/';
  let entries = [];
  try {
    const res = await hecaton.fs.read_dir({ path: common + sep + 'worktrees' });
    if (res && res.ok !== false && Array.isArray(res.entries)) entries = res.entries;
  } catch { /* 링크된 워크트리가 없다 */ }
  const names = entries.filter(e => e && e.is_dir).map(e => e.name).sort();
  const times = await Promise.all(names.map(name =>
    statMtimeOrMissing(common + sep + 'worktrees' + sep + name + sep + 'HEAD')));
  return names.map((name, i) => name + '=' + times[i]).join(',');
}

// ── 저장소 단위 메타 공유 ──
//
// stash·for-each-ref·remote·worktree list 는 어느 워크트리에서 읽어도 결과가 같다. 다른 것은
// for-each-ref 의 %(HEAD) 열 하나뿐이라, 그 열을 비워 저장하고 읽는 창이 자기 HEAD 로 다시
// 채운다. 그래서 같은 저장소를 보는 창들이 이 넷을 한 번만 돌린다(coordinate.sharedRepoQuery).
// 창마다 메모리에 두는 _metaCache 는 그 앞단에 그대로 남는다 — 지문이 같으면 파일도 안 읽는다.
//
// 지문은 이 넷이 읽는 것 전부다: refs 트리(브랜치·원격·태그·stash 의 loose ref), packed-refs,
// config(remote 목록·upstream), 메인 HEAD 와 링크된 워크트리들의 HEAD(worktree list 의
// HEAD/branch 줄), worktrees 디렉터리(워크트리 추가·삭제), stash reflog(stash@{1} 이하를
// 지우면 refs/stash 는 그대로이고 reflog 만 바뀐다). refs 트리를 못 읽으면 지문이 없다 —
// mtime 만으로 넘겨짚어 남에게 넘기지 않고 공유를 포기한다.
const REPO_META_VERSION = 1;

async function computeRepoMetaKey(common) {
  if (!common) return '';
  const sep = (process.platform === 'win32') ? '\\' : '/';
  const files = ['config', 'packed-refs', 'HEAD', 'worktrees', 'logs' + sep + 'refs' + sep + 'stash'];
  const [refsSig, stats, heads] = await Promise.all([
    computeRefsTreeSignature(common).catch(() => ''),
    Promise.all(files.map(name => statMtimeOrMissing(common + sep + name))),
    linkedWorktreeHeadsSignature(common).catch(() => null),
  ]);
  if (!refsSig || heads === null) return '';
  return [REPO_META_VERSION, stats.join('|'), heads, refsSig].join('\x1e');
}

// for-each-ref 출력의 %(HEAD) 열(첫 칸)을 이 워크트리 기준으로 다시 쓴다. branch 가 ''
// 이면(분리된 HEAD, 또는 저장용으로 비울 때) 어느 줄에도 '*' 를 두지 않는다.
function markRefsHead(refsRaw, branch) {
  const target = branch ? 'refs/heads/' + branch : '';
  return String(refsRaw || '').split('\n').map(line => {
    const tab = line.indexOf('\t');
    if (tab === -1) return line;
    const end = line.indexOf('\t', tab + 1);
    const refname = end === -1 ? line.substring(tab + 1) : line.substring(tab + 1, end);
    return (target && refname === target ? '*' : ' ') + line.substring(tab);
  }).join('\n');
}

function validRepoMeta(value) {
  return !!value && typeof value.stash === 'string' && typeof value.refs === 'string'
    && typeof value.remotes === 'string' && typeof value.worktrees === 'string' && !!value.worktrees;
}

async function queryRepoMeta(cwd, refsFormat) {
  const [stashRes, refsRes, firstRemoteRes, worktreesRaw] = await Promise.all([
    gitExecChecked(['--no-optional-locks', 'stash', 'list', '--format=%H\t%h\t%gd\t%s'], cwd),
    gitExecChecked(['--no-optional-locks', 'for-each-ref', '--format=' + refsFormat, 'refs/heads', 'refs/remotes'], cwd, REFS_TIMEOUT_MS),
    gitExecChecked(['--no-optional-locks', 'remote'], cwd),
    gitWorktreeListRaw(cwd),
  ]);
  // 일시적인 host/Git 실패를 "리모트 0개"로 받으면 원격 브랜치는 보이는데 Fetch/Pull 만
  // 막히는 상태가 된다. 한 번 더 읽고, 그래도 실패하면 호출부가 이전 값을 보존한다.
  const remoteNamesRes = firstRemoteRes.ok
    ? firstRemoteRes
    : await gitExecChecked(['--no-optional-locks', 'remote'], cwd);
  return { stashRes, refsRes, remoteNamesRes, worktreesRaw };
}

// 공유 위치를 지금 저장소로 맞춘다 — 창이 막 열려 감시(setupGitWatcher)가 아직 설정하기 전이거나
// 다른 저장소로 옮겨 온 직후여도 엉뚱한 저장소의 공유 폴더를 쓰지 않는다. 같은 값이면 아무 일도
// 없다. 공용 git dir 을 모르면 건드리지 않는다 — 링크된 워크트리의 git dir 로 맞추면 공유가 갈린다.
function syncCoordinate() {
  if (state.gitCommonDir && state.cwd) coordinate.configure(state.gitCommonDir, state.cwd);
}

// 메타 넷을 저장소 단위로 공유해 얻는다. 반환 모양은 queryRepoMeta 와 같다.
// force 면 남이 저장한 결과를 쓰지 않고 직접 읽는다(push 뒤처럼 호출부가 재조회를 요구할 때).
async function loadRepoMeta(cwd, refsFormat, force) {
  syncCoordinate();
  const common = state.gitCommonDir;
  const [key, head] = await Promise.all([
    common && coordinate.isEnabled() ? computeRepoMetaKey(common).catch(() => '') : '',
    readHeadPointer(),
  ]);
  // HEAD 를 못 읽으면 남이 저장한 목록에 현재 브랜치를 표시할 수 없다 — 공유하지 않는다.
  // 조회 형식도 지문에 넣는다 — 형식을 바꾼 버전과 옛 버전의 창이 섞여 떠 있어도 모양이 다른
  // 결과를 주고받지 않는다.
  const shareKey = (key && (head.branch || head.hash)) ? key + '\x1e' + refsFormat : '';
  const { value, shared } = await coordinate.sharedRepoQuery('meta', shareKey, async () => {
    const meta = await queryRepoMeta(cwd, refsFormat);
    const allOk = meta.stashRes.ok && meta.refsRes.ok && meta.remoteNamesRes.ok && !!meta.worktreesRaw;
    return {
      value: meta,
      share: allOk ? {
        stash: meta.stashRes.text,
        refs: markRefsHead(meta.refsRes.text, ''),
        remotes: meta.remoteNamesRes.text,
        worktrees: meta.worktreesRaw,
      } : undefined,
    };
  }, { force, validate: validRepoMeta });
  if (!shared) return value;
  return {
    stashRes: { ok: true, text: value.stash },
    refsRes: { ok: true, text: markRefsHead(value.refs, head.branch || '') },
    remoteNamesRes: { ok: true, text: value.remotes },
    worktreesRaw: value.worktrees,
  };
}

// config 조회(committer·gui)를 창끼리 나누기 위한 지문. 전역 config 와 include 까지는 mtime 으로
// 좇을 수 없어 이 지문만으로는 부족하다 — 그래서 저장된 값에 종전과 같은 TTL 을 함께 건다.
// 워크트리 전용 설정(config.worktree)이 있으면 창마다 값이 다를 수 있으므로 공유하지 않는다.
async function configShareKey() {
  if (!state.gitDir || !state.gitCommonDir) return '';
  syncCoordinate();
  if (!coordinate.isEnabled()) return '';
  const sep = (process.platform === 'win32') ? '\\' : '/';
  const common = state.gitCommonDir;
  const [config, worktreeConfig] = await Promise.all([
    statMtimeOrMissing(common + sep + 'config'),
    statMtimeOrMissing(state.gitDir + sep + 'config.worktree'),
  ]);
  if (worktreeConfig !== -1) return '';
  return 'config\x1e' + config;
}

// 로그 지문이 보는 대상. 메타 지문과 달리 FETCH_HEAD와 config는 넣지 않는다 —
// `git log --all`이 읽지 않는 것들이라, 넣어 두면 가져온 것이 없는 fetch까지
// (FETCH_HEAD는 매번 다시 쓰이므로) 로그 전량 재조회로 이어진다.
// logs/HEAD는 남긴다: 리커버리 후보가 reflog에서 나온다.
function logFingerprintTargets(gitDir, commonDir) {
  const sep = (process.platform === 'win32') ? '\\' : '/';
  const common = commonDir || gitDir;
  const targets = [
    gitDir + sep + 'HEAD',
    gitDir + sep + 'logs' + sep + 'HEAD',
    common + sep + 'packed-refs',
    common + sep + 'refs',
    common + sep + 'worktrees',
  ];
  if (common !== gitDir) targets.push(gitDir + sep + 'refs');
  return targets;
}

function invalidateMetaCache() {
  _metaCache = null;
  _metaFingerprint = '';
  _metaCacheCwd = '';
}

// 마지막 사용자 refresh 시간 — 폴링 억제용으로 외부에서 참조
let _lastUserRefreshTime = 0;
function getLastUserRefreshTime() { return _lastUserRefreshTime; }
function touchUserRefreshTime() { _lastUserRefreshTime = Date.now(); }

function shouldIncludeIgnored(options) {
  return options.includeIgnored === true || ui.collapsedSections.ignored === false;
}

// 지금 목록이 반영하는 status 가 적용된 시각. 이보다 늦게 시작한 조회만 목록보다 새것이다.
let _statusAppliedAt = 0;

function applyStatusSnapshot(snapshot, includeIgnored) {
  _statusAppliedAt = Date.now();
  state._prevFileList = buildFileList();
  state.staged = snapshot.staged || [];
  state.unstaged = snapshot.unstaged || [];
  state.untracked = snapshot.untracked || [];
  state.untrackedComplete = snapshot.untrackedComplete === true;
  // 묶인 폴더(dir/)의 실제 파일을 백그라운드에서 미리 구해 둔다 — 스테이징이 폴더째 넘기면
  // git 이 폴더 안 전부를 무시 패턴과 대조한다(untracked-expand.js).
  if (state.untrackedComplete) require('./untracked-expand').prefetch(state.cwd, state.untracked.map(entry => entry.file));
  state.ignored = includeIgnored ? (snapshot.ignored || []) : [];
  state.ignoredLoaded = includeIgnored;
  state.ignoredLoading = false;
  applyWindowTitle();
  remapSelectedFiles();
  clampCursor();
  updateDiff();
}

// 경로 한정 status 결과를 목록에 합친다. 건드린 경로(와 펼쳐 담은 폴더 항목)의 옛 줄은
// 지우고 새 결과로 바꾼다 — 결과에 없는 경로는 이제 바뀐 것이 없는 파일이다. 나머지 줄은
// 이 쓰기와 상관이 없으므로 그대로 둔다(밖에서 생긴 변경은 감시 폴링이 잡는다).
function compareStatusPath(a, b) {
  return a.file < b.file ? -1 : (a.file > b.file ? 1 : 0);
}

function applyPathsSnapshot(snapshot, paths, dropEntries) {
  const touched = new Set([...(paths || []), ...(dropEntries || [])]);
  for (const list of [snapshot.staged, snapshot.unstaged, snapshot.untracked]) {
    for (const entry of list) touched.add(entry.file);
  }
  const keep = list => (list || []).filter(entry => !touched.has(entry.file));
  _statusAppliedAt = Date.now();
  state._prevFileList = buildFileList();
  state.staged = keep(state.staged).concat(snapshot.staged).sort(compareStatusPath);
  state.unstaged = keep(state.unstaged).concat(snapshot.unstaged).sort(compareStatusPath);
  state.untracked = keep(state.untracked).concat(snapshot.untracked).sort(compareStatusPath);
  state.ignored = keep(state.ignored);
  applyWindowTitle();
  remapSelectedFiles();
  clampCursor();
  updateDiff();
}

// 스테이징·언스테이지 직후의 갱신. 바뀐 것은 방금 git 에 넘긴 경로뿐이라 그 파일만 다시
// 읽는다(무거운 워크트리에서 전체 3.1초 → 44ms). 폴더 항목이 섞였거나 명령줄에 다 실리지
// 않으면 예전처럼 전체를 읽는다. dropEntries 는 파일로 펼쳐 담은 폴더 항목(dir/)이다.
function refreshTouchedInBackground(paths, dropEntries) {
  const files = [...new Set((paths || []).filter(Boolean))];
  if (!statusPathsFit(files)) return refreshInBackground({ statusOnly: true });
  return refreshInBackground({ statusOnly: true, paths: files, dropEntries: [...new Set(dropEntries || [])] });
}

// 감시 폴링이 읽은 status 출력(--untracked-files=normal, --ignored 없음)이 지금 목록과 같은지.
// 같으면 같은 status 를 다시 돌릴 이유가 없다 — 무거운 워크트리에서 한 번에 3초다. 다르거나
// 판단할 수 없으면 false(예전처럼 refresh). 낡은 출력이 와도 지금 목록과 다르면 false 라
// 목록을 낡은 값으로 바꾸는 일은 없다.
function statusOutputMatchesState(raw) {
  if (typeof raw !== 'string' || !state.isGitRepo) return false;
  if (_cachedUntrackedFlag === '-uno' || ui.collapsedSections.ignored === false) return false;
  const snapshot = parseStatusPorcelain(raw.replace(/\r\n/g, '\n'), false);
  if (_cachedMaxFilesDisplayed > 0) {
    const untrackedLimit = Math.max(0, _cachedMaxFilesDisplayed - snapshot.staged.length - snapshot.unstaged.length);
    if (snapshot.untracked.length > untrackedLimit) return false;
  }
  const keys = (staged, unstaged, untracked) => [
    ...staged.map(e => 'S' + e.status + ' ' + e.file),
    ...unstaged.map(e => 'U' + e.status + ' ' + e.file),
    ...untracked.map(e => '? ' + e.file),
  ].sort().join('\0');
  return keys(snapshot.staged, snapshot.unstaged, snapshot.untracked)
    === keys(state.staged || [], state.unstaged || [], state.untracked || []);
}

// 감시 폴링이 읽은 status 출력을 목록에 그대로 적용한다. 예전에는 폴링이 "바뀌었다"만 알리고
// 창이 같은 status 를 한 번 더 돌렸다 — 밖에서 파일이 바뀔 때마다 창 수만큼 git 이 더 떴다.
// 적용했으면 true. false 면 호출부가 예전처럼 refresh 를 건다.
//
// 그대로 써도 되는 것은 그 출력이 창이 직접 돌렸을 status 와 같은 조회이고(추적 안 된 파일
// 표시, 무시 파일 미포함), 지금 목록보다 새것일 때뿐이다. 서비스는 대기 구간 동안 직전
// 결과를 다시 내주므로 "처음 받았다"가 "새것이다"를 뜻하지 않는다. startedAt(그 조회가 시작된
// 시각)이 마지막 목록 적용과 마지막 쓰기 완료보다 늦어야 한다 — 아니면 방금 스테이징한 파일이
// 쓰기 이전의 조회 결과로 되돌아가 보인다.
function applyPolledStatus(raw, startedAt) {
  if (typeof raw !== 'string' || !state.isGitRepo || !(startedAt > 0)) return false;
  if (_refreshRunning || _refreshQueued) return false;
  if (!_guiConfigLoaded || _guiConfigCwd !== state.cwd) return false;
  if (_cachedUntrackedFlag === '-uno' || shouldIncludeIgnored({})) return false;
  const gitProcess = require('./git-process');
  const inFlight = typeof gitProcess.writesInFlight === 'function' ? gitProcess.writesInFlight() : 1;
  if (inFlight > 0) return false;
  const lastWrite = typeof gitProcess.lastWriteDoneAt === 'function' ? gitProcess.lastWriteDoneAt() : Infinity;
  if (startedAt <= Math.max(_statusAppliedAt, lastWrite)) return false;
  const snapshot = statusSnapshotFromOutput(raw, {
    displayUntracked: true,
    includeIgnored: false,
    maxFilesDisplayed: _cachedMaxFilesDisplayed,
  });
  if (!state.spinnerActive) state.error = null;
  applyStatusSnapshot(snapshot, false);
  // 전체 status refresh 가 함께 하던 일 — 밖에서 생긴 index.lock 표시를 놓치지 않는다.
  const wasLocked = state.indexLocked;
  detectIndexLock().then(() => { if (state.indexLocked !== wasLocked) renderNow(); }).catch(() => null);
  return true;
}

// .git/index.lock 경로 — worktree에서는 per-worktree git dir에 위치하므로 gitDir 우선 사용
function indexLockPath() {
  const sep = (process.platform === 'win32') ? '\\' : '/';
  const base = state.gitDir || (state.cwd + sep + '.git');
  return base + sep + 'index.lock';
}

// index.lock 존재 여부를 확인해 state.indexLocked 갱신 (best-effort, 실패 시 변경 없음)
async function detectIndexLock() {
  try {
    const lockStat = await hecaton.fs.stat({ path: indexLockPath() });
    state.indexLocked = !!(lockStat && lockStat.exists);
  } catch { /* ignore — best-effort */ }
}

// 사용자가 Unlock 버튼을 눌렀을 때 호출 — index.lock 강제 제거
async function removeIndexLock() {
  let deleteError = null;
  try {
    await hecaton.fs.delete({ path: indexLockPath() });
  } catch (e) {
    deleteError = (e && e.message) || String(e || t('git.deleteFailed'));
  }
  await detectIndexLock();
  if (state.indexLocked) {
    return t('refresh.couldNotDeleteIndexLock')
      + (deleteError ? ':\n' + deleteError : t('refresh.fileMayStillUseByAnother'));
  }
  return null;
}

async function readBranchNameFast() {
  if (!state.gitDir) {
    return (await gitExec(['--no-optional-locks', 'symbolic-ref', '--short', 'HEAD'], state.cwd, 5000)).trim();
  }
  const sep = (process.platform === 'win32') ? '\\' : '/';
  try {
    const res = await hecaton.fs.read_file({ path: state.gitDir + sep + 'HEAD' });
    const head = (typeof res === 'string' ? res : (res && res.content) ? res.content : '').trim();
    if (head.startsWith('ref: refs/heads/')) return head.substring('ref: refs/heads/'.length);
    return '';
  } catch {
    return (await gitExec(['--no-optional-locks', 'symbolic-ref', '--short', 'HEAD'], state.cwd, 5000)).trim();
  }
}

async function refreshAsync(options = {}) {
  if (!state.cwd) return;

  const statusOnly = !!options.statusOnly;
  const metadataOnly = !!options.metadataOnly;
  const showSpinner = options.silent !== true;
  // 무시 패턴이 무거운 워크트리(예외 5,447개 + 무시 파일 약 12만 개)에서는 status 가 20초
  // 넘게 걸린다. 15초 시한으로는 결과를 끝내 받지 못하고 같은 시도를 되풀이했다 — 첫 화면과
  // 같은 60초를 쓴다. 실패한 조회는 목록을 비우지 않는다(아래 nullOnError).
  const statusTimeout = options.statusTimeout || 60000;

  // 동시 실행 방지 — 이미 실행 중이면 대기열에 넣고 리턴
  if (_refreshRunning) {
    // 대기 중인 요청들은 필요한 범위(status/meta)를 합쳐서 한 번만 실행한다.
    _refreshQueuedOpts = _refreshQueued
      ? mergeRefreshOptions(_refreshQueuedOpts, options)
      : { ...options };
    _refreshQueued = true;
    return new Promise((resolve, reject) => {
      _refreshQueuedWaiters.push({ resolve, reject });
    });
  }
  _refreshRunning = true;
  _refreshQueued = false;
  _refreshQueuedOpts = {};
  const writesAtStart = completedWrites();

  if (!options.silent) _lastUserRefreshTime = Date.now();

  refreshCount++;
  if (showSpinner && refreshCount === 1) {
    acquireSpinner();
  }

  try {

  if (statusOnly && options.fastFirstPaint && !state.isGitRepo) {
    const includeIgnored = shouldIncludeIgnored(options);
    state.ignoredLoading = includeIgnored;
    const statusSnapshot = await gitStatusPorcelain(state.cwd, {
      displayUntracked: _cachedUntrackedFlag !== '-uno',
      includeIgnored,
      maxFilesDisplayed: _cachedMaxFilesDisplayed,
      timeout: statusTimeout,
      includeBranch: options.loadBranch,
      nullOnError: true,
    });
    if (statusSnapshot) {
      state.isGitRepo = true;
      if (options.loadBranch) state.branch = statusSnapshot.branch || t('git.headDetached');
      if (!state.spinnerActive) state.error = null;
      if (!supersededByWrite(writesAtStart)) applyStatusSnapshot(statusSnapshot, includeIgnored);
      else state.ignoredLoading = false;
      return;
    }
    state.ignoredLoading = false;
  }

  // index.lock은 오래됐다는 이유만으로 자동 삭제하지 않는다. 타임아웃을 반환한
  // Git 프로세스가 Windows에서 계속 실행 중일 수 있어, 활성 lock 삭제는 index를
  // 손상시킬 수 있다. 존재 여부만 표시하고 사용자가 프로세스를 확인한 뒤 Unlock한다.
  if (!metadataOnly) {
    await detectIndexLock();
  }

  // Pre-check: 이미 git repo로 확인된 상태면 skip (cwd가 바뀌는 경우 isGitRepo를 false로 리셋하는 쪽이 책임짐).
  // 첫 refresh나 repo 미확인 상태에서만 rev-parse 수행 — status/diff 결과로 실제 repo 여부가 다시 검증됨.
  // is-inside-work-tree와 git-dir을 한 번에 가져와 이후 Promise.all에서 git-dir 호출을 생략한다.
  if (!state.isGitRepo) {
    const preCheck = await perms.execGit({ program: 'git', args: ['--no-optional-locks', 'rev-parse', '--is-inside-work-tree', '--git-dir', '--git-common-dir'], cwd: state.cwd, timeout_ms: 5000 });
    const preLines = preCheck ? (preCheck.stdout || '').replace(/\r\n/g, '\n').split('\n') : [];
    const insideWorkTree = (preLines[0] || '').trim();
    const preGitDir = (preLines[1] || '').trim();
    const preCommonDir = (preLines[2] || '').trim();
    if (!gitProcessSucceeded(preCheck) || insideWorkTree !== 'true') {
      if (state.gitDir) {
        state.isGitRepo = true;
        state.ignoredLoading = false;
        if (!state.branch) {
          const branchName = await readBranchNameFast().catch(() => '');
          state.branch = branchName || 'HEAD';
        }
        if (!state.spinnerActive) state.error = t('refresh.repositoryDetectedGitStillWarmingUp');
        return;
      }
      state.isGitRepo = false;
      const parts = [];
      if (gitProcessSucceeded(preCheck) && insideWorkTree !== 'true') {
        parts.push(t('action.notGitRepository'));
      } else if (!preCheck) {
        parts.push(t('git.execProcessReturnedNull'));
      } else {
        parts.push(preCheck.error || 'git failed');
      }
      parts.push('cwd: ' + state.cwd);  // i18n-ok: 진단 필드 이름(개발자용)
      if (preCheck) {
        if (preCheck.error) parts.push('error: ' + preCheck.error);  // i18n-ok: 진단 필드 이름(개발자용)
        if (preCheck.stderr && preCheck.stderr.trim()) parts.push('stderr: ' + preCheck.stderr.trim());  // i18n-ok: 진단 필드 이름(개발자용)
        if (preCheck.exit_code !== undefined && preCheck.exit_code !== 0) parts.push('exit: ' + preCheck.exit_code);  // i18n-ok: 진단 필드 이름(개발자용)
        parts.push('ok:' + preCheck.ok + ' stdout:[' + insideWorkTree + ']');  // i18n-ok: 진단 필드 이름(개발자용)
      }
      state.error = parts.join(' | ');
      state.branch = ''; state.worktrees = []; state.isLinkedWorktree = false; state.staged = []; state.unstaged = []; state.untracked = []; state.ignored = []; state.ignoredLoaded = false; state.ignoredLoading = false; state.diffLines = []; state.conflictView = null; state.currentDiffFile = null;
      return;
    }
    if (preGitDir && !state.gitDir) {
      const sep = (process.platform === 'win32') ? '\\' : '/';
      const isAbsolute = preGitDir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(preGitDir);
      state.gitDir = isAbsolute ? preGitDir : (state.cwd + sep + preGitDir);
    }
    if (!state.gitCommonDir) {
      const sep = (process.platform === 'win32') ? '\\' : '/';
      if (preCommonDir) {
        const isAbsolute = preCommonDir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(preCommonDir);
        state.gitCommonDir = isAbsolute ? preCommonDir : (state.cwd + sep + preCommonDir);
      } else {
        state.gitCommonDir = state.gitDir;  // --git-common-dir 미지원 git 폴백
      }
    }
  }

  // preCheck를 통과했으므로 git 저장소 확정
  state.isGitRepo = true;
  if (!state.spinnerActive) state.error = null;

  // gui 설정 읽기 — 전체 refresh 시에만 갱신 (거의 변경되지 않으므로 캐싱)
  // 두 키를 --get-regexp '^gui\.' 한 번의 spawn으로 가져온다
  // 전체 refresh 마다 다시 읽던 것을 TTL 로 묶는다 — 창마다 갱신 수만큼 git 을 띄웠다(실사용
  // 기록: 창 하나가 5시간에 72번). 바뀌는 일이 드문 표시 설정이라 committer 와 같은 창을 쓴다.
  const guiConfigStale = !_guiConfigLoaded || _guiConfigCwd !== state.cwd
    || (Date.now() - _guiConfigAt) >= GUI_CONFIG_TTL_MS;
  if (guiConfigStale && ((!metadataOnly && (!statusOnly || !_guiConfigLoaded)) || (options.loadGuiConfig && !_guiConfigLoaded))) {
    // 같은 저장소의 다른 창이 TTL 안에 읽어 둔 값이 있으면 그것을 쓴다(committer 와 같은 규칙).
    // 조회가 끝까지 돌았을 때(키가 없어 exit 1 인 경우 포함)만 남긴다.
    const guiKey = await configShareKey().catch(() => '');
    const { value: guiRaw } = await coordinate.sharedRepoQuery('guiconfig', guiKey, async () => {
      const res = await gitExecChecked(['--no-optional-locks', 'config', '--get-regexp', '^gui\\.'], state.cwd);
      return { value: res.text, share: configLookupCompleted(res) ? res.text : undefined };
    }, { maxAgeMs: GUI_CONFIG_TTL_MS, validate: value => typeof value === 'string' });
    let duVal = '';
    let mfVal = '';
    if (guiRaw) {
      for (const line of guiRaw.split('\n')) {
        if (!line) continue;
        const sp = line.indexOf(' ');
        if (sp === -1) continue;
        const key = line.substring(0, sp);
        const val = line.substring(sp + 1).trim();
        if (key === 'gui.displayuntracked') duVal = val.toLowerCase();
        else if (key === 'gui.maxfilesdisplayed') mfVal = val;
      }
    }
    // gui.displayuntracked (기본: true) — false면 untracked 스캔 건너뜀
    const showUntracked = !duVal || duVal === 'true' || duVal === '1' || duVal === 'yes' || duVal === 'on';
    _cachedUntrackedFlag = showUntracked ? '-unormal' : '-uno';
    // gui.maxfilesdisplayed (기본: 5000) — 초과 시 untracked부터 제외
    _cachedMaxFilesDisplayed = parseInt(mfVal) || 5000;
    _guiConfigLoaded = true;
    _guiConfigCwd = state.cwd;
    _guiConfigAt = Date.now();
  }
  const untrackedFlag = _cachedUntrackedFlag;
  const maxFilesDisplayed = _cachedMaxFilesDisplayed;

  if (statusOnly && Array.isArray(options.paths)) {
    // ── 쓰기 직후 refresh: 방금 건드린 파일만 읽는다 ──
    const pathsSnapshot = statusPathsFit(options.paths)
      ? await gitStatusPaths(state.cwd, options.paths, { timeout: statusTimeout })
      : null;
    if (!pathsSnapshot) {
      // 경로로 읽지 못했으면 예전처럼 전체를 읽는다 — 목록을 추측으로 두지 않는다.
      queueStatusRefresh();
      return;
    }
    if (!state.spinnerActive) state.error = null;
    if (supersededByWrite(writesAtStart)) return;
    applyPathsSnapshot(pathsSnapshot, options.paths, options.dropEntries);
    return;
  }

  if (statusOnly) {
    // ── 경량 refresh: git status만 실행 ──
    const includeIgnored = shouldIncludeIgnored(options);
    state.ignoredLoading = includeIgnored;
    const statusReader = options.singleProcessStatus === false ? gitStatusSplit : gitStatusPorcelain;
    // 실패·시간 초과한 조회를 빈 목록으로 받으면 변경이 있는데 "Working tree clean" 으로
    // 보이고, 그 사이 Stage All 도 대상이 사라진다(실측: 스테이징 직후 15초 시한 두 번). 실패는
    // null 로 받아 이전 목록을 그대로 둔다.
    const statusOptions = {
      displayUntracked: untrackedFlag !== '-uno',
      includeIgnored,
      maxFilesDisplayed,
      timeout: statusTimeout,
      nullOnError: true,
    };
    const statusPromise = statusReader(state.cwd, {
      ...statusOptions,
    });
    const branchPromise = options.loadBranch
      ? readBranchNameFast()
      : Promise.resolve('');
    const [statusSnapshot, branchRaw] = await Promise.all([statusPromise, branchPromise]);
    if (options.loadBranch) {
      const branchName = (branchRaw || '').trim();
      state.branch = branchName || t('git.headDetached');
    }
    if (!statusSnapshot) {
      state.ignoredLoading = false;
      if (!state.spinnerActive) state.error = t('refresh.repositoryDetectedStatusScanStillWarming');
      return;
    }
    if (!state.spinnerActive) state.error = null;
    if (supersededByWrite(writesAtStart)) {
      state.ignoredLoading = false;
      return;
    }

    applyStatusSnapshot(statusSnapshot, includeIgnored);
    return; // 경량 refresh 완료 — 나머지 skip
  }

  // ── 전체 refresh ──
  // 평상시 spawn 수:
  // - status는 항상 호출 (워킹트리 변경 추적). porcelain 한 번으로 staged/unstaged/
  //   untracked/ignored를 모두 받는다 — split 방식은 rev-parse까지 앞세워 4번을 썼다.
  // - 메타(stash/for-each-ref/remote/worktrees) 4개는 fingerprint 캐시 적중 시 재호출 생략, 미스여도
  //   같은 저장소의 다른 창이 같은 지문으로 읽어 두었으면 받아 쓴다(loadRepoMeta)
  // - committer·gui config 는 각각 TTL 캐시(창끼리 공유)
  // - ahead/behind 는 for-each-ref 의 upstream:track 에서 읽는다 — 따로 띄우지 않는다
  // - git-dir은 state.gitDir 캐시 우선 (preCheck/setupGitWatcher가 채움)
  // → 캐시 적중: 1 spawn (status), 미스: 5 spawn(+ TTL 이 지난 config)
  // upstream:track / trackshort까지 함께 받아 브랜치별 ahead/behind를 얻는다. 같은
  // for-each-ref 한 번에 딸려 오므로 spawn이 늘지 않는다 — Pinned 목록이 현재 브랜치처럼
  // push/pull 대기 수를 보여주는 데 쓴다.
  // objectname(브랜치 tip 커밋)도 같은 이유로 여기 얹는다 — 현재 브랜치와 같은 리비전에
  // 놓인 브랜치를 왼쪽 목록에서 표시하는 데 쓴다(rev-parse를 따로 돌리지 않는다).
  const refsFormat = "%(HEAD)\t%(refname)\t%(upstream:short)\t%(upstream:track)\t%(upstream:trackshort)\t%(objectname)";
  const sepLocal = (process.platform === 'win32') ? '\\' : '/';
  const gitDirPromise = (state.gitDir && state.gitCommonDir)
    ? Promise.resolve(state.gitDir)
    : gitExec(['--no-optional-locks', 'rev-parse', '--git-dir', '--git-common-dir'], state.cwd).then(raw => {
        const lines = raw.replace(/\r\n/g, '\n').split('\n');
        const resolve = (v) => {
          const trimmed = (v || '').trim();
          if (!trimmed) return '';
          const isAbsolute = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed);
          return isAbsolute ? trimmed : (state.cwd + sepLocal + trimmed);
        };
        const resolvedGitDir = resolve(lines[0]);
        const resolvedCommon = resolve(lines[1]);
        if (resolvedGitDir) state.gitDir = resolvedGitDir;
        // --git-common-dir 미지원(구 git)이면 git-dir로 폴백 — 종전 동작과 동일해진다.
        state.gitCommonDir = resolvedCommon || resolvedGitDir;
        return state.gitDir;
      });

  // git-dir과 fingerprint를 먼저 확정 (메타 캐시 적중 여부 결정)
  const gitDir = await gitDirPromise;
  if (_metaCacheCwd && _metaCacheCwd !== state.cwd) invalidateMetaCache();
  // push는 원격 추적 ref(refs/remotes/...)만 갱신하는데 fingerprint가 이를 잡지 못해
  // ahead/behind가 캐시에 묶인다. forceMeta로 명시 무효화한다.
  if (options.forceMeta) invalidateMetaCache();
  const fingerprint = await computeMetaFingerprint(state.cwd, gitDir, state.gitCommonDir);
  const metaHit = !!_metaCache && fingerprint && fingerprint === _metaFingerprint;

  const includeIgnored = metadataOnly ? false : shouldIncludeIgnored(options);
  if (!metadataOnly) state.ignoredLoading = includeIgnored;
  let statusSnapshot, stashRaw, refsRaw, remoteNamesRaw, worktrees;
  // refs/remote/worktrees 조회가 실제로 성공했는지 — 실패를 "0건"으로 오인해 목록을 지우지 않기 위한 플래그.
  // 캐시에는 성공한 결과만 넣으므로 캐시 적중 경로는 항상 true다.
  let refsOk = true, remoteNamesOk = true, worktreesOk = true, stashOk = true;
  // status 조회 방식은 경량 refresh와 같은 규칙을 쓴다 — 기본은 단일 프로세스(porcelain).
  // split은 rev-parse(직렬) → diff-index + diff-files + ls-files 로 프로세스를 4개 쓰는데,
  // 프로세스 생성 자체가 비싼 환경에서는 그 차이가 곧 체감 지연이 된다.
  const fullStatusReader = options.singleProcessStatus === false ? gitStatusSplit : gitStatusPorcelain;
  const statusPromise = metadataOnly
    ? Promise.resolve(null)
    : fullStatusReader(state.cwd, {
        displayUntracked: untrackedFlag !== '-uno',
        includeIgnored,
        maxFilesDisplayed,
        timeout: statusTimeout,
        nullOnError: true,
      });
  const committerConfigPromise = readCommitterConfig(state.cwd);
  let committerConfig;
  if (metaHit) {
    [statusSnapshot, committerConfig] = await Promise.all([statusPromise, committerConfigPromise]);
    stashRaw = _metaCache.stashRaw;
    refsRaw = _metaCache.refsRaw;
    remoteNamesRaw = _metaCache.remoteNamesRaw;
    worktrees = _metaCache.worktrees;
  } else {
    // stash·for-each-ref·remote·worktree list 는 저장소 단위로 공유한다(loadRepoMeta).
    let repoMeta;
    [statusSnapshot, repoMeta, committerConfig] =
      await Promise.all([
        statusPromise,
        loadRepoMeta(state.cwd, refsFormat, !!options.forceMeta),
        committerConfigPromise,
      ]);
    const { stashRes, refsRes, remoteNamesRes } = repoMeta;
    worktrees = parseWorktreeList(repoMeta.worktreesRaw, state.cwd);
    refsOk = refsRes.ok;
    refsRaw = refsRes.text;
    // stash 목록도 브랜치와 같다 — 실패(중단 포함)를 "0건"으로 받으면 stash 가 사라져 보이고,
    // 그 빈 목록이 지문이 바뀔 때까지 캐시에 남는다.
    stashOk = stashRes.ok;
    stashRaw = stashRes.text;
    // remote 조회 실패는 queryRepoMeta 가 한 번 더 읽어 본 결과다. 그래도 실패면 이전 값을 보존한다.
    remoteNamesOk = remoteNamesRes.ok;
    remoteNamesRaw = remoteNamesRes.text;
    // 정상 저장소의 worktree list는 최소 메인 워크트리 한 줄을 낸다. 빈 결과는 조회 실패다.
    worktreesOk = worktrees.length > 0;
    // 실패한 조회 결과를 캐시에 넣으면 fingerprint(.git 내부 mtime)가 바뀔 때까지 빈 목록이
    // 계속 재사용된다. 브랜치가 한참 동안 사라져 보이는 원인이므로 성공했을 때만 캐시한다.
    if (fingerprint && refsOk && remoteNamesOk && worktreesOk && stashOk) {
      _metaCache = { stashRaw, refsRaw, remoteNamesRaw, worktrees };
      _metaFingerprint = fingerprint;
      _metaCacheCwd = state.cwd;
    }
  }

  if (!state.spinnerActive) state.error = null;

  // refs 파싱: branches + remoteBranches + 현재 브랜치 한 번에
  let currentBranch = '';
  const branches = [];
  const remoteBranches = [];
  if (refsRaw.trim()) {
    for (const line of refsRaw.split('\n')) {
      if (!line) continue;
      const parts = line.split('\t');
      const headMark = parts[0] || '';
      const refname = parts[1] || '';
      const upstream = parts[2] || '';
      if (refname.startsWith('refs/heads/')) {
        const name = refname.substring('refs/heads/'.length);
        const isCurrent = headMark === '*';
        if (isCurrent) currentBranch = name;
        const track = parseUpstreamTrack(parts[3] || '', parts[4] || '');
        branches.push({ name, isCurrent, upstream, ahead: track.ahead, behind: track.behind, upstreamGone: track.gone, hash: parts[5] || '' });
      } else if (refname.startsWith('refs/remotes/')) {
        const name = refname.substring('refs/remotes/'.length);
        if (name.includes('/HEAD')) continue;
        remoteBranches.push(name);
      }
    }
  }
  // refs 조회가 실패했으면 이전 브랜치 상태를 그대로 둔다. 빈 파싱 결과로 덮어쓰면
  // 브랜치/원격 목록이 통째로 사라지고 현재 브랜치까지 detached로 잘못 표시된다.
  if (refsOk) {
    state.branch = currentBranch || (metadataOnly && state.branch ? state.branch : t('git.headDetached'));
  } else {
    // git 호출이 실패해도 .git/HEAD는 읽을 수 있다 — 브랜치명만이라도 최신으로 맞춘다.
    const headName = await readBranchNameFast().catch(() => '');
    if (headName) state.branch = headName;
    else if (!state.branch) state.branch = t('git.headDetached');
  }
  // 실패한 status(null)는 이전 목록을 그대로 둔다 — 빈 목록으로 덮으면 변경이 사라져 보인다.
  if (!metadataOnly && statusSnapshot && !supersededByWrite(writesAtStart)) {
    applyStatusSnapshot(statusSnapshot, includeIgnored);
  } else if (!metadataOnly) {
    state.ignoredLoading = false;
  }

  // stashes — 조회가 실패했으면 이전 목록을 그대로 둔다.
  if (stashOk) {
    state.stashes = stashRaw.trim() ? stashRaw.trim().split('\n').map(line => {
      const parts = line.split('\t');
      return { hash: parts[0], shortHash: parts[1], ref: parts[2], message: parts[3] || '' };
    }) : [];
  }

  // branches / remoteBranches — refs 파싱 결과 사용
  if (refsOk) {
    state.branches = branches;
    state.remoteBranches = remoteBranches;
    require('./branch-selection').sync();
  }

  // remotes (remote 이름 목록 — 브랜치 없이 remote만 있을 수 있어 별도 조회)
  // 조회 실패를 실제 0개와 구분해, 화면에 이미 보이던 리모트와 버튼 상태를 지킨다.
  if (remoteNamesOk) {
    state.remotes = remoteNamesRaw.trim() ? remoteNamesRaw.trim().split('\n').filter(Boolean) : [];
  }

  if (worktreesOk) {
    state.worktrees = worktrees;
    const currentWt = worktrees.find(w => w.isCurrent);
    state.isLinkedWorktree = !!(currentWt && !currentWt.isMain);
  }

  // operationState — detect rebase/merge/cherry-pick/revert in progress (병렬화)
  state.operationState = null;
  if (gitDir) {
    const sep = sepLocal;
    // gitDir is already resolved to an absolute path (cached or by gitDirPromise)
    const base = gitDir;
    const rebaseMerge = base + sep + 'rebase-merge';
    const rebaseApply = base + sep + 'rebase-apply';
    const mergeHead = base + sep + 'MERGE_HEAD';
    const cherryHead = base + sep + 'CHERRY_PICK_HEAD';
    const revertHead = base + sep + 'REVERT_HEAD';

    // 모든 상태 파일을 병렬로 확인
    const [rmStat, raStat, mhStat, chStat, rvStat] = await Promise.all([
      hecaton.fs.stat({ path: rebaseMerge }),
      hecaton.fs.stat({ path: rebaseApply }),
      hecaton.fs.stat({ path: mergeHead }),
      hecaton.fs.stat({ path: cherryHead }),
      hecaton.fs.stat({ path: revertHead }),
    ]);

    if (rmStat && rmStat.exists && rmStat.is_dir) {
      const [progress, headNameRes, ontoRes] = await Promise.all([
        readRebaseProgress(rebaseMerge),
        hecaton.fs.read_file({ path: rebaseMerge + sep + 'head-name' }),
        hecaton.fs.read_file({ path: rebaseMerge + sep + 'onto' }),
      ]);
      let headName = (headNameRes && headNameRes.content) ? headNameRes.content.trim() : '';
      if (headName.startsWith('refs/heads/')) headName = headName.substring('refs/heads/'.length);
      const ontoHash = (ontoRes && ontoRes.content) ? ontoRes.content.trim().substring(0, 7) : '';
      state.operationState = { type: 'rebase-merge', ...progress, headName, ontoHash };
    } else if (raStat && raStat.exists && raStat.is_dir) {
      state.operationState = { type: 'rebase-apply', ...await readRebaseProgress(rebaseApply, true) };
    } else if (mhStat && mhStat.exists) {
      state.operationState = { type: 'merge' };
    } else if (chStat && chStat.exists) {
      state.operationState = { type: 'cherry-pick' };
    } else if (rvStat && rvStat.exists) {
      state.operationState = { type: 'revert' };
    }
  }

  // Read rebase/merge commit message for pre-fill.
  // Preserve the previous value if the operation is still active and message files
  // momentarily read as empty during a refresh after conflict resolution.
  const prevRebaseMessage = state.rebaseMessage || '';
  state.rebaseMessage = '';
  if (state.operationState && gitDir) {
    const sep = sepLocal;
    const base = gitDir;
    // Try multiple message sources in priority order
    const msgPaths = [];
    if (state.operationState.type === 'rebase-merge') {
      msgPaths.push(base + sep + 'rebase-merge' + sep + 'message');
    } else if (state.operationState.type === 'rebase-apply') {
      msgPaths.push(base + sep + 'rebase-apply' + sep + 'msg');
      msgPaths.push(base + sep + 'rebase-apply' + sep + 'final-commit');
    }
    msgPaths.push(base + sep + 'MERGE_MSG');
    msgPaths.push(base + sep + 'COMMIT_EDITMSG');
    for (const p of msgPaths) {
      try {
        const res = await hecaton.fs.read_file({ path: p });
        if (res && res.content && res.content.trim()) {
          state.rebaseMessage = res.content.replace(/\r\n/g, '\n').trim();
          break;
        }
      } catch { /* ignore */ }
    }
    if (!state.rebaseMessage && prevRebaseMessage) {
      state.rebaseMessage = prevRebaseMessage;
    }
    // MERGE_HEAD 는 해시만 남기므로 들어오는 브랜치 이름은 메시지에서 뽑는다 —
    // 충돌 화면에서 Ours/Theirs 가 각각 어느 브랜치인지 적으려면 이름이 필요하다.
    if (state.operationState.type === 'merge' && state.rebaseMessage) {
      const m = state.rebaseMessage.match(/^Merge (?:remote-tracking )?branch '([^']+)'/);
      if (m) state.operationState.incomingName = m[1];
    }
    // Append conflict file list if there are unmerged files
    const conflictFiles = state.unstaged.filter(f => f.status === 'U').map(f => f.file);
    if (conflictFiles.length > 0 && state.rebaseMessage && !state.rebaseMessage.includes('# Conflicts:')) {
      state.rebaseMessage += "\n\n# Conflicts:\n" + conflictFiles.map(f => '#\t' + f).join('\n');  // i18n-ok: 커밋 메시지 주석 — 저장소에 남는 git 관례 형식
    }
  }

  // config --get-regexp 출력: "user.name VALUE\nuser.email VALUE\n..."
  const parseUserCfg = (raw) => {
    const out = { name: '', email: '' };
    if (!raw) return out;
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const sp = line.indexOf(' ');
      if (sp === -1) continue;
      const key = line.substring(0, sp);
      const val = line.substring(sp + 1);
      if (key === 'user.name') out.name = val.trim();
      else if (key === 'user.email') out.email = val.trim();
    }
    return out;
  };
  if (committerConfig.ok) {
    const userCfg = parseUserCfg(committerConfig.effective);
    const localUserCfg = parseUserCfg(committerConfig.local);
    state.committerName = userCfg.name;
    state.committerEmail = userCfg.email;
    state.committerNameIsLocal = !!localUserCfg.name;
    state.committerEmailIsLocal = !!localUserCfg.email;
  }

  // ahead/behind — 현재 브랜치의 %(upstream:track) 에서 읽는다. 예전에는 refresh 마다
  // `rev-list --left-right --count @{u}...HEAD` 를 따로 띄웠는데, upstream 이 있으면 같은
  // for-each-ref 가 이미 같은 값을 냈고 없으면 그 명령은 실패(exit 128)만 했다(2026-11-18 Com2uX
  // 실측: 1,363회 중 66% 가 실패 — 작업용 워크트리는 대개 upstream 이 없는 로컬 브랜치다).
  // refs 조회가 실패했으면 화살표를 0 으로 지우지 않고 이전 값을 둔다.
  if (refsOk) {
    const cur = state.branches.find(b => b.isCurrent);
    let ahead = 0, behind = 0;
    if (cur && cur.upstream) {
      ahead = cur.ahead;
      behind = cur.behind;
    } else if (cur) {
      // upstream 이 없어도 같은 이름의 원격 브랜치가 있으면 그 ref 로 세어, @리모트 표기는 붙었는데
      // 화살표만 빠지는 어긋남을 막는다. 결과는 메타 캐시에 넣어 새로고침마다 다시 띄우지 않는다 —
      // 조회가 실패해 빈 값이어도 시도했다는 사실을 남긴다(안 그러면 같은 지문 동안 매번 띄운다).
      const cacheIsCurrent = !!_metaCache && !!fingerprint && _metaFingerprint === fingerprint && _metaCacheCwd === state.cwd;
      let raw = cacheIsCurrent && typeof _metaCache.abFallbackRaw === 'string' ? _metaCache.abFallbackRaw : null;
      if (raw === null) {
        const remote = currentBranchRemote();
        raw = remote ? await gitExec(
          ['--no-optional-locks', 'rev-list', '--left-right', '--count', 'refs/remotes/' + remote + '/' + cur.name + '...HEAD'],  // i18n-ok: git ref 경로
          state.cwd,
        ) : '';
        if (cacheIsCurrent) _metaCache.abFallbackRaw = raw;
      }
      const abParts = raw.trim().split(/\s+/);
      behind = parseInt(abParts[0]) || 0;
      ahead = parseInt(abParts[1]) || 0;
    }
    state.ahead = ahead;
    state.behind = behind;
  }

  if (metadataOnly) {
    applyWindowTitle();
  } else {
    remapSelectedFiles();
    clampCursor();
    updateDiff();
  }

  } finally {
    refreshCount--;
    if (showSpinner && refreshCount === 0) {
      releaseSpinner();
    }
    _refreshRunning = false;
    // 대기 중인 refresh가 있으면 다시 실행
    if (_refreshQueued) {
      const queuedOpts = _refreshQueuedOpts;
      const queuedWaiters = _refreshQueuedWaiters;
      _refreshQueued = false;
      _refreshQueuedOpts = {};
      _refreshQueuedWaiters = [];
      refreshAsync(queuedOpts).then(
        (value) => queuedWaiters.forEach(waiter => waiter.resolve(value)),
        (error) => queuedWaiters.forEach(waiter => waiter.reject(error)),
      );
    }
  }
}

// 로그 fetch 한도. 한도를 나눠 올리지 않고 처음부터 이 값으로 한 번에 읽는다.
//
// 예전에는 300 → 2000 → 6000 으로 세 번에 걸쳐 넓혔다. 첫 paint 를 빨리 띄우려는
// 설계였는데, 프로세스 생성이 비싼 환경에서는 손해다. 실측(2026-09-02)으로
// `log --all --max-count=300` 이 1.21초, `--max-count=6000` 이 2.23초 — 한도를 20배
// 키워도 1초가 안 늘어난다. 대부분이 스폰 고정비이기 때문이다. 반면 단계를 나누면
// 그 고정비를 단계 수만큼 다시 문다. 게다가 300 의 결과는 6000 의 부분집합이라
// 나눠 읽는 것은 같은 커밋을 세 번 읽는 일이기도 했다.
const LOG_FULL_LIMIT = 6000;
const LOG_PAGE_SIZE = 4000;
let _logRequestedLimit = LOG_FULL_LIMIT;
let _logLimitCwd = '';
// 유실 커밋 보강(reflog → 재조회)이 도는 중인지. 이 구간에 refreshLog 가 또 들어오면
// 보강 전 목록으로 화면이 되돌아가므로 막는다.
let _logExpansionRunning = false;

// ── 로그 조회의 진행 표시와 중단 ──
//
// log 는 마감 없이 돈다(git.gitReadJob 주석 참고). 대신 오래 걸리는 것이 보여야 하고,
// 기다리기 싫으면 끊을 수 있어야 한다.
//   - 걸린 시간: state.logLoadingSince 기준으로 패널(목록이 빈 경우)과 창 타이틀에 표시
//   - 중단: Esc → cancelLogLoad(). 프로세스를 실제로 끝내고 직전 목록은 그대로 둔다
//   - 저장소가 바뀌면 앞 저장소의 조회는 중단한다(abandonStaleLogLoad)
// 이 시간이 지나야 경과 표시와 Esc 안내가 나온다. 보통의 조회는 그 전에 끝나므로
// 평소에는 화면이 달라지지 않는다.
const LOG_ELAPSED_VISIBLE_MS = 3000;
let _logJob = null;        // 지금 도는 git log (중단 대상)
let _logLoadCwd = '';      // 그 조회가 어느 저장소 것인지
let _logTicker = null;

function logLoadElapsedSeconds() {
  if (!state.logLoading || !state.logLoadingSince) return -1;
  const elapsed = Date.now() - state.logLoadingSince;
  return elapsed >= LOG_ELAPSED_VISIBLE_MS ? Math.floor(elapsed / 1000) : -1;
}

function beginLogLoading() {
  state.logLoading = true;
  state.logLoadingSince = Date.now();
  state.logLoadCancelled = false;
  _logLoadCwd = state.cwd;
  if (_logTicker) return;
  // 초 단위 표시를 움직이는 타이머. logLoading 을 끄는 곳이 여럿이라 끄는 쪽에서 멈추게
  // 하지 않고, 스스로 상태를 보고 멈춘다.
  _logTicker = setInterval(() => {
    if (!state.logLoading) {
      clearInterval(_logTicker);
      _logTicker = null;
      state.logLoadingSince = 0;
      applyWindowTitle();
      return;
    }
    if (logLoadElapsedSeconds() < 0) return;
    applyWindowTitle();
    if (state.rightView === 'log' && state.logItems.length === 0) require('./render').render();
  }, 1000);
  if (_logTicker && typeof _logTicker.unref === 'function') _logTicker.unref();
}

async function runLogRead(args) {
  const job = gitReadJob(args, state.cwd, 30000);
  _logJob = job;
  try {
    return await job.promise;
  } finally {
    if (_logJob === job) _logJob = null;
  }
}

// 진행 중인 조회를 버린다. _logSeq 를 올려 그 실행의 뒤처리를 전부 무효화하고,
// 프로세스도 실제로 끝낸다 — 결과만 버리면 86초짜리 git 이 뒤에서 계속 돈다.
function dropLogLoad() {
  ++_logSeq;
  if (_logJob) { _logJob.cancel(); _logJob = null; }
  _logExpansionRunning = false;
  // 더 읽기는 시작하면서 한도를 올려 둔다. 끝내지 못했으니 되돌린다.
  if (state.logLoadingMore) _logRequestedLimit = Math.max(LOG_FULL_LIMIT, _logRequestedLimit - LOG_PAGE_SIZE);
  state.logLoading = false;
  state.logLoadingMore = false;
  state.logLoadingSince = 0;
  endPanelLoading('logRecovery');
  applyWindowTitle();
}

// 사용자가 끊었다. 중단할 조회가 있었으면 true.
function cancelLogLoad() {
  if (!state.logLoading || logLoadElapsedSeconds() < 0) return false;
  dropLogLoad();
  state.logLoadCancelled = true;
  state.logLoadFailed = false;
  require('./spinner').showToast(t('ui.loadingCommitsCancelled').trim(), 2000);
  require('./render').render();
  return true;
}

// 히스토리 말고도 조회는 전부 마감 없이 돈다(새로고침의 status·메타 조회, diff, 커밋 상세).
// 타이틀에 경과 시간과 "Esc: 중단"이 나올 만큼 오래 도는 것들을 한꺼번에 끊는다. 끊긴 조회는
// 실패로 돌아오고, 각 호출부는 실패를 "0건"으로 받지 않고 직전 화면을 그대로 둔다.
const SLOW_READ_CANCEL_MS = 10000;
function cancelSlowReads() {
  const cancelled = require('./git-process').cancelReads(SLOW_READ_CANCEL_MS);
  if (!cancelled) return false;
  require('./spinner').showToast(t('ui.readsCancelled'), 2000);
  return true;
}

// ── 저장소 단위 히스토리 캐시 ──
//
// `git log --all` 의 결과는 같은 저장소의 모든 워크트리에서 같다(다른 것은 HEAD 가 어디
// 붙었는지뿐이다). 그런데 창마다 따로 읽었고, 창을 새로 열 때마다 처음부터 다시 읽었다 —
// 2026-11-10 실측으로 한 저장소의 워크트리 창 9개가 저마다 86초짜리 log 를 돌렸다.
// 결과를 .git/hecaton-git-client/logcache.json 에 두고 세 가지로 쓴다:
//   1. 지문이 같으면 git 을 부르지 않는다 — 다른 창이나 지난 세션이 이미 읽어 둔 것이다
//   2. 지문이 달라도 목록이 비어 있으면 저장된 것을 먼저 보여 주고 뒤에서 다시 읽는다.
//      느린 시스템에서도 창을 열자마자 커밋이 보인다
//   3. 다른 창이 같은 조회를 돌리는 중이면 기다렸다 그 결과를 받는다(logflight.json)
// 저장할 때는 HEAD 표시를 떼고, 쓸 때 이 워크트리의 HEAD 로 다시 붙인다.
// 지문은 워크트리별 것(_logCacheFingerprint)과 달리 저장소 전체를 본다: refs 트리,
// packed-refs, 모든 워크트리의 HEAD — 어느 워크트리에서든 커밋 집합이 바뀌면 달라진다.
const LOG_CACHE_VERSION = 1;
const LOG_FLIGHT_STALE_MS = 20000;
const LOG_FLIGHT_HEARTBEAT_MS = 8000;

// 레코드: \x01 H \x00 P \x00 D \x00 … — 세 번째 필드(장식)만 바꿔 다시 잇는다.
function mapLogDecorations(raw, fn) {
  return raw.split('\x01').map((rec, i) => {
    if (i === 0) return rec;
    const a = rec.indexOf('\x00');
    const b = a < 0 ? -1 : rec.indexOf('\x00', a + 1);
    const c = b < 0 ? -1 : rec.indexOf('\x00', b + 1);
    if (c < 0) return rec;
    return rec.substring(0, b + 1) + fn(rec.substring(b + 1, c), rec.substring(0, a)) + rec.substring(c);
  }).join('\x01');
}

function stripHeadDecoration(raw) {
  return mapLogDecorations(raw, refs => !refs ? refs : refs.split(', ')
    .filter(token => token !== 'HEAD')
    .map(token => token.startsWith('HEAD -> ') ? token.substring(8) : token)
    .join(', '));
}

function applyHeadDecoration(raw, head) {
  return mapLogDecorations(raw, (refs, hash) => {
    if (head.branch) {
      if (!refs) return refs;
      const tokens = refs.split(', ');
      const at = tokens.indexOf(head.branch);
      if (at < 0) return refs;
      tokens.splice(at, 1);
      return ['HEAD -> ' + head.branch].concat(tokens).join(', ');
    }
    if (head.hash && hash === head.hash) return refs ? 'HEAD, ' + refs : 'HEAD';
    return refs;
  });
}

// 이 워크트리의 HEAD 가 무엇을 가리키는지 — { branch } 또는 { hash }. 못 읽으면 {}.
async function readHeadPointer() {
  if (!state.gitDir) return {};
  const sep = (process.platform === 'win32') ? '\\' : '/';
  try {
    const res = await hecaton.fs.read_file({ path: state.gitDir + sep + 'HEAD' });
    const head = (typeof res === 'string' ? res : (res && res.content) ? res.content : '').trim();
    if (head.startsWith('ref: refs/heads/')) return { branch: head.substring('ref: refs/heads/'.length) };
    if (/^[0-9a-f]{40,64}$/.test(head)) return { hash: head };
  } catch { /* ignore */ }
  return {};
}

async function computeRepoLogFingerprint(stashHashes, limit) {
  const common = state.gitCommonDir || state.gitDir;
  if (!common) return '';
  const sep = (process.platform === 'win32') ? '\\' : '/';
  const refsSig = await computeRefsTreeSignature(common).catch(() => '');
  if (!refsSig) return '';
  const [packed, mainHead, linked] = await Promise.all([
    statMtimeOrMissing(common + sep + 'packed-refs'),
    statMtimeOrMissing(common + sep + 'HEAD'),
    linkedWorktreeHeadsSignature(common),
  ]);
  return [LOG_CACHE_VERSION, refsSig, packed, mainHead, linked, stashHashes.join(','), limit].join('\x1e');
}

function usableLogCache(cached) {
  return !!cached && cached.version === LOG_CACHE_VERSION && typeof cached.raw === 'string' && !!cached.raw;
}

// 다른 창이 같은 지문의 조회를 돌리는 중이면 끝날 때까지 기다렸다 그 결과(raw)를 받는다.
// 기다릴 대상이 없거나 그쪽이 결과 없이 끝났으면 null — 호출부가 직접 읽는다.
async function waitForPeerLog(fingerprint, seq) {
  for (;;) {
    const flight = await coordinate.readRepoJson('logflight').catch(() => null);
    if (_logSeq !== seq) return null;
    const sameQuery = !!flight && flight.owner !== coordinate.INSTANCE_ID && flight.fingerprint === fingerprint;
    const live = sameQuery && !flight.finishedAt
      && (Date.now() - (flight.heartbeatAt || 0)) < LOG_FLIGHT_STALE_MS;
    if (!live) {
      if (!sameQuery || !flight.finishedAt) return null;
      const cached = await coordinate.readRepoJson('logcache').catch(() => null);
      return usableLogCache(cached) && cached.fingerprint === fingerprint ? cached.raw : null;
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}

// 이 창이 조회를 돌린다고 알린다. 반환한 함수를 부르면 끝났음을 적는다.
function beginLogFlight(fingerprint) {
  const record = { owner: coordinate.INSTANCE_ID, fingerprint, startedAt: Date.now(), heartbeatAt: Date.now(), finishedAt: 0 };
  coordinate.writeRepoJson('logflight', record).catch(() => null);
  const timer = setInterval(() => {
    record.heartbeatAt = Date.now();
    coordinate.writeRepoJson('logflight', record).catch(() => null);
  }, LOG_FLIGHT_HEARTBEAT_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return () => {
    clearInterval(timer);
    record.finishedAt = Date.now();
    return coordinate.writeRepoJson('logflight', record).catch(() => null);
  };
}

// 1차 커밋 목록을 얻는다 — 캐시, 다른 창의 결과, 직접 조회 순이다.
// { ok, text } 를 돌려주고, 그 사이 이 실행이 밀려났으면 null.
async function readLogShared(args, stashHashes, stashFullHashes, limit, seq, force) {
  if (!coordinate.isEnabled()) return runLogRead(args);
  const [head, cached, fingerprint] = await Promise.all([
    readHeadPointer(),
    coordinate.readRepoJson('logcache').catch(() => null),
    computeRepoLogFingerprint(stashHashes, limit).catch(() => ''),
  ]);
  if (_logSeq !== seq) return null;
  // HEAD 를 읽지 못하면 저장된 목록에 현재 위치를 붙일 수 없다 — 캐시를 쓰지 않는다.
  const headKnown = !!(head.branch || head.hash);
  const usable = headKnown && usableLogCache(cached);
  if (usable && !force && fingerprint && cached.fingerprint === fingerprint) {
    return { ok: true, text: applyHeadDecoration(cached.raw, head) };
  }
  if (usable && state.logItems.length === 0) {
    try {
      const commits = parseLogRaw(applyHeadDecoration(cached.raw, head), { refsByHash: {} }, new Set());
      applyLogGraphRows(buildLogGraphRows(commits, stashFullHashes));
      if (state.rightView === 'log') {
        updateLogDetail({ headerOnly: true });
        require('./render').render();
      }
    } catch { /* 저장된 목록을 못 그려도 아래 조회가 화면을 채운다 */ }
  }
  if (headKnown && fingerprint && !force) {
    const peerRaw = await waitForPeerLog(fingerprint, seq);
    if (_logSeq !== seq) return null;
    if (peerRaw) return { ok: true, text: applyHeadDecoration(peerRaw, head) };
  }
  const endFlight = fingerprint ? beginLogFlight(fingerprint) : null;
  let res;
  try {
    res = await runLogRead(args);
    if (res.ok && res.text && fingerprint) {
      // 완료 표시보다 먼저 써야 기다리던 창이 결과를 놓치지 않는다.
      await coordinate.writeRepoJson('logcache', {
        version: LOG_CACHE_VERSION, fingerprint, limit, savedAt: Date.now(),
        owner: coordinate.INSTANCE_ID, raw: stripHeadDecoration(res.text),
      }).catch(() => null);
    }
  } finally {
    if (endFlight) await endFlight();
  }
  return res;
}

// 다른 저장소의 조회가 아직 돌고 있으면 버린다. 그대로 두면 logLoading 가드에 막혀 새
// 저장소의 조회가 시작되지 못하고, 앞 저장소의 결과가 이 화면에 적용된다.
function abandonStaleLogLoad() {
  if (state.logLoading && _logLoadCwd && _logLoadCwd !== state.cwd) dropLogLoad();
}

// 로그 조회 결과 캐시. 커밋 그래프를 건드리지 않는 작업(rename branch 등) 뒤에도
// 액션마다 전량을 다시 돌고 있었다. 그래프의 입력이 그대로면 결과도 그대로이므로,
// 지문이 같으면 통째로 건너뛴다.
//
// 지문에 넣는 것은 "git 을 다시 불러야만 알 수 있는" 입력뿐이다. 리커버리 토글이나
// 브랜치 Filter/Hide 는 _lastGraphCommits(원본 커밋 캐시)로 다시 그리면 되므로 넣지 않고,
// 캐시 적중 경로에서 rebuildLogGraphRows() 를 돌려 현재 표시 설정을 반영한다.
let _logCacheFingerprint = '';
let _logCacheCwd = '';

// 지문을 못 만들면 '' 를 돌려준다 — 호출부는 캐시를 쓰지 않고 종전대로 전량 실행한다.
// (gitDir 미확정, read_dir 미지원 호스트, refs 스캔 실패 등)
async function computeLogFingerprint(stashHashes) {
  if (!state.gitDir) return '';
  const common = state.gitCommonDir || state.gitDir;
  const [stats, refsSig] = await Promise.all([
    Promise.all(logFingerprintTargets(state.gitDir, common).map(statMtimeOrMissing)),
    computeRefsTreeSignature(common).catch(() => ''),
  ]);
  // refs 트리를 읽지 못하면 브랜치/태그 이동을 놓친다. mtime만으로 넘겨짚지 않고 포기한다.
  if (!refsSig) return '';
  return stats.join('|') + '\x1e' + refsSig + '\x1e' + stashHashes.join(',') + '\x1e' + _logRequestedLimit;
}

// 로그 조회가 끝까지 정상적으로 완주했을 때만 지문을 기록한다. 중간에 밀려난(_logSeq 불일치)
// 실행이나 실패한 실행의 지문을 남기면, 화면에 없는 결과를 캐시된 것으로 착각한다.
function markLogCached(fingerprint, seq) {
  if (!fingerprint || _logSeq !== seq) return;
  _logCacheFingerprint = fingerprint;
  _logCacheCwd = state.cwd;
}

// 커밋 그래프를 바꾼 작업 뒤에 호출해 다음 refreshLog 가 반드시 git 을 다시 돌게 한다.
function invalidateLogCache() {
  _logCacheFingerprint = '';
  _logCacheCwd = '';
}

function parseLogRaw(raw, recovery, recoveryHashSet) {
  raw = (raw || '').replace(/\r/g, '').trim();
  if (!raw) return [];
  return raw.split('\x01').filter(r => r.trim()).map(record => {
    const trimmed = record.trim();
    const parts = [];
    let pos = 0;
    for (let i = 0; i < 9; i++) {
      const next = trimmed.indexOf('\x00', pos);
      if (next === -1) break;
      parts.push(trimmed.substring(pos, next));
      pos = next + 1;
    }
    parts.push(trimmed.substring(pos));
    const subject = (parts[9] || '').trim().replace(/[\r\n]/g, '');
    return {
      hash: parts[0] || '',
      parents: parts[1] ? parts[1].split(' ') : [],
      refs: parts[2] || '',
      authorName: parts[3] || '',
      authorEmail: parts[4] || '',
      authorDate: parts[5] || '',
      committerName: parts[6] || '',
      committerEmail: parts[7] || '',
      committerDate: parts[8] || '',
      subject,
      body: '',
      isRecovery: recoveryHashSet.has(parts[0] || ''),
      recoveryRef: recovery.refsByHash ? recovery.refsByHash[parts[0] || ''] || null : null,
    };
  });
}

// decoration(%D) 한 줄에서 ref 키를 뽑는다. Filter/Hide 가 쓰는 키와 같은 형식이어야
// 하므로 풀 refname 으로 맞춘다.
//   - 'HEAD -> main' 은 main 하나로 본다. HEAD 를 따로 루트로 세우면 현재 브랜치를 숨겨도
//     HEAD 가 남아 아무것도 사라지지 않는다.
//   - '<remote>/HEAD' 는 다른 ref 의 별칭일 뿐이라 건너뛴다. 남겨 두면 origin/HEAD 때문에
//     origin/main 숨김이 통째로 무력해진다.
//   - 로컬/리모트 판별은 실제 브랜치 목록으로 한다. 'origin/foo' 라는 로컬 브랜치가 있어도
//     리모트로 오인하지 않는다.
//   - 정체를 모르는 ref(refs/stash 등)는 'ref:' 를 붙여 그대로 둔다 — 지정 대상이 될 일은
//     없지만 루트로는 살아 있어야 그 커밋이 사라지지 않는다.
function refKeysOfDecoration(deco, localNames, remoteNames) {
  if (!deco) return [];
  const keys = [];
  for (let token of String(deco).split(',')) {
    token = token.trim();
    if (!token) continue;
    if (token.startsWith('HEAD -> ')) token = token.substring('HEAD -> '.length).trim();
    if (!token) continue;
    if (token === 'HEAD') { keys.push('HEAD'); continue; }
    if (token.startsWith('tag: ')) { keys.push('refs/tags/' + token.substring('tag: '.length).trim()); continue; }  // i18n-ok: git decoration 접두사 길이
    if (localNames.has(token)) { keys.push('refs/heads/' + token); continue; }
    if (token.endsWith('/HEAD')) continue;
    if (remoteNames.has(token)) { keys.push('refs/remotes/' + token); continue; }
    keys.push('ref:' + token);
  }
  return keys;
}

// 지금 그래프에 걸어야 할 Filter/Hide.
//
// 선택 필터(헤더 토글)가 켜져 있고 고른 브랜치가 있으면 그 선택이 화이트리스트를 통째로 대신한다 —
// "고른 브랜치만 보기"라서 우클릭으로 건 Filter 와 섞지 않는다. Hide 도 함께 비운다: 화이트리스트
// 에서는 지정 밖 ref 가 어차피 루트가 아니니 Hide 가 남아 영향을 주는 곳은 "골라 놓은 브랜치"뿐인데,
// 직접 고른 브랜치를 숨겨 빈 목록을 보이는 건 고른 뜻과 반대다. 우클릭 Filter 와 달리 고른 브랜치를
// 머지한 위쪽 히스토리까지 보인다(withDescendants) — 브랜치가 어디로 들어갔는지까지가 궁금한 것이다.
// 고른 것이 없으면(Esc 로 풀었거나 아직 안 골랐으면) 평소의 Filter/Hide 로 돌아간다.
//
// selectionKey 는 그래프를 만들 때 쓴 선택의 지문이다. 선택이 바뀔 때마다 이것과 비교해 다시
// 그릴지 정한다(syncLogSelectionFilter). 선택 필터가 꺼져 있으면 늘 '' 라 선택을 바꿔도 다시
// 그리지 않는다.
let _appliedSelectionKey = '';
function activeRefFilter() {
  const selected = ui.logSelectionFilter && ui.branchSelectionCwd === state.cwd && ui.selectedBranchRefs
    ? [...ui.selectedBranchRefs].sort() : [];
  if (selected.length > 0) return { filterList: selected, hiddenList: [], selectionKey: selected.join('\n'), withDescendants: true };
  return { filterList: ui.filteredRefs || [], hiddenList: ui.hiddenRefs || [], selectionKey: '', withDescendants: false };
}

// 지금 그래프가 선택 필터로 걸러 낸 것인지 — 빈 목록 안내가 되돌리는 길을 다르게 적는다. 지금
// 선택이 아니라 그래프를 만들 때 쓴 선택으로 본다: 안내는 그려진 목록이 왜 비었는지를 말해야 한다.
function selectionFilterActive() {
  return _appliedSelectionKey !== '';
}

// 히스토리 Filter/Hide 적용 — 그래프에 남길 커밋을 ref 도달성으로 고른다.
//
// 루트 = (Filter 가 있으면 그 ref 들, 없으면 로그에 등장한 모든 ref) − Hide 한 ref.
// 거기서 부모를 따라 내려가며 닿는 커밋만 남긴다. Hide 로는 "그 브랜치에서만 닿는" 커밋이
// 사라지고 다른 ref 와 공유하는 커밋은 그대로 남는데, 다른 ref 들이 여전히 루트라서 그렇다.
//
// 팁 해시는 %D(decoration)에서 읽는다 — 이미 받아 둔 로그 안에 있어 추가 조회가 없고,
// 태그나 detached HEAD 처럼 for-each-ref 로 따로 받지 않는 ref 도 같은 자리에 들어 있다.
// 팁이 max-count 밖으로 밀려난 브랜치는 애초에 그릴 커밋이 없으니 루트로 세울 일도 없다.
function applyRefFilters(commits, stashFullHashes) {
  const active = activeRefFilter();
  _appliedSelectionKey = active.selectionKey;
  const filterList = active.filterList;
  const hiddenList = active.hiddenList;
  if (filterList.length === 0 && hiddenList.length === 0) return commits;

  const localNames = new Set(state.branches.map(b => b.name));
  const remoteNames = new Set(state.remoteBranches);
  const filterSet = new Set(filterList);
  const hiddenSet = new Set(hiddenList);
  const whitelist = filterList.length > 0;

  const byHash = new Map();
  for (const c of commits) byHash.set(c.hash, c);

  const keep = new Set();
  const stack = [];
  const addRoot = (hash) => {
    if (keep.has(hash) || !byHash.has(hash)) return;
    keep.add(hash);
    stack.push(hash);
  };

  for (const c of commits) {
    // Filter 는 "이 브랜치만 보기"다 — 지정 밖이면 스태시도 유실 커밋도 함께 빠진다.
    // Filter 가 없을 때(Hide 만 걸렸을 때)는 어떤 브랜치에도 매달리지 않은 이 커밋들이
    // 루트를 잃고 통째로 사라지므로 여기서 살려 둔다.
    if (!whitelist && (stashFullHashes.has(c.hash) || c.isRecovery)) { addRoot(c.hash); continue; }
    for (const key of refKeysOfDecoration(c.refs, localNames, remoteNames)) {
      if (hiddenSet.has(key)) continue;
      if (whitelist && !filterSet.has(key)) continue;
      addRoot(c.hash);
      break;
    }
  }

  // 루트는 위 루프에서만 들어간다(아직 아무것도 내려가지 않았다) — 지금 keep 이 곧 루트 목록이다.
  const roots = [...keep];

  while (stack.length > 0) {
    const commit = byHash.get(stack.pop());
    if (!commit) continue;
    for (const parent of commit.parents) {
      if (keep.has(parent) || !byHash.has(parent)) continue;
      keep.add(parent);
      stack.push(parent);
    }
  }

  if (!active.withDescendants) return commits.filter(c => keep.has(c.hash));
  return withDescendants(commits, byHash, roots, keep);
}

// 선택 필터는 고른 브랜치의 팁을 품은 위쪽 히스토리도 남긴다 — 그 브랜치를 머지한 커밋과 그 위,
// 팁에서 새로 딴 브랜치, 아직 받지 않은 리모트 쪽 커밋. 팁(루트)에서만 자식 쪽으로 올라간다:
// 팁 아래 조상에서 올라가면 그 조상에서 갈라진 남의 브랜치가 전부 딸려 온다.
//
// 올라가며 붙인 커밋에는 걸러 낸 부모가 남는다(머지 커밋의 첫 부모 = 머지 받은 쪽의 이전 히스토리).
// 그래프는 목록에 없는 부모에도 레인을 잡아 두어 그 줄이 목록 바닥까지 늘어지므로, 받아 둔 로그
// 안에 있는데 걸러 낸 부모만 뗀다. 로그 밖(max-count 너머) 부모는 예전처럼 둔다 — 아래로 더 있다는 표시다.
function withDescendants(commits, byHash, roots, keep) {
  const children = new Map();
  for (const c of commits) {
    for (const p of c.parents) {
      if (!children.has(p)) children.set(p, []);
      children.get(p).push(c.hash);
    }
  }
  // keep 과 따로 센다 — 다른 루트의 조상이라 이미 남긴 커밋에서도 위로는 더 올라가야 한다.
  const seen = new Set(roots);
  const up = roots.slice();
  while (up.length > 0) {
    for (const child of children.get(up.pop()) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      keep.add(child);
      up.push(child);
    }
  }
  const out = [];
  for (const c of commits) {
    if (!keep.has(c.hash)) continue;
    const parents = c.parents.filter(p => keep.has(p) || !byHash.has(p));
    out.push(parents.length === c.parents.length ? c : { ...c, parents });
  }
  return out;
}

// 정렬 모드 토글 시 git 재조회 없이 그래프만 다시 만들기 위한 마지막 입력 캐시
let _lastGraphCommits = null;
let _lastGraphStashHashes = null;
// 그 캐시가 유실 커밋까지 포함해 만들어졌는지. Recovery 토글이 꺼져 있는 동안에는
// reflog 를 아예 조회하지 않으므로, 캐시에 유실 커밋이 없는 상태가 정상적으로 생긴다.
// 그때 토글을 켜면 다시 그리기만 해서는 아무것도 나오지 않으므로 재조회가 필요하다.
let _lastGraphHasRecovery = false;
function logCacheHasRecovery() { return _lastGraphHasRecovery; }

function buildLogGraphRows(rawCommits, stashFullHashes) {
  _lastGraphCommits = rawCommits;
  _lastGraphStashHashes = stashFullHashes;

  // 리커버리 숨김. 캐시에는 원본을 남겨 두어 토글을 다시 켜면 git 재조회 없이 되살아난다.
  // 유실 커밋의 자식은 언제나 유실 커밋이므로, 빼도 살아있는 커밋의 부모 사슬은 안 끊긴다.
  const afterRecovery = ui.logShowRecovery ? rawCommits : rawCommits.filter(c => !c.isRecovery);

  // 브랜치 Filter/Hide. 리커버리 토글과 같은 이유로 그리기 단계에서만 걸러 낸다 —
  // 지정을 바꿔도 git 을 다시 부르지 않고 rebuildLogGraphRows() 로 즉시 반영된다.
  // 스태시 서브커밋 정리보다 먼저 돌려야 한다: 스태시 커밋이 남으면 그 부모인 서브커밋도
  // 도달 가능하므로 따라 남고, 아래 정리 단계가 평소대로 걷어 간다.
  const visibleCommits = applyRefFilters(afterRecovery, stashFullHashes);

  // Filter stash sub-commits (index, untracked) to keep graph clean.
  const stashSubHashes = new Set();
  for (const c of visibleCommits) {
    if (stashFullHashes.has(c.hash) && c.parents.length > 1) {
      for (let i = 1; i < c.parents.length; i++) {
        stashSubHashes.add(c.parents[i]);
      }
    }
  }
  let commits = stashSubHashes.size > 0
    ? visibleCommits
        .filter(c => !stashSubHashes.has(c.hash))
        .map(c => {
          const fp = c.parents.filter(p => !stashSubHashes.has(p));
          return fp.length === c.parents.length ? c : { ...c, parents: fp };
        })
    : visibleCommits;

  // Reorder stash commits: place them right BEFORE their parent commit
  if (stashFullHashes.size > 0) {
    const hashIdx = new Map();
    for (let i = 0; i < commits.length; i++) hashIdx.set(commits[i].hash, i);

    const stashByParent = new Map();
    const stashSet = new Set();
    for (const c of commits) {
      if (!stashFullHashes.has(c.hash)) continue;
      const parentHash = c.parents[0];
      if (!parentHash || !hashIdx.has(parentHash)) continue;
      if (!stashByParent.has(parentHash)) stashByParent.set(parentHash, []);
      stashByParent.get(parentHash).push(c);
      stashSet.add(c.hash);
    }

    if (stashByParent.size > 0) {
      const reordered = [];
      for (const c of commits) {
        if (stashSet.has(c.hash)) continue;
        const stashes = stashByParent.get(c.hash);
        if (stashes) {
          for (const s of stashes) reordered.push(s);
        }
        reordered.push(c);
      }
      commits = reordered;
    }
  }

  // 'date' 모드는 git --date-order 결과를 그대로 쓴다 (커밋 날짜 내림차순 + 토폴로지 제약).
  if (ui.logSortMode !== 'date') commits = orderChildrenBeforeParents(reorderForkStyle(commits));
  return calcGraphRows(commits, stashFullHashes, ui.stashMap);
}

// 정렬 모드 변경용 — 캐시된 커밋으로 그래프 행만 다시 만들고 선택 커밋을 해시로 복원한다.
// 캐시가 없으면 false를 돌려줘 호출부가 refreshLog()로 폴백하게 한다.
// options.keepView: 표시 설정은 그대로이고 다시 그리기만 하는 경우(갱신의 캐시 적중). 스크롤 고정을
// 풀면 사용자가 스크롤해 커서를 화면 밖에 둔 채일 때 다음 그리기가 커서 쪽으로 화면을 끌고 간다 —
// 갱신마다(상태 갱신 한 번에 한 번) 히스토리가 튀었다.
function rebuildLogGraphRows(options = {}) {
  if (!_lastGraphCommits) return false;
  const selIdx = state.logSelectables[state.logCursor];
  const selectedHash = (selIdx !== undefined && state.logItems[selIdx]) ? state.logItems[selIdx].hash : null;

  applyLogGraphRows(buildLogGraphRows(_lastGraphCommits, _lastGraphStashHashes || new Set()));

  if (!options.keepView) ui.logScrollPin = undefined;
  if (selectedHash) {
    const found = state.logSelectables.findIndex(i => state.logItems[i] && state.logItems[i].hash === selectedHash);
    if (found >= 0) state.logCursor = found;
  }
  return true;
}

// 브랜치 선택을 바꾼 자리에서 부른다. 선택 필터가 그래프에 건 선택과 지금 선택이 다를 때만 캐시된
// 커밋으로 다시 그린다 — git 은 부르지 않는다(Filter/Hide 와 같은 그리기 단계 처리).
// 캐시가 아직 없으면 false: 다음에 로그를 읽을 때 지금 선택으로 만들어진다.
function syncLogSelectionFilter() {
  if (activeRefFilter().selectionKey === _appliedSelectionKey) return false;
  return rebuildLogGraphRows();
}

const logRowKey = row => (row && row.type === 'commit' && row.hash) ? row.hash : null;

// 다시 읽은 목록에서도 보던 자리를 지킨다(scroll-anchor.js). 순번만 들고 있으면 새 커밋이 맨 위에
// 들어올 때마다 목록이 그 수만큼 밀리고, 선택도 그 순번에 온 다른 커밋으로 바뀌었다.
// 맨 위 — 첫 커밋을 고른 채 첫 줄을 보고 있으면 — 예전처럼 순번을 둔다: 새 커밋이 보이고 선택도
// 맨 위를 따라간다(커밋한 직후 새 커밋이 골라져 있는 것).
function applyLogGraphRows(graphRows) {
  const prevItems = state.logItems;
  const prevCursor = state.logCursor;
  const prevSel = state.logSelectables[prevCursor];
  const selectedHash = (prevSel !== undefined && prevItems[prevSel]) ? prevItems[prevSel].hash : null;
  const keepView = prevItems.length > 0 && !(prevCursor === 0 && state.logScrollOffset === 0);
  const prevKeys = keepView ? lineKeys(prevItems, logRowKey) : null;
  state.logItems = [];
  state.logSelectables = [];
  for (const row of graphRows) {
    if (row.type === 'commit') {
      state.logSelectables.push(state.logItems.length);
    }
    state.logItems.push(row);
  }
  if (keepView) {
    if (selectedHash) {
      const found = state.logSelectables.findIndex(i => state.logItems[i].hash === selectedHash);
      if (found >= 0 && found !== prevCursor) {
        // 스크롤로 커서를 화면 밖에 둔 고정(logScrollPin)은 커서 순번에 붙어 있다 — 같이 옮긴다.
        if (ui.logScrollPin === prevCursor) ui.logScrollPin = found;
        state.logCursor = found;
      }
    }
    state.logScrollOffset = anchorOffset(prevKeys, lineKeys(state.logItems, logRowKey), state.logScrollOffset, 200);
  }
  if (state.logCursor >= state.logSelectables.length) {
    state.logCursor = Math.max(0, state.logSelectables.length - 1);
  }
}

let pendingLogHead = null;

function selectLogHead() {
  if (state.logLoading) {
    pendingLogHead = { seq: _logSeq, cwd: state.cwd, cursor: state.logCursor };
    return false;
  }
  const cursor = state.logSelectables.findIndex(i => {
    const decoration = state.logItems[i].decoration || '';
    return decoration.replace(/^\s*\(/, '').replace(/\)$/, '').split(', ')
      .some(ref => ref === 'HEAD');
  });
  if (cursor < 0) return false;
  state.logCursor = cursor;
  state.diffScrollOffset = 0;
  ui.logScrollPin = undefined;
  return true;
}

function selectPendingLogHead(previousCursor) {
  const pending = pendingLogHead;
  pendingLogHead = null;
  return !!pending && pending.seq === _logSeq && pending.cwd === state.cwd &&
    state.rightView === 'log' && pending.cursor === previousCursor && selectLogHead();
}

function refreshLog(options = {}) {
  if (!state.cwd || !state.isGitRepo) {
    state.logItems = [];
    state.logSelectables = [];
    state.logLoading = false;
    state.logLoadFailed = false;
    state.logLoadingMore = false;
    state.logHasMore = false;
    state.logLoadedLimit = 0;
    state.recoveryRefs = {};
    ui.stashMap = new Map();
    return;
  }
  abandonStaleLogLoad();
  if (state.logLoading) {
    if (ui.logShowRecovery && !state.logRecoveryLoading) {
      _logRecoverySeq = _logSeq;
      beginPanelLoading('logRecovery');
    }
    if (state.rightView === 'log') require('./render').render();
    return;
  }
  if (_logExpansionRunning && state.logItems.length > 0) {
    if (state.rightView === 'log') require('./render').render();
    return;
  }
  state.logLoadingMore = false;
  if (_logLimitCwd !== state.cwd) {
    _logLimitCwd = state.cwd;
    _logRequestedLimit = LOG_FULL_LIMIT;
  }

  // Build stash map and collect stash hashes for graph inclusion
  const stashRefList = state.stashes;
  ui.stashMap = new Map();
  const stashHashes = [];
  const stashFullHashes = new Set();
  for (const s of stashRefList) {
    ui.stashMap.set(s.shortHash, s.ref);
    stashHashes.push(s.hash);
    stashFullHashes.add(s.hash);
  }

  const seq = ++_logSeq;
  beginLogLoading();
  if (ui.logShowRecovery) {
    _logRecoverySeq = seq;
    beginPanelLoading('logRecovery');
  }
  (async () => {
    // 그래프 입력이 지난번과 같으면 git 을 한 번도 부르지 않는다. 지문 계산은 fs 조회만
    // 쓰므로(호스트 RPC 중 exec 만 비싸다) 아낀 프로세스 네 개에 비하면 사실상 공짜다.
    const logFingerprint = await computeLogFingerprint(stashHashes);
    if (_logSeq !== seq) return;
    const cacheHit = !options.force
      && logFingerprint
      && logFingerprint === _logCacheFingerprint
      && _logCacheCwd === state.cwd
      && _lastGraphCommits
      && state.logItems.length > 0
      // Recovery 를 켠 채로 들어왔는데 캐시가 유실 커밋 없이 만들어진 것이면 다시 읽어야
      // 한다. 토글이 꺼져 있던 동안의 조회가 그런 캐시를 남긴다.
      && (!ui.logShowRecovery || _lastGraphHasRecovery);
    if (cacheHit) {
      // 커밋은 그대로여도 리커버리 토글·필터 지정은 그 사이 바뀌었을 수 있다.
      // 원본 커밋 캐시로 다시 그려 현재 표시 설정을 반영한다.
      const previousCursor = state.logCursor;
      rebuildLogGraphRows({ keepView: true });
      state.logLoading = false;
      selectPendingLogHead(previousCursor);
      if (state.rightView === 'log') {
        updateLogDetail();
        require('./render').render();
      }
      return;
    }
    // 여기서부터는 실제로 다시 읽는다. 완주하기 전에 밀려나면 낡은 지문이 남지 않도록 먼저 지운다.
    invalidateLogCache();

    const baseFormat = '%x01%H%x00%P%x00%D%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s';
    const buildArgs = (limit, recoveryHashes) => {
      const args = [
        '--no-optional-locks',
        'log',
        '--date-order',
        '--no-show-signature',
        '--no-notes',
        '--all',
        '--max-count=' + limit,
        '--format=' + baseFormat,
      ];
      if (stashHashes.length > 0) args.push(...stashHashes);
      if (recoveryHashes && recoveryHashes.length > 0) args.push(...recoveryHashes);
      return args;
    };
    const loadRecovery = () => gitReflogRecoveries(state.cwd, 250, 64, 256)
      .catch(() => ({ hashes: [], refsByHash: {} }));

    // 1차: 커밋 목록. 한도를 나눠 올리지 않고 요청 한도로 한 번에 읽는다(LOG_FULL_LIMIT 주석 참고).
    // _logSeq로 out-of-order 가드.
    const limit = _logRequestedLimit;
    const logRes = await readLogShared(buildArgs(limit, []), stashHashes, stashFullHashes, limit, seq, !!options.force);
    if (!logRes || _logSeq !== seq) return;
    // 실패(타임아웃·비정상 종료)를 "커밋 0건"으로 받아들이면 목록이 통째로 지워지고
    // 화면에는 "아직 커밋이 없습니다"가 뜬다 — 저장소가 빈 것과 구분되지 않는다.
    // 직전 목록은 그대로 두고 실패만 표시한다. 지문은 위에서 이미 지웠으므로 다음
    // refreshLog 가 다시 조회한다.
    if (!logRes.ok) {
      state.logLoadFailed = true;
      state.logLoading = false;
      if (state.rightView === 'log') require('./render').render();
      return;
    }
    state.logLoadFailed = false;
    const commits = parseLogRaw(logRes.text, { refsByHash: {} }, new Set());
    const previousCursor = state.logCursor;
    applyLogGraphRows(buildLogGraphRows(commits, stashFullHashes));
    _lastGraphHasRecovery = false;
    state.logLoadedLimit = commits.length;
    state.logHasMore = commits.length >= limit;
    state.logLoading = false;
    const selectedHead = selectPendingLogHead(previousCursor);
    if (state.rightView === 'log') {
      updateLogDetail({ headerOnly: !selectedHead });
      require('./render').render();
    }

    // 2차: 유실 커밋 보강. 화면에서 꺼 두었으면 조회 자체를 하지 않는다 — reflog 와
    // 그 뒤의 재조회로 프로세스를 최대 3개 더 쓰는데, 받아 온 유실 커밋은 그리기 단계
    // (buildLogGraphRows)에서 어차피 전부 걸러진다. 토글을 다시 켤 때 캐시에 유실 커밋이
    // 없으면 그때 재조회한다 — logCacheHasRecovery() 를 보는 쪽이 그 판정을 한다.
    if (!ui.logShowRecovery) {
      state.recoveryRefs = {};
      markLogCached(logFingerprint, seq);
      return;
    }

    _logExpansionRunning = true;
    _logRecoverySeq = seq;
    beginPanelLoading('logRecovery');
    try {
      const recovery = await loadRecovery();
      if (_logSeq !== seq) return;
      state.recoveryRefs = recovery.refsByHash || {};
      const recoveryHashSet = new Set(recovery.hashes || []);
      // 유실 커밋이 없으면 1차 결과가 곧 최종이다. 재조회할 것이 없으므로 그대로 캐시한다.
      if (recoveryHashSet.size === 0) {
        _lastGraphHasRecovery = true;
        markLogCached(logFingerprint, seq);
        return;
      }

      const recoveredRes = await runLogRead(buildArgs(limit, recovery.hashes || []));
      if (_logSeq !== seq) return;
      // 보강 재조회가 실패했다 — 화면은 1차 결과 그대로 두고 캐시하지 않는다.
      if (!recoveredRes.ok) return;
      const recoveredCommits = parseLogRaw(recoveredRes.text, recovery, recoveryHashSet);
      // 재조회가 빈손으로 왔다 — 화면은 1차 결과 그대로다. 실패했을 수 있는 결과를
      // 캐시하면 지문이 바뀔 때까지 그 상태에 묶이므로 여기서는 기록하지 않는다.
      if (recoveredCommits.length === 0 && commits.length > 0) return;
      applyLogGraphRows(buildLogGraphRows(recoveredCommits, stashFullHashes));
      _lastGraphHasRecovery = true;
      state.logLoadedLimit = recoveredCommits.length;
      state.logHasMore = recoveredCommits.length >= limit;
      if (state.rightView === 'log') updateLogDetail();
      markLogCached(logFingerprint, seq);
      if (state.rightView === 'log') require('./render').render();
    } finally {
      if (_logSeq === seq) _logExpansionRunning = false;
    }
  })().catch(() => {
    if (_logSeq !== seq) return;
    _logExpansionRunning = false;
    state.logLoading = false;
    state.logLoadingMore = false;
    if (state.rightView === 'log') require('./render').render();
  }).finally(() => {
    if (_logRecoverySeq !== seq) return;
    endPanelLoading('logRecovery');
    if (state.rightView === 'log') require('./render').render();
  });
}

function loadMoreLog() {
  if (!state.cwd || !state.isGitRepo) return false;
  abandonStaleLogLoad();
  if (state.logLoading || state.logLoadingMore || !state.logHasMore) return false;
  _logExpansionRunning = false;
  if (_logLimitCwd !== state.cwd) {
    _logLimitCwd = state.cwd;
    _logRequestedLimit = LOG_FULL_LIMIT;
  }

  _logRequestedLimit += LOG_PAGE_SIZE;
  const targetLimit = _logRequestedLimit;

  const stashRefList = state.stashes;
  ui.stashMap = new Map();
  const stashHashes = [];
  const stashFullHashes = new Set();
  for (const s of stashRefList) {
    ui.stashMap.set(s.shortHash, s.ref);
    stashHashes.push(s.hash);
    stashFullHashes.add(s.hash);
  }

  const seq = ++_logSeq;
  state.logLoadingMore = true;
  beginLogLoading();
  if (ui.logShowRecovery) {
    _logRecoverySeq = seq;
    beginPanelLoading('logRecovery');
  }
  acquireSpinner();
  require('./render').render();

  (async () => {
    // refreshLog 와 같은 이유로, Recovery 가 꺼져 있으면 reflog 조회를 건너뛴다.
    const recovery = ui.logShowRecovery
      ? await gitReflogRecoveries(state.cwd, 250, 64, 256).catch(() => ({ hashes: [], refsByHash: {} }))
      : { hashes: [], refsByHash: {} };
    if (_logSeq !== seq) return;
    state.recoveryRefs = recovery.refsByHash || {};
    const recoveryHashSet = new Set(recovery.hashes || []);
    const baseFormat = '%x01%H%x00%P%x00%D%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s';
    const args = [
      '--no-optional-locks',
      'log',
      '--date-order',
      '--no-show-signature',
      '--no-notes',
      '--all',
      '--max-count=' + targetLimit,
      '--format=' + baseFormat,
    ];
    if (stashHashes.length > 0) args.push(...stashHashes);
    if (recovery.hashes && recovery.hashes.length > 0) args.push(...recovery.hashes);

    const logRes = await runLogRead(args);
    if (_logSeq !== seq) return;
    // 더 읽기가 실패했으면 이미 보이는 목록을 빈 결과로 덮지 않는다. 한도만 되돌려
    // 다음 시도가 같은 범위를 다시 요청하게 한다.
    if (!logRes.ok) {
      _logRequestedLimit = Math.max(LOG_FULL_LIMIT, _logRequestedLimit - LOG_PAGE_SIZE);
      return;
    }
    state.logLoadFailed = false;
    const commits = parseLogRaw(logRes.text, recovery, recoveryHashSet);
    // 커서·위치는 applyLogGraphRows 가 보던 자리에 맞춘다. 예전에는 요청할 때의 값으로 되돌렸는데,
    // 더 읽기는 목록 끝으로 스크롤할 때 시작되므로 읽는 동안 더 내려간 만큼 화면이 되돌아갔다.
    applyLogGraphRows(buildLogGraphRows(commits, stashFullHashes));
    _lastGraphHasRecovery = ui.logShowRecovery;
    state.logLoadedLimit = targetLimit;
    state.logHasMore = commits.length >= targetLimit;
    if (state.rightView === 'log') updateLogDetail();
  })().catch(() => {
    if (_logSeq === seq) state.logHasMore = false;
  }).finally(() => {
    const isCurrent = _logSeq === seq;
    if (_logRecoverySeq === seq) endPanelLoading('logRecovery');
    if (isCurrent) {
      state.logLoading = false;
      state.logLoadingMore = false;
    }
    releaseSpinner();
    if (isCurrent && state.rightView === 'log') require('./render').render();
  });
  return true;
}

function selectedLogRef() {
  if (state.logSelectables.length === 0) return null;
  const idx = state.logSelectables[Math.min(state.logCursor, state.logSelectables.length - 1)];
  return state.logItems[idx] || null;
}

// 커밋 상세(본문+패치) 캐시 — 최근 것 몇 개만, 큰 패치가 메모리를 붙잡지 않게 총량도 묶는다.
const COMMIT_DETAIL_CACHE_MAX = 16;
const COMMIT_DETAIL_CACHE_CHARS = 8 * 1024 * 1024;
const _commitDetailCache = new Map();
function rememberCommitDetail(key, raw) {
  if (raw.length > COMMIT_DETAIL_CACHE_CHARS / 4) return;
  _commitDetailCache.delete(key);
  _commitDetailCache.set(key, raw);
  let total = 0;
  for (const value of _commitDetailCache.values()) total += value.length;
  while (_commitDetailCache.size > COMMIT_DETAIL_CACHE_MAX || total > COMMIT_DETAIL_CACHE_CHARS) {
    const [oldestKey, oldest] = _commitDetailCache.entries().next().value;
    _commitDetailCache.delete(oldestKey);
    total -= oldest.length;
  }
}

// 지금 상세에 올라 있는(또는 올리는 중인) 커밋과 그 단계 — 'header'(헤더만) | 'loading' | 'full'.
// 갱신은 로그가 그대로여도 이 함수를 다시 부른다(상태 갱신 한 번에 한 번). 같은 커밋이어도 매번 헤더만
// 남겼다가 패치를 다시 얹어서, 그 사이 한 프레임 동안 상세가 짧아지고 스크롤 위치가 0으로 잘렸으며
// 접어 둔 파일도 펼쳐졌다(2026-11-19 Com2uX 창 기록: 상태 갱신 직후마다 상세 영역이 한 줄 올라갔다
// 26~56ms 뒤 돌아옴). 같은 커밋이 이미 있거나 오는 중이면 그대로 둔다.
let _logDetailKey = '';
let _logDetailPhase = '';

function updateLogDetail(options = {}) {
  const item = selectedLogRef();
  if (!item) {
    ui.collapsedDetailFiles.clear();
    state.diffScrollX = 0;
    endPanelLoading('logDetail');
    state.logDetailLines = [];
    _logDetailKey = '';
    _logDetailPhase = '';
    return;
  }
  const lines = [];
  const separator = '\u2500'.repeat(40);

  lines.push(t('ui.commitLabel') + item.hash);
  if (item.authorName || item.authorDate) {
    const emailPart = item.authorEmail ? ' <' + item.authorEmail + '>' : '';
    const dateStr = item.authorDate ? formatDateTime(item.authorDate) : '';
    lines.push(t('ui.authorLabel') + (item.authorName || '') + emailPart + (dateStr ? '  ' + dateStr : ''));
  }
  if (item.committerName || item.committerDate) {
    const emailPart = item.committerEmail ? ' <' + item.committerEmail + '>' : '';
    const dateStr = item.committerDate ? formatDateTime(item.committerDate) : '';
    lines.push(t('ui.committerLabel') + (item.committerName || '') + emailPart + (dateStr ? '  ' + dateStr : ''));
  }

  lines.push(separator);
  const headerLines = [...lines];

  // 커밋 메시지 본문은 패치와 같은 git show 한 번으로 와서, 메시지까지 패치를 기다렸다. 그 기다림은
  // 패치 처리보다 프로세스 한 번의 값이다(2026-11-29 Com2uX 실측: git show 가 기록상 중앙값 0.58초·
  // 상위 10% 1.7초, 1.8MB 패치도 git 자체는 0.3초, 본문만 따로 읽어도 프로세스 시작에 그만큼 든다).
  // 그래서 따로 읽지 않고, 로그 조회(%s)로 이미 들고 있는 제목을 헤더와 함께 먼저 보인다. 본문이
  // 오면 그 첫 줄이 이 자리를 그대로 이어받는다.
  const subjectLines = item.subject ? [item.subject] : [];
  lines.push(...subjectLines);

  const recoveryLines = [];
  if (item.isRecovery) {
    recoveryLines.push('');
    recoveryLines.push(t('refresh.recoveryReflogOnlyCommit'));
    if (item.recoveryRef && item.recoveryRef.selector) {
      recoveryLines.push(t('ui.reflogLabel') + item.recoveryRef.selector);
    }
    if (item.recoveryRef && item.recoveryRef.subject) {
      recoveryLines.push(t('ui.eventLabel') + item.recoveryRef.subject);
    }
  }

  lines.push(...recoveryLines);
  lines.push(separator);

  // 헤더(해시·작성자·날짜·유실 정보)가 같으면 같은 상세다.
  const detailIdentity = state.cwd + '\n' + lines.join('\n');
  if (detailIdentity === _logDetailKey && state.logDetailLines.length > 0
    && (_logDetailPhase === 'full' || _logDetailPhase === 'loading' || options.headerOnly)) {
    return;
  }
  ui.collapsedDetailFiles.clear();
  state.diffScrollX = 0;

  // Show header immediately, load body/diff async.
  state.logDetailLines = [...lines];
  _logDetailKey = detailIdentity;
  _logDetailPhase = options.headerOnly ? 'header' : 'loading';
  const seq = ++_logDetailSeq;
  if (options.headerOnly) { endPanelLoading('logDetail'); return; }
  // 본문/패치가 도착할 때까지 상세 끝에 스피너를 붙인다.
  beginPanelLoading('logDetail');
  const stashRef = ui.stashMap.get(item.ref);
  // 커밋은 해시가 같으면 내용도 같다. 로그 갱신마다 같은 커밋의 패치를 다시 읽고 있었다
  // (실사용 기록: 창 하나가 5시간에 72번). 스태시는 stash@{n} 의 뜻이 바뀌므로 담지 않는다.
  const detailKey = !stashRef && item.ref && /^[0-9a-f]{40,64}$/.test(item.hash || '')
    ? item.ref + ' ' + item.hash : '';
  const cachedDetail = detailKey ? _commitDetailCache.get(detailKey) : undefined;
  const promise = cachedDetail !== undefined
    ? Promise.resolve(cachedDetail)
    : stashRef
      ? gitExec(['stash', 'show', '-p', stashRef], state.cwd, 30000)
      : gitExec(['show', '--format=%B%x00', '--patch', item.ref], state.cwd, 30000).then(raw => {
        if (detailKey && raw) rememberCommitDetail(detailKey, raw);
        return raw;
      });
  promise.then(raw => {
    if (_logDetailSeq !== seq) return;
    endPanelLoading('logDetail');
    const detailLines = [];
    if (stashRef) {
      detailLines.push(...lines);
      for (const l of raw.split('\n')) {
        detailLines.push(l.replace(/\r/g, ''));
      }
    } else {
      const normalized = raw.replace(/\r/g, '');
      const markerIdx = normalized.indexOf('\x00');
      const bodyRaw = markerIdx >= 0 ? normalized.substring(0, markerIdx).trim() : '';
      const patchRaw = (markerIdx >= 0 ? normalized.substring(markerIdx + 1) : normalized).replace(/^\n+/, '');
      detailLines.push(...headerLines);
      if (bodyRaw) {
        for (const l of bodyRaw.split('\n')) {
          detailLines.push(l.replace(/[\r\n]/g, ''));
        }
      } else {
        // 본문이 비어 온 경우(읽기 실패는 gitExec 가 빈 출력으로 준다)에도 먼저 보인 제목을 걷지 않는다.
        detailLines.push(...subjectLines);
      }
      detailLines.push(...recoveryLines);
      detailLines.push(separator);
      for (const l of patchRaw.split('\n')) {
        detailLines.push(l.replace(/\r/g, ''));
      }
    }
    state.logDetailLines = detailLines;
    _logDetailPhase = 'full';
    require('./render').render();
  }, () => {
    // 실패로 끝나도 스피너는 걷는다. 더 새 요청이 떠 있으면 그 쪽 것은 건드리지 않는다.
    if (_logDetailSeq !== seq) return;
    endPanelLoading('logDetail');
    _logDetailPhase = 'header';   // 다음에 다시 부르면 다시 읽는다
    require('./render').render();
  });
}

function formatDateTime(isoStr) {
  try {
    const d = new Date(isoStr);
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const h = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const s = String(d.getSeconds()).padStart(2, '0');
    return y + '-' + mo + '-' + day + ' ' + h + ':' + mi + ':' + s;
  } catch {
    return isoStr;
  }
}

// 빠른 커서 이동 시 spawn 큐 누적을 막기 위해 실제 fetch는 80ms debounce.
// 헤더/스크롤 reset은 즉시 처리해 시각적 즉응을 유지하고, _diffSeq로 out-of-order 결과를 가드한다.
const DIFF_DEBOUNCE_MS = 80;
let _diffDebounceTimer = null;

function updateDiff() {
  const item = selectedItem();
  // 폴더 줄에는 볼 diff 가 없다. 여러 파일을 한데 이어 붙여 봐야 어느 줄이 어느 파일인지
  // 알 수 없으므로, 파일을 고르라는 평소 안내를 그대로 둔다.
  if (!item || item.kind === 'dir') {
    if (_diffDebounceTimer) { clearTimeout(_diffDebounceTimer); _diffDebounceTimer = null; }
    endPanelLoading('diff');
    state.diffLines = [];
    state.conflictView = null;
    state.currentDiffFile = null;
    state.diffScrollOffset = 0;
    state.diffScrollX = 0;
    return;
  }
  const fileChanged = state.currentDiffFile !== item.file;
  state.currentDiffFile = item.file;
  if (fileChanged) {
    state.diffScrollOffset = 0;
    state.diffScrollX = 0;
    state.diffLines = [];
    state.conflictView = null;
  }

  // 보여 줄 것이 없는 동안에만 스피너를 켠다 — 이미 그려진 diff를 다시 읽는 경우(스테이징,
  // 백그라운드 refresh)엔 화면이 비지 않으니 알릴 것도 없고, 프레임마다 다시 그릴 이유도 없다.
  // debounce 전에 켜야 기다리는 80ms 동안 "Select a file to view diff" 안내가 잘못 보이지 않는다.
  const showsNothing = state.diffLines.length === 0
    && !(state.conflictView && state.conflictView.file === item.file);
  if (showsNothing) beginPanelLoading('diff');

  const seq = ++_diffSeq;
  if (_diffDebounceTimer) clearTimeout(_diffDebounceTimer);
  _diffDebounceTimer = setTimeout(() => {
    _diffDebounceTimer = null;
    if (_diffSeq !== seq) return;

    if (item.status === 'U') {
      gitReadConflictFile(state.cwd, item.file).then(conflictView => {
        if (_diffSeq !== seq) return;
        endPanelLoading('diff');
        state.conflictView = conflictView;
        state.diffLines = [];
        if (ui.mergeConflictFile !== item.file) {
          ui.mergeConflictFile = item.file;
          ui.mergeChunkCursor = 0;
          ui.mergeChunkSelections = {};
        }
        ensureConflictSelections(conflictView);
        require('./render').render();
      }, () => {
        if (_diffSeq !== seq) return;
        endPanelLoading('diff');
        require('./render').render();
      });
      return;
    }

    state.conflictView = null;
    let args;
    if (item.type === 'staged') {
      args = ['diff', '--cached', '--', item.file];
    } else if (item.type === 'unstaged') {
      args = ['diff', '--', item.file];
    } else {
      args = ['diff', '--no-index', '--', '/dev/null', item.file];
    }
    const show = raw => {
      endPanelLoading('diff');
      state.conflictView = null;
      state.diffLines = raw.split('\n');
      require('./render').render();
    };
    const cacheKey = item.type + '\u0000' + item.file;
    diffSignature(item).then(sig => {
      if (_diffSeq !== seq) return null;
      const hit = sig ? _diffCache.get(cacheKey) : null;
      if (hit && hit.sig === sig) {
        // 파일도 인덱스도 HEAD 도 그대로다 — git 을 띄우지 않고 지난 결과를 그대로 쓴다.
        rememberDiff(cacheKey, hit);
        show(hit.raw);
        return null;
      }
      return readDiffText(args).then(raw => {
        if (_diffSeq !== seq) return;
        // 실패·중단한 조회를 빈 diff 로 그리지 않는다. 이미 보이던 내용은 그대로 둔다.
        if (raw === null) {
          endPanelLoading('diff');
          require('./render').render();
          return;
        }
        if (sig) rememberDiff(cacheKey, { sig, raw });
        show(raw);
      });
    }).catch(() => {
      if (_diffSeq !== seq) return;
      endPanelLoading('diff');
      require('./render').render();
    });
  }, DIFF_DEBOUNCE_MS);
}

// ── diff 캐시 ──
// 파일을 고를 때마다 git diff 를 띄웠다. 프로세스 하나에 초 단위가 드는 환경에서는 방금 본
// 파일로 돌아가는 것조차 매번 기다려야 한다. diff 의 입력은 작업 트리의 그 파일, 인덱스,
// HEAD 셋뿐이므로 그 셋이 그대로면 결과도 그대로다. 지문은 fs.stat 몇 번으로 만든다(호스트
// RPC 중 비싼 것은 프로세스 실행뿐이다).
//   - 지문을 못 만들면(gitDir 미확정 등) 캐시하지 않고 종전대로 읽는다
//   - 실패한 조회는 넣지 않는다
//   - 사용자가 직접 누른 새로고침은 invalidateDiffCache() 로 비운다 — .gitattributes 나
//     diff 설정처럼 지문이 잡지 못하는 변화를 반영할 길이다
const DIFF_CACHE_MAX = 32;
const DIFF_CACHE_CHARS = 6 * 1024 * 1024;
const _diffCache = new Map();
let _diffCacheCwd = '';

function invalidateDiffCache() {
  _diffCache.clear();
}

function rememberDiff(key, entry) {
  if (entry.raw.length > DIFF_CACHE_CHARS / 4) return;
  _diffCache.delete(key);
  _diffCache.set(key, entry);
  let total = 0;
  for (const value of _diffCache.values()) total += value.raw.length;
  while (_diffCache.size > DIFF_CACHE_MAX || total > DIFF_CACHE_CHARS) {
    const [oldestKey, oldest] = _diffCache.entries().next().value;
    _diffCache.delete(oldestKey);
    total -= oldest.raw.length;
  }
}

async function diffSignature(item) {
  if (!state.gitDir || !state.cwd) return '';
  if (_diffCacheCwd !== state.cwd) {
    _diffCache.clear();
    _diffCacheCwd = state.cwd;
  }
  const sep = (process.platform === 'win32') ? '\\' : '/';
  try {
    const [file, index, head, headLog] = await Promise.all([
      hecaton.fs.stat({ path: state.cwd + sep + item.file }).catch(() => null),
      statMtimeOrMissing(state.gitDir + sep + 'index'),
      statMtimeOrMissing(state.gitDir + sep + 'HEAD'),
      statMtimeOrMissing(state.gitDir + sep + 'logs' + sep + 'HEAD'),
    ]);
    // 파일 시각을 읽지 못하면 "그대로인지" 알 수 없다 — 캐시하지 않는다. 지워진 파일은
    // 그 자체가 상태이므로 missing 으로 적는다.
    if (!file) return '';
    const fileSig = file.exists ? (file.mtime_ms || 0) + ':' + (file.size || file.size_bytes || 0) : 'missing';
    if (file.exists && !file.mtime_ms) return '';
    return [fileSig, index, head, headLog].join('|');
  } catch { return ''; }
}

// diff 본문을 읽는다. 실패·중단이면 null. `diff --no-index` 는 차이가 있으면 1 로 끝나므로
// 0 과 1 을 모두 성공으로 본다.
async function readDiffText(args) {
  const result = await require('./git-process').read({ program: 'git', args, cwd: state.cwd, timeout_ms: 30000 });
  if (!result || !result.ok || result.error || result.error_code || result.__rpcError
      || result.cancelled || result.timed_out) return null;
  const code = result.exit_code !== undefined ? result.exit_code : null;
  if (code !== null && code !== 0 && code !== 1) return null;
  return (result.stdout || '').replace(/\r\n/g, '\n');
}

function refreshFresh() {
  if (!state.cwd || !state.isGitRepo) {
    state.freshItems = [];
    return;
  }

  const items = [];
  const seen = new Set();
  const now = new Date();

  // Use already-loaded state data instead of calling gitStatus() again
  for (const f of state.unstaged) {
    if (seen.has(f.file)) continue;
    seen.add(f.file);
    items.push({
      file: f.file, status: f.status, author: '', date: now.toISOString(),
      commitHash: '', commitMsg: '', isPending: true, isDeleted: f.status === 'D',
    });
  }
  for (const f of state.untracked) {
    if (seen.has(f.file)) continue;
    seen.add(f.file);
    items.push({
      file: f.file, status: '?', author: '', date: now.toISOString(),
      commitHash: '', commitMsg: '', isPending: true, isDeleted: false,
    });
  }
  for (const f of state.staged) {
    if (seen.has(f.file)) continue;
    seen.add(f.file);
    items.push({
      file: f.file, status: f.status, author: '', date: now.toISOString(),
      commitHash: '', commitMsg: '', isPending: true, isDeleted: f.status === 'D',
    });
  }

  // Show pending items immediately
  state.freshItems = [...items];
  if (state.freshItems.length === 0) state.freshCursor = 0;
  else state.freshCursor = Math.min(state.freshCursor, state.freshItems.length - 1);

  // Collect historical changes async if days > 0
  const tw = FRESH_TIME_WINDOWS[state.freshTimeWindow] || FRESH_TIME_WINDOWS[1];
  if (tw.days > 0) {
    const seq = ++_freshSeq;
    gitExec(['log', '--max-count=' + FRESH_LOG_MAX_COUNT, '--since=' + tw.days + '.days.ago', '--name-status', '--pretty=format:__COMMIT__%h|%an|%aI|%s'], state.cwd, 30000).then(raw => {  // i18n-ok: git 인자·포맷 문자열
      if (_freshSeq !== seq) return;
      let currentCommit = null;
      for (const line of raw.split('\n')) {
        if (line.startsWith('__COMMIT__')) {
          const parts = line.substring(10).split('|');
          currentCommit = { hash: parts[0] || '', author: parts[1] || '', date: parts[2] || '', msg: parts.slice(3).join('|') };
          continue;
        }
        if (!currentCommit || !line.trim()) continue;
        const tabs = line.split('\t');
        if (tabs.length < 2) continue;
        const logStatus = tabs[0].charAt(0);
        let file;
        if (logStatus === 'R' && tabs.length >= 3) file = tabs[2];
        else file = tabs[1];
        if (seen.has(file)) continue;
        seen.add(file);
        items.push({
          file, status: logStatus, author: currentCommit.author, date: currentCommit.date,
          commitHash: currentCommit.hash, commitMsg: currentCommit.msg, isPending: false, isDeleted: logStatus === 'D',
        });
      }
      items.sort((a, b) => new Date(b.date) - new Date(a.date));
      state.freshItems = items;
      if (state.freshItems.length === 0) state.freshCursor = 0;
      else state.freshCursor = Math.min(state.freshCursor, state.freshItems.length - 1);
      require('./render').render();
    });
  }
}

function updateFreshDetail() {
  const item = state.freshItems[state.freshCursor];
  if (!item) {
    endPanelLoading('freshDetail');
    state.freshDetailLines = [];
    state.diffScrollX = 0;
    return;
  }

  const fileChanged = state._freshDetailFile !== item.file;
  state._freshDetailFile = item.file;
  if (fileChanged) {
    state.diffScrollX = 0;
    state.freshDetailLines = [];
  }
  // diff 쪽과 같은 기준 — 이미 그려진 내용이 있으면 스피너를 켜지 않는다.
  if (state.freshDetailLines.length === 0) beginPanelLoading('freshDetail');

  const seq = ++_freshDetailSeq;
  let promise;
  if (item.isPending) {
    if (item.status === '?') {
      promise = gitExec(['diff', '--no-index', '--', '/dev/null', item.file], state.cwd);
    } else {
      promise = gitExec(['diff', '--', item.file], state.cwd);
    }
  } else {
    promise = gitExec(['show', item.commitHash, '--', item.file], state.cwd, 30000);
  }
  promise.then(raw => {
    if (_freshDetailSeq !== seq) return;
    endPanelLoading('freshDetail');
    // 여기서 걸러 두면 스크롤 한계 계산까지 한 배열만 보게 된다 — 이 목록은
    // 화면 표시 전용이라(패치를 만들지 않는다) 원본을 남길 이유가 없다.
    state.freshDetailLines = stripDiffFileHeaders(raw.split('\n'));
    require('./render').render();
  }, () => {
    if (_freshDetailSeq !== seq) return;
    endPanelLoading('freshDetail');
    require('./render').render();
  });
}

module.exports = {
  buildFileList, selectedItem, clampCursor,
  expandFileTargets, stageAllPaths, sectionRangeAt, setFileTreeView, toggleFileDir,
  refreshAsync, refreshLog, loadMoreLog, cancelLogLoad, cancelSlowReads, invalidateDiffCache, logLoadElapsedSeconds, buildLogGraphRows, rebuildLogGraphRows, syncLogSelectionFilter, selectionFilterActive, logCacheHasRecovery, selectedLogRef, selectLogHead, updateLogDetail, updateDiff,
  formatDateTime,
  FRESH_TIME_WINDOWS, refreshFresh, updateFreshDetail,
  refreshInBackground,
  refreshTouchedInBackground,
  statusOutputMatchesState, applyPolledStatus,
  getLastUserRefreshTime, touchUserRefreshTime, applyStageToState, applyUnstageToState,
  removeIndexLock,
  invalidateCommitterCache,
  // 테스트용: TTL 만료를 흉내낸다. 캐시 내용은 그대로 두고 나이만 되돌린다.
  __expireCommitterCache() { _committerCacheAt = 0; },
  computeRefsTreeSignature,
  currentBranchRemote,
  branchRemoteFor,
};
