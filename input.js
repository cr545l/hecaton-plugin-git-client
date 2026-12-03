const { t } = require('./i18n');
const perms = require('./permissions');
const { ESC, CSI, ansi } = require('./ansi');
const { state, ui } = require('./state');
const branchSelection = require('./branch-selection');
const hostScroll = require('./scroll');
const tooltip = require('./tooltip');
const { gitStageAll, gitUnstageAll, gitStashSave, gitUnsetConfigLocal,
  gitCommitAsync, gitCommitAmendAsync, gitCommitMessage, gitFetchAsync, gitPullAsync, gitPushAsync, gitPushToRemoteAsync,
  splitUpstreamRef,
  gitRebaseAsync, gitRebaseContinueAsync, gitRebaseAbortAsync, gitRebaseSkipAsync,
  gitMergeAbort, gitCherryPickAbort, gitCherryPickSkip, gitRevertAbort, gitRevertSkip,
  gitStageAsync, gitStageMultiple, gitUnstageMultiple,
  gitWriteRebaseMessage, gitCheckRebaseConflicts, gitWriteConflictResolution,
  buildHunkPatchText, gitApplyPatchText,
} = require('./git');
const { startSpinner, updateSpinner, stopSpinner, showToast } = require('./spinner');
// 동작 가능 여부는 actions.js 한 곳에서 판정한다 — 화면의 딤 처리와 여기의 차단이
// 같은 규칙을 봐야 "보이는데 안 눌린다"가 생기지 않는다.
const { guardAction, runOrQueue, isEnabled, disabledReason, stageableTargets, unstageableTargets, hunkButtonId, SCOPE } = require('./actions');
// 이 작업이 무엇을 붙잡는지 startSpinner 에 함께 넘긴다 — 넘기지 않으면 예전처럼
// 전부 붙잡은 것으로 보고 모든 쓰기를 막는다(보수적 기본값).
const { INDEX, WORKTREE, REFS, REMOTE, STASH, CONFIG } = SCOPE;
// 자주 쓰는 묶음 — 뜻은 context-menu.js 의 같은 이름 주석 참고.
const CHECKOUT_SCOPES = [INDEX, WORKTREE, REFS];
const WORKTREE_SCOPES = [INDEX, WORKTREE];
const COMMIT_SCOPES = [INDEX, REFS];
const PULL_SCOPES = [INDEX, WORKTREE, REFS, REMOTE];
const { buildFileList, selectedItem, sectionRangeAt, setFileTreeView, toggleFileDir, selectedLogRef, selectLogHead, refreshAsync, refreshLog, loadMoreLog, rebuildLogGraphRows, syncLogSelectionFilter, logCacheHasRecovery, updateLogDetail, updateDiff, FRESH_TIME_WINDOWS, refreshFresh, updateFreshDetail, refreshInBackground, refreshTouchedInBackground, applyStageToState, applyUnstageToState, touchUserRefreshTime, invalidateCommitterCache } = require('./refresh');
const { render, requestRender, revealBranch, logBranchRefAt } = require('./render');
const commitSummary = require('./commit-summary');
const commitWrap = require('./commit-wrap');
const { buildHistoryContextMenuItems, buildStashContextMenuItems, buildFileContextMenuItems, buildDirContextMenuItems, buildRemotesContextMenuItems, buildPushRemoteMenuItems, buildBranchesContextMenuItems, buildTabContextMenuItems, buildWorktreeContextMenuItems, handleContextMenuAction, runCreateBranch } = require('./context-menu');
const { takeCommitDraft } = require('./persist');

let currentMouseShape = 'default';
function setMouseShape(shape) {
  if (shape !== currentMouseShape) {
    currentMouseShape = shape;
    process.stdout.write(ansi.mouseShape(shape));
  }
}

function actionToKey(action) {
  switch (action) {
    case 'stage':    return 's';
    case 'unstage':  return 'u';
    case 'all':      return 'a';
    case 'commit':   return 'c';
    case 'log':      return 'l';
    case 'rebase':   return 'b';
    case 'refresh':  return 'r';
    case 'error-details': return 'e';
    case 'tab':      return '\t';
    case 'quit':     return 'q';
    default:         return '';
  }
}

const COMMITTER_ACTIONS = new Set([
  'committer-name', 'committer-email', 'reset-committer-name', 'reset-committer-email',
]);

// ── Status 패널 브랜치 트리의 끌어 놓기 ──
// 트리는 브랜치 이름의 첫 '/' 앞을 폴더처럼 묶어 보여 준다(feature/a/b 는 feature 아래 'a/b').
// 그래서 옮길 때도 그 경계 그대로 첫 마디만 갈아 끼운다 — 화면에 보이는 잎 이름은 그대로 있고
// 담긴 폴더만 바뀌어야, 폴더를 옮기는 것처럼 읽힌다.
function branchLeafName(name) {
  const slashIdx = (name || '').indexOf('/');
  return slashIdx >= 0 ? name.substring(slashIdx + 1) : (name || '');
}

// 놓은 자리(prefix)로 옮겼을 때의 새 이름. 자기 폴더에 도로 놓았으면 바꿀 게 없으니 null.
function branchRenameTarget(branch, prefix) {
  if (!branch || prefix == null) return null;
  const leaf = branchLeafName(branch);
  const newName = prefix ? prefix + '/' + leaf : leaf;
  return newName === branch ? null : newName;
}

function isLocalBranch(name) {
  return !!name && state.branches.some(b => b.name === name);
}

// 좌패널의 이 줄에 놓으면 어느 폴더로 가는가. 그룹 헤더(feature/)는 그 폴더,
// 그 안의 브랜치 줄은 그 브랜치가 담긴 폴더, Branches 헤더는 폴더 밖(맨 위)이다.
// 리모트·스태시·워크트리 줄은 브랜치 이름을 옮길 자리가 아니므로 놓을 수 없다.
function branchDropTargetAt(row) {
  if (row < 0 || row >= ui.leftPanelClickMap.length) return null;
  const entry = ui.leftPanelClickMap[row];
  if (!entry) return null;
  if (entry.action === 'toggle-section' && entry.section === 'branches') return { prefix: '' };
  if (entry.action === 'toggle-group' && typeof entry.group === 'string' && entry.group.startsWith('b:')) {
    return { prefix: entry.group.substring(2) };
  }
  if (entry.action === 'goto-branch' && isLocalBranch(entry.branch)) {
    const slashIdx = entry.branch.indexOf('/');
    return { prefix: slashIdx >= 0 ? entry.branch.substring(0, slashIdx) : '' };
  }
  return null;
}

async function handleCommitterAction(action) {
  // 이 함수는 "내가 처리했는가"를 돌려주므로, 내 소관이 아닌 액션은 게이트도 태우지 않는다.
  if (!COMMITTER_ACTIONS.has(action)) return false;
  // committer 설정 변경은 git config 를 고친다 — 쓰기 작업 중에는 미룬다.
  if (!guardAction(action)) return true;
  if (action === 'reset-committer-name' || action === 'reset-committer-email') {
    const key = action === 'reset-committer-name' ? 'user.name' : 'user.email';
    // git config 는 .git/config.lock 을 잡는다 — 같은 CONFIG 를 쓰는 다른 작업
    // (브랜치 추적 설정, 리모트 편집)과 겹치면 "could not lock config file"로 실패한다.
    // 판정표에는 [CONFIG]로 적어 두고 실행이 신고하지 않으면 그 판정이 헛돈다.
    const resetOp = startSpinner(t('input.resettingCommitter'), [CONFIG], action);
    const err = await gitUnsetConfigLocal(state.cwd, key);
    if (err) {
      stopSpinner(resetOp);
      showErrorDialog(err);
      render();
    } else {
      // 방금 내가 바꾼 값이다 — TTL 을 기다리지 않고 다음 refresh 가 바로 다시 읽게 한다.
      invalidateCommitterCache();
      refreshInBackground({}, { message: t('input.resettingCommitter'), settle: true, scopes: resetOp.scopes, button: resetOp.button });
      stopSpinner(resetOp);
    }
    return true;
  }

  if (action === 'committer-name' || action === 'committer-email') {
    const isName = action === 'committer-name';
    state.pendingCommitterEdit = isName ? 'name' : 'email';
    hecaton.dialog.show({
      type: 'input',
      title: isName ? t('input.committerName') : t('input.committerEmail'),
      message: isName ? t('input.enterNameLocalGitCommits') : t('input.enterEmailLocalGitCommits'),
      defaultValue: isName ? (state.committerName || '') : (state.committerEmail || ''),
      buttons: [
        { id: 'ok', label: 'OK', default: true },
        { id: 'cancel', label: t('menu.cancel') },
      ],
    });
    return true;
  }

  return false;
}

function showErrorDialog(msg) {
  require('./operation-error').show(msg);
}

// Detect a branch whose upstream carries a different name, which is what a
// rename leaves behind: `git branch -m` keeps branch.<name>.merge pointing at
// the old remote branch, and a bare `git push` then aborts under the default
// push.default=simple. Returns the parts needed to offer both targets.
function getUpstreamNameMismatch(branch) {
  if (!branch || !branch.upstream) return null;
  const parts = splitUpstreamRef(branch.upstream, state.remotes);
  if (!parts.remote || !parts.branch || parts.branch === branch.name) return null;
  return { remote: parts.remote, local: branch.name, upstream: branch.upstream, upstreamBranch: parts.branch };
}

function shortRefLabel(name) {
  return name.length > 24 ? name.substring(0, 23) + '…' : name;
}

function showPushNameMismatchDialog(info) {
  hecaton.dialog.show({
    type: 'message',
    title: t('menu.push'),
    message: t('input.localBranchTracksWhichHasDifferent', { local: info.local, upstream: info.upstream, local2: info.local, remote: info.remote, local3: info.local, upstreamBranch: info.upstreamBranch }),
    buttons: [
      { id: 'push_local', label: t('input.pushAs', { shortRefLabel: shortRefLabel(info.local) }), default: true },
      { id: 'push_upstream', label: t('input.push', { shortRefLabel: shortRefLabel(info.upstreamBranch) })},
      { id: 'cancel', label: t('menu.cancel') },
    ],
  });
  state.pendingDialogAction = 'push-name-mismatch';
  state.pendingDialogTarget = info;
}

// Push current branch. With multiple remotes, let the user pick one via a
// context menu (handled by 'push_to_remote:' in context-menu.js); otherwise
// push directly to the tracked/sole remote.
//
// 게이트는 호출부(requestPush)가 맡는다 — 예약되어 나중에 실행될 때는 대기열이 이미
// 판정을 마친 뒤라, 여기서 또 보면 같은 검사를 두 번 하게 된다.
function pushCurrentBranch() {
  if (state.remotes.length > 1) {
    hecaton.menu.show({ items: buildPushRemoteMenuItems() }).catch(() => null);
    return;
  }
  const currentBranch = state.branches.find(b => b.isCurrent) || state.branches.find(b => b.name === state.branch);
  const mismatch = getUpstreamNameMismatch(currentBranch);
  if (mismatch) {
    showPushNameMismatchDialog(mismatch);
    return;
  }
  const pushOp = startSpinner(t('menu.pushing'), [REMOTE], 'git-push');
  const pushPromise = currentBranch && !currentBranch.upstream
    ? (state.remotes.length > 0
        ? gitPushToRemoteAsync(state.cwd, state.remotes[0], currentBranch.name)
        : Promise.resolve(t('input.noRemoteConfiguredPush')))
    : gitPushAsync(state.cwd);
  pushPromise.then(async err => {
    if (err) {
      stopSpinner(pushOp);
      showErrorDialog(t('git.pushFailed') + ':\n' + err);
      render();
    } else {
      // 후속 갱신까지가 "Push" 한 동작이다 — 라벨을 이어 주고, 스피너를 넘겨준 뒤 내린다
      // (afterGitOp과 같은 이유: 사이에 참조가 0이 되면 제목이 한 번 깜빡인다).
      refreshInBackground({ metadataOnly: true, forceMeta: true }, { refreshLog: true, refreshFresh: true, message: t('menu.pushing'), settle: true, scopes: pushOp.scopes, button: pushOp.button });
      stopSpinner(pushOp);
    }
  });
}

// ── 리모트 동작의 진입점 ──
// 셋 다 화면에서 대상을 고르지 않는다(무엇을 올리고 받을지는 실행 순간의 HEAD 와
// 업스트림 설정이 정한다). 그래서 지금 막혀 있으면 버리지 않고 예약해 두었다가,
// 붙잡고 있던 작업이 끝날 때 그대로 실행한다 — 커밋을 걸고 곧바로 Push 를 누르는
// 흐름이 이 셋이다. 예약 조건과 그 전제는 actions.QUEUEABLE_ACTIONS 에 있다.
function requestPush() {
  runOrQueue('git-push', pushCurrentBranch);
}

function runFetch() {
  const fetchOp = startSpinner(t('input.fetching'), [REMOTE], 'git-fetch');
  gitFetchAsync(state.cwd).then(async err => {
    if (err) {
      stopSpinner(fetchOp);
      showErrorDialog(err);
      render();
    } else {
      refreshInBackground({ metadataOnly: true }, { refreshLog: true, refreshFresh: true, message: t('input.fetching'), settle: true, scopes: fetchOp.scopes, button: fetchOp.button });
      stopSpinner(fetchOp);
    }
  });
}

function requestFetch() {
  runOrQueue('git-fetch', runFetch);
}

function runPull() {
  const pullOp = startSpinner(t('menu.pulling'), PULL_SCOPES, 'git-pull');
  gitPullAsync(state.cwd).then(async err => {
    if (err) {
      stopSpinner(pullOp);
      showErrorDialog(err);
      render();
    } else {
      refreshInBackground({}, { refreshLog: true, refreshFresh: true, message: t('menu.pulling'), settle: true, scopes: pullOp.scopes, button: pullOp.button });
      stopSpinner(pullOp);
    }
  });
}

function requestPull() {
  runOrQueue('git-pull', runPull);
}

function maybeLoadMoreLog() {
  if (state.rightView !== 'log' || !state.logHasMore || state.logLoadingMore) return;
  const cursorRemaining = state.logSelectables.length > 0
    ? state.logSelectables.length - 1 - state.logCursor
    : Infinity;
  const scrollRemaining = state.logItems.length - (state.logScrollOffset + (ui.lastLogListRows || 0));
  if (cursorRemaining <= 50 || scrollRemaining <= 50) loadMoreLog();
}

function isStaleRebaseError(err) {
  return err && (err.includes('rebase-merge') || err.includes('rebase-apply'));
}

function isRebaseConflictError(err) {
  return err && (err.includes('could not apply') || err.includes('Resolve all conflicts') || err.includes('CONFLICT') || err.includes('fix conflicts') || err.includes('needs merge'));
}

function switchToDiffViewForConflict() {
  if (state.rightView !== 'diff') {
    state.rightView = 'diff';
    updateDiff();
  }
}

function getConflictChunkIndices() {
  if (!state.conflictView) return [];
  return state.conflictView.chunks
    .map((chunk, idx) => chunk.type === 'conflict' ? idx : -1)
    .filter(idx => idx >= 0);
}

function moveConflictChunkCursor(delta) {
  const conflictIndices = getConflictChunkIndices();
  if (conflictIndices.length === 0) return false;
  const currentPos = Math.max(0, conflictIndices.indexOf(ui.mergeChunkCursor));
  const nextPos = Math.max(0, Math.min(conflictIndices.length - 1, currentPos + delta));
  ui.mergeChunkCursor = conflictIndices[nextPos];
  ensureConflictCursorVisible();
  return true;
}

function ensureConflictCursorVisible() {
  const range = ui.mergeChunkLineMap ? ui.mergeChunkLineMap[ui.mergeChunkCursor] : null;
  // 머리말은 고정이라 스크롤되는 건 그 아래뿐이다 — 전체 높이로 계산하면 커서 청크가
  // 머리말 뒤에 숨은 채로 "보인다"고 판단한다.
  const viewport = Math.max(1, ui.conflictBodyH || ui.rightDiffH || 1);
  if (!range) return;
  if (range.start < state.diffScrollOffset) {
    state.diffScrollOffset = range.start;
  } else if (range.end >= state.diffScrollOffset + viewport) {
    state.diffScrollOffset = Math.max(0, range.end - viewport + 1);
  }
}

// 이미 고른 쪽을 다시 누르면 고르기 전으로 돌아간다 — 잘못 누른 선택을 물릴 방법이
// 없으면 화면을 떠났다 오는 것 말고는 되돌릴 수가 없다.
function setConflictSelection(chunkIndex, pick) {
  if (ui.mergeChunkSelections[chunkIndex] === pick) delete ui.mergeChunkSelections[chunkIndex];
  else ui.mergeChunkSelections[chunkIndex] = pick;
}

function buildResolvedConflictContent() {
  if (!state.conflictView) return { ok: false, message: t('input.noConflictViewActive') };
  const outLines = [];
  for (let i = 0; i < state.conflictView.chunks.length; i++) {
    const chunk = state.conflictView.chunks[i];
    if (chunk.type === 'context') {
      outLines.push(...chunk.lines);
      continue;
    }
    const selection = ui.mergeChunkSelections[i];
    if (selection !== 'ours' && selection !== 'theirs' && selection !== 'both') {
      return { ok: false, message: t('input.selectSideEveryConflictChunkBefore') };
    }
    // both 는 화면에 놓인 순서대로 — 왼쪽(ours) 다음 오른쪽(theirs)이다.
    if (selection === 'both') outLines.push(...chunk.ours, ...chunk.theirs);
    else outLines.push(...(selection === 'ours' ? chunk.ours : chunk.theirs));
  }

  let content = outLines.join('\n');
  if (state.conflictView.hasTrailingNewline) content += '\n';
  return { ok: true, content };
}

// commit 모드 amend 토글. 켜는 시점에 메시지가 비어 있으면 HEAD 메시지를 채워 넣는다.
function toggleCommitAmend() {
  if (state.operationState) return;
  state.commitAmend = !state.commitAmend;
  if (state.commitAmend && state.commitMsg.trim() === '') {
    gitCommitMessage(state.cwd, 'HEAD').then(msg => {
      if (state.mode === 'commit' && state.commitAmend && state.commitMsg.trim() === '' && msg) {
        state.commitMsg = msg;
        state.commitCursor = msg.length;  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
        render();
      }
    }).catch(() => null);
  }
  render();
}

// 일반 commit 모드 진입 ('c' 키 / 커밋 버튼 / 입력행 클릭 공용).
// rebase 중이면 rebase 메시지를, 아니면 이전 세션에서 복구된 드래프트를 채운다.
function enterCommitMode() {
  state.mode = 'commit';
  state.commitAmend = false;
  if (state.operationState && state.rebaseMessage) {
    state.commitMsg = state.rebaseMessage;
  } else {
    state.commitMsg = takeCommitDraft() || '';
  }
  state.commitCursor = state.commitMsg.length;  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
  render();
}

// amend를 켠 상태로 commit 모드 진입 (staged 없어도 메시지 수정 가능)
function enterAmendCommitMode() {
  if (state.operationState) return;
  state.mode = 'commit';
  state.commitAmend = true;
  state.commitMsg = '';
  state.commitCursor = 0;
  render();
  gitCommitMessage(state.cwd, 'HEAD').then(msg => {
    if (state.mode === 'commit' && state.commitAmend && state.commitMsg === '' && msg) {
      state.commitMsg = msg;
      state.commitCursor = msg.length;  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
      render();
    }
  }).catch(() => null);
}

// ── 스테이징 실행부 ──
// [s]/[u] 키, 파일 목록 헤더의 Stage/Unstage 버튼이 같은 코드를 쓴다. 대상 계산도
// 활성 여부 판정과 같은 함수(actions.stageableTargets)를 쓰므로, 버튼이 살아 있는데
// 눌러도 아무 일이 없는 어긋남이 생기지 않는다.
// 대상은 부르는 쪽이 정해서 넘긴다 — 예약을 거쳐 나중에 실행될 때 화면의 선택을 다시
// 읽으면 그때는 이미 다른 파일이 골라져 있다(requestStageSelection 참고).
async function runStageSelection(isStage, files) {
  if (!files || files.length === 0) return;
  const op = startSpinner(isStage ? t('menu.staging') : t('menu.unstaging'), [INDEX],
    isStage ? 'stageSelected' : 'unstageSelected');
  if (!isStage) {
    finishStageOp(false, files, await gitUnstageMultiple(state.cwd, files), op, { paths: files });
    return;
  }
  const stageFlow = require('./stage-targets');
  const fallback = files.length === 1 ? t('git.couldNotStage') + files[0]
    : t('git.couldNotStagePrefix') + files.length + t('git.selectedFilesSuffix');
  const { err, expandedDirs, touched } = await stageFlow.stageTargets(state.cwd, files, fallback);
  finishStageOp(true, files, err, op, { paths: touched, dropEntries: expandedDirs });
  if (!err) stageFlow.catchUpExpanded(state.cwd, expandedDirs, late => refreshTouchedInBackground(late));
}

// ── 스테이징 요청 ──
// git add 는 프로세스를 새로 띄우는 일이라, 그 사이에 고른 다음 파일이 예전에는 통째로
// 버려졌다("busy, action ignored"). 이제는 지금 고른 대상을 확정해 예약에 실어 보낸다.
// 연달아 누르면 대상이 한 예약으로 합쳐져(merge:'union') git 도 한 번만 부른다.
//
// 대상 계산은 활성 여부 판정과 같은 함수(actions.stageableTargets)를 쓴다 — 버튼이
// 살아 있는데 눌러도 아무 일이 없는 어긋남이 생기지 않는다.
function requestStageFiles(isStage, files) {
  const id = isStage ? 'stageSelected' : 'unstageSelected';
  // 고를 것이 없으면 판정에 맡긴다 — 사유(Nothing to stage 등)는 그쪽이 안다.
  if (!files || files.length === 0) { guardAction(id); return; }
  runOrQueue(id, list => runStageSelection(isStage, list), { payload: files });
}

function requestStageSelection(isStage) {
  const files = (isStage ? stageableTargets() : unstageableTargets()).map(t => t.file);
  if (files.length === 0) { guardAction(isStage ? 'stageSelected' : 'unstageSelected'); return; }
  state.selectedFiles.clear();
  requestStageFiles(isStage, files);
}

async function runStageAll(isStage) {
  // 트리 모드에서는 폴더 줄도 목록에 있다 — 경로가 없으므로 파일 줄만 센다.
  const files = buildFileList()
    .filter(item => item.kind !== 'dir')
    .filter(item => (isStage ? item.type !== 'staged' && item.type !== 'ignored' : item.type === 'staged'))
    .map(item => item.file);
  if (files.length === 0) return;
  state.selectedFiles.clear();
  const op = startSpinner(isStage ? t('menu.stagingAll') : t('input.unstagingAll'), [INDEX],
    isStage ? 'stageAll' : 'unstageAll');
  if (!isStage) {
    finishStageOp(false, files, await gitUnstageAll(state.cwd), op, { paths: files });
    return;
  }
  // 목록이 전부라고 확신할 수 있으면 그 경로를 종류별로 담는다(stage-targets). 아니면 git 이 직접 찾는다.
  const paths = require('./refresh').stageAllPaths();
  if (!paths) {
    finishStageOp(true, files, await gitStageAll(state.cwd), op);
    return;
  }
  const stageFlow = require('./stage-targets');
  const { err, expandedDirs, touched } = await stageFlow.stageTargets(state.cwd, paths, t('git.couldNotStageAllFiles'));
  finishStageOp(true, files, err, op, { paths: touched, dropEntries: expandedDirs });
  if (!err) stageFlow.catchUpExpanded(state.cwd, expandedDirs, late => refreshTouchedInBackground(late));
}

// 전부 담기/내리기는 대상이 "그때의 전부"라 들고 갈 목록이 없다 — 실행하는 순간의
// 화면을 기준으로 삼는 것이 오히려 사용자가 뜻한 바다.
function requestStageAll(isStage) {
  runOrQueue(isStage ? 'stageAll' : 'unstageAll', () => runStageAll(isStage));
}

// op 은 startSpinner 가 돌려준 작업 표다 — 인덱스만 붙잡는 스테이징은 fetch 같은 다른
// 작업과 겹쳐 돌 수 있으므로, 끝낼 때 자기 것을 지목해야 상대를 대신 끝내지 않는다.
// touched 는 git 에 넘긴 경로다. 있으면 뒤따르는 갱신이 그 파일만 다시 읽는다 — 없으면 전체.
function finishStageOp(isStage, files, err, op, touched) {
  stopSpinner(op);
  if (err) {
    showErrorDialog(err);
    render();
    return;
  }
  if (isStage) applyStageToState(files);
  else applyUnstageToState(files);
  if (touched && Array.isArray(touched.paths)) refreshTouchedInBackground(touched.paths, touched.dropEntries);
  else refreshInBackground({ statusOnly: true });
}

// diff 패널의 [Stage hunk]/[Unstage hunk] 버튼 동작
async function applyHunkAction(hunkIdx) {
  if (!guardAction('hunk-apply')) return;
  const item = selectedItem();
  if (!item || (item.type !== 'staged' && item.type !== 'unstaged')) return;
  const patch = buildHunkPatchText(state.diffLines, hunkIdx);
  if (!patch) {
    showErrorDialog(t('input.failedBuildHunkPatch'));
    render();
    return;
  }
  const isStagedView = item.type === 'staged';
  // 누른 그 hunk 의 버튼만 눌린 채로 둔다 — id 는 render 와 같은 꼴(actions.hunkButtonId).
  const hunkOp = startSpinner(isStagedView ? t('input.unstagingHunk') : t('input.stagingHunk'), [INDEX],
    hunkButtonId(item, hunkIdx));
  const err = await gitApplyPatchText(state.cwd, patch, { cached: true, reverse: isStagedView });
  if (err) {
    stopSpinner(hunkOp);
    showErrorDialog((isStagedView ? t('input.unstageHunk') : t('input.stageHunk')) + t('menu.failed') + err);
    render();
    return;
  }
  await refreshAsync({ statusOnly: true });
  stopSpinner(hunkOp);
  ui.hoveredDiffHunkIdx = -1;
  updateDiff();
  render();
}

async function applyConflictSelections() {
  if (!guardAction('conflict-apply')) return;
  const sel = selectedItem();
  const resolved = buildResolvedConflictContent();
  if (!resolved.ok) {
    showErrorDialog(resolved.message);
    render();
    return;
  }

  const resolveOp = startSpinner(t('input.applyingResolution'), WORKTREE_SCOPES, 'merge-apply');
  const writeErr = await gitWriteConflictResolution(state.cwd, sel.file, resolved.content);
  if (writeErr) {
    stopSpinner(resolveOp);
    showErrorDialog(writeErr);
    render();
    return;
  }

  const stageErr = await gitStageAsync(state.cwd, sel.file);
  if (stageErr) {
    stopSpinner(resolveOp);
    showErrorDialog(stageErr);
    render();
    return;
  }

  await refreshAsync();
  stopSpinner(resolveOp);
  updateDiff();
  render();
}

// 진행 중인 작업(rebase/merge/cherry-pick/revert)의 Continue/Abort/Skip 메뉴를 띄운다.
// 키보드 'b' 단축키용. (상단 title 행의 Abort/Skip 버튼은 개별 클릭으로 직접 처리)
function openOperationMenu() {
  if (!state.operationState) return;
  const op = state.operationState;
  const isRebase = op.type === 'rebase-merge' || op.type === 'rebase-apply';
  const typeLabel = isRebase ? t('action.rebase') : op.type === 'merge' ? 'Merge' : op.type === 'cherry-pick' ? t('action.cherryPick') : 'Revert';
  const buttons = [
    { id: 'continue', label: t('input.continue'), default: true },
    { id: 'abort', label: t('input.abort') },
  ];
  if (op.type !== 'merge') buttons.push({ id: 'skip', label: t('input.skip') });
  buttons.push({ id: 'cancel', label: t('menu.cancel') });
  hecaton.dialog.show({
    type: 'message',
    title: typeLabel,
    message: t('input.chooseAction'),
    buttons,
  });
  state.pendingRebaseMenu = true;
}

async function handleKey(key) {
  if (state.mode === 'normal' && (key === 'e' || key === 'E') && require('./operation-error').reopen()) return;
  // Fresh time window mode intercept
  if (state.freshTimeWindowMode) {
    if (key === CSI + 'D' || key === 'h') { // Left
      state.freshTimeWindow = Math.max(0, state.freshTimeWindow - 1);
      render();
    } else if (key === CSI + 'C' || key === 'l') { // Right
      state.freshTimeWindow = Math.min(FRESH_TIME_WINDOWS.length - 1, state.freshTimeWindow + 1);
      render();
    } else if (key === '\r' || key === '\n') { // Enter
      state.freshTimeWindowMode = false;
      refreshFresh();
      state.diffScrollOffset = 0;
      updateFreshDetail();
      render();
    } else if (key === ESC || key === '\x1b') { // Esc
      state.freshTimeWindowMode = false;
      render();
    }
    return;
  }
  if (state.mode === 'commit') {
    handleCommitInput(key);
    return;
  }
  if (key === ESC && ui.selectedBranchRefs.size > 0) {
    branchSelection.reset();
    ui.leftPanelActiveBranch = null;
    applySelectionFilter();
    render();
    return;
  }
  // 오래 걸리는 히스토리 조회를 끊는다. 경과 시간과 "Esc: 중단" 안내가 화면에 나온 뒤에만
  // 먹는다 — 안내가 없는 짧은 조회를 Esc 한 번으로 조용히 죽이지 않는다.
  if (key === ESC && require('./refresh').cancelLogLoad()) return;
  // 그 밖의 오래 걸리는 조회(새로고침의 status·메타, diff 등)도 같은 키로 끊는다.
  if (key === ESC && require('./refresh').cancelSlowReads()) return;

  // 저장소 밖에서 연 첫 화면의 설정 단축키. 일반 저장소에서는 기존 키 의미를 유지한다.
  if (!state.loading && !state.isGitRepo) {
    const setupAction = key === 'i' || key === 'I' ? 'tab_init'
      : key === 'o' || key === 'O' ? 'tab_change_repo'
      : key === 'c' || key === 'C' ? 'tab_clone'
      : null;
    if (setupAction) {
      await handleContextMenuAction(setupAction);
      return;
    }
  }

  // Ctrl+Shift+P / Cmd+Shift+P: push
  if (key === CSI + '112;6u' || key === CSI + '112;10u') {
    requestPush();
    return;
  }

  // Arrow keys (VT sequences)
  if (key === CSI + 'A' || key === 'k') { // Up
    if (state.rightView === 'diff' && state.focusPanel === 'diff' && state.conflictView) {
      if (moveConflictChunkCursor(-1)) render();
      return;
    }
    if (state.focusPanel === 'status') {
      if (state.rightView === 'fresh') {
        if (state.freshItems.length > 0) {
          state.freshCursor = Math.max(0, state.freshCursor - 1);
          state.diffScrollOffset = 0;
          updateFreshDetail();
        }
      } else if (state.rightView === 'log') {
        if (state.logSelectables.length > 0) {
          state.logCursor = Math.max(0, state.logCursor - 1);
          state.diffScrollOffset = 0;
          updateLogDetail();
        }
      } else {
        const list = buildFileList();
        if (list.length > 0) {
          state.cursor = Math.max(0, state.cursor - 1);
          updateDiff();
        }
      }
    } else {
      state.diffScrollOffset = Math.max(0, state.diffScrollOffset - 1);
    }
    render();
    return;
  }
  if (key === CSI + 'B' || key === 'j') { // Down
    if (state.rightView === 'diff' && state.focusPanel === 'diff' && state.conflictView) {
      if (moveConflictChunkCursor(1)) render();
      return;
    }
    if (state.focusPanel === 'status') {
      if (state.rightView === 'fresh') {
        if (state.freshItems.length > 0) {
          state.freshCursor = Math.min(state.freshItems.length - 1, state.freshCursor + 1);
          state.diffScrollOffset = 0;
          updateFreshDetail();
        }
      } else if (state.rightView === 'log') {
        if (state.logSelectables.length > 0) {
          state.logCursor = Math.min(state.logSelectables.length - 1, state.logCursor + 1);
          state.diffScrollOffset = 0;
          updateLogDetail();
          maybeLoadMoreLog();
        }
      } else {
        const list = buildFileList();
        if (list.length > 0) {
          state.cursor = Math.min(list.length - 1, state.cursor + 1);
          updateDiff();
        }
      }
    } else {
      state.diffScrollOffset++;
    }
    render();
    return;
  }

  // Explicit keyboard movement goes through the same host region as the mouse.
  if (key === CSI + 'C' || key === CSI + 'D') {
    const target = state.focusPanel === 'diff'
      ? (state.rightView === 'log' ? 'logDetail' : state.rightView === 'fresh' ? 'freshDetail' : 'diff')
      : (state.rightView === 'log' ? 'logList' : 'files');
    hostScroll.moveHorizontal(target, key === CSI + 'C' ? 2 : -2);
    render();
    return;
  }

  // Ctrl+A / Cmd+A: select all / deselect all in cursor's group (diff view only)
  if ((key === '\x01' || key === CSI + '97;9u') && state.rightView !== 'log' && state.rightView !== 'fresh') {
    const list = buildFileList();
    if (list.length > 0) {
      const [groupStart, groupEnd] = sectionRangeAt(list, Math.min(state.cursor, list.length - 1));
      const groupSize = groupEnd - groupStart;
      // Check if all in this group are already selected
      let allSelected = groupSize > 0;
      for (let i = groupStart; i < groupEnd; i++) {
        if (!state.selectedFiles.has(i)) { allSelected = false; break; }
      }
      state.selectedFiles.clear();
      if (!allSelected) {
        for (let i = groupStart; i < groupEnd; i++) state.selectedFiles.add(i);
      }
    }
    render();
    return;
  }

  switch (key) {
    case 'v':
    case 'V': {
      if (state.rightView !== 'diff') break;
      const sel = selectedItem();
      if (!sel || (sel.type !== 'staged' && sel.type !== 'unstaged')) break;
      state.diffView = state.diffView === 'side' ? 'unified' : 'side';
      state.diffScrollOffset = 0;
      state.diffScrollX = 0;
      render();
      break;
    }
    case 's': {
      if (state.rightView === 'log') break;
      requestStageSelection(true);
      break;
    }
    case 'u': {
      if (state.rightView === 'log') break;
      requestStageSelection(false);
      break;
    }
    case 'c': {
      if (!guardAction('commit-enter')) break;
      enterCommitMode();
      break;
    }
    case 'A': {
      if (!guardAction('commit-amend')) break;
      enterAmendCommitMode();
      break;
    }
    case 'l':
    case 'L': {
      if (state.rightView === 'diff') {
        state.rightView = 'log';
        refreshLog();
        state.logCursor = 0;
        state.logScrollOffset = 0;
        state.diffScrollOffset = 0;
        updateLogDetail();
      } else if (state.rightView === 'log') {
        state.rightView = 'fresh';
        refreshFresh();
        state.freshCursor = 0;
        state.freshScrollOffset = 0;
        state.diffScrollOffset = 0;
        updateFreshDetail();

      } else {
        state.rightView = 'diff';
        refreshInBackground({ statusOnly: true });
        updateDiff();

      }
      state.focusPanel = 'status';
      render();
      break;
    }
    case '1':
    case '2':
    case '3': {
      if (state.rightView !== 'diff' || !state.conflictView) break;
      const sel = selectedItem();
      if (!sel || sel.status !== 'U') break;
      if (key === '1') setConflictSelection(ui.mergeChunkCursor, 'ours');
      if (key === '2') setConflictSelection(ui.mergeChunkCursor, 'theirs');
      if (key === '3') setConflictSelection(ui.mergeChunkCursor, 'both');
      ensureConflictCursorVisible();
      render();
      break;
    }
    case 'm': {
      if (state.rightView !== 'diff' || !state.conflictView) break;
      await applyConflictSelections();
      break;
    }
    case 'b': {
      // 진행 중인 작업이 있으면 Continue/Abort/Skip 메뉴, 없으면 고른 커밋으로 rebase.
      // 둘은 전제가 다르므로 서로 다른 id 로 판정한다.
      if (state.operationState) {
        if (!guardAction('op-menu')) break;
        openOperationMenu();
      } else {
        if (!guardAction('rebase')) break;
        const logItem = selectedLogRef();
        if (!logItem || !logItem.ref) {
          showErrorDialog(t('input.selectCommitLogViewRebaseOnto'));
          render();
          break;
        }
        if (state.staged.length > 0 || state.unstaged.length > 0) {
          state.pendingRebaseRef = logItem.ref;
          hecaton.dialog.show({
            type: 'message',
            title: t('action.rebase'),
            message: t('menu.youHaveUncommittedLocalChangesWould'),
            buttons: [
              { id: 'stash_rebase', label: t('menu.stashRebase'), default: true },
              { id: 'cancel', label: t('menu.cancel') },
            ],
          });
        } else {
          // Pre-check for conflicts before rebasing
          const logRebaseOp = startSpinner(t('menu.checkingRebase'), CHECKOUT_SCOPES);
          const conflictCheck = await gitCheckRebaseConflicts(state.cwd, logItem.ref);
          if (conflictCheck.willConflict) {
            stopSpinner(logRebaseOp);
            const fileList = conflictCheck.files.length > 0
              ? t('menu.conflictingFiles') + conflictCheck.files.slice(0, 10).join('\n')
              : '';
            state.pendingRebaseRef = logItem.ref;
            hecaton.dialog.show({
              type: 'message',
              title: t('action.rebase'),
              message: t('input.rebaseWillCauseConflictsDoYou', { fileList }),
              buttons: [
                { id: 'rebase_proceed', label: t('action.rebase'), default: true },
                { id: 'cancel', label: t('menu.cancel') },
              ],
            });
            render();
            break;
          }
          updateSpinner(t('menu.rebasing'), logRebaseOp);
          gitRebaseAsync(state.cwd, logItem.ref).then(async err => {
            await refreshAsync();
            stopSpinner(logRebaseOp);
            if (state.rightView === 'log') refreshLog();
            if (err && isStaleRebaseError(err)) {
              state.pendingRebaseRef = logItem.ref;
              hecaton.dialog.show({
                type: 'message',
                title: t('action.rebase'),
                message: t('menu.staleRebaseStateWasFoundAbort'),
                buttons: [
                  { id: 'abort_retry_rebase', label: t('menu.abortRetry'), default: true },
                  { id: 'cancel', label: t('menu.cancel') },
                ],
              });
            } else if (err && isRebaseConflictError(err)) {
              switchToDiffViewForConflict();
              render();
            } else if (err) {
              showErrorDialog(err);
              render();
            } else {
              render();
            }
          });
        }
      }
      break;
    }
    case 'w': {
      if (state.rightView === 'fresh') {
        state.freshTimeWindowMode = true;
        render();
      }
      break;
    }
    case 'r':
    case 'R': {
      // 직접 누른 새로고침은 diff 캐시도 비운다 — 아래 log 와 같은 이유다.
      require('./refresh').invalidateDiffCache();
      refreshAsync().then(() => {
        // 사용자가 직접 누른 새로고침은 캐시를 건너뛴다 — 화면이 이상해 보여서 눌렀을 때
        // 지문이 같다는 이유로 아무것도 다시 읽지 않으면 손쓸 방법이 없어진다.
        if (state.rightView === 'log') refreshLog({ force: true });
        if (state.rightView === 'fresh') {
          refreshFresh();
          updateFreshDetail();
        }
        render();
      });
      break;
    }
    case '\t': { // Tab
      state.focusPanel = state.focusPanel === 'status' ? 'diff' : 'status';
      render();
      break;
    }
    case 't':
    case 'T': {
      if (state.rightView !== 'diff') break;
      setFileTreeView(!ui.fileTreeView);
      render();
      break;
    }
    case '\r':
    case '\n': {
      // 폴더 줄에서만 뜻이 있다. 파일 줄의 Enter 는 예전처럼 아무것도 하지 않는다 —
      // 커서가 파일에 있을 때 무언가 실행되면 목록을 훑다가 사고가 난다.
      if (state.rightView !== 'diff' || state.focusPanel !== 'status') break;
      const dirSel = selectedItem();
      if (!dirSel || dirSel.kind !== 'dir') break;
      toggleFileDir(dirSel, state.cursor);
      render();
      break;
    }
    case 'q':
    case 'Q': {
      cleanup();
      hecaton.window.close().catch(() => null);
      break;
    }
  }
}

function prevCharIndex(str, idx) {
  if (idx <= 0) return 0;
  if (idx >= 2) {
    const lo = str.charCodeAt(idx - 1);
    const hi = str.charCodeAt(idx - 2);
    if (lo >= 0xDC00 && lo <= 0xDFFF && hi >= 0xD800 && hi <= 0xDBFF) return idx - 2;
  }
  return idx - 1;
}

function nextCharIndex(str, idx) {
  if (idx >= str.length) return str.length;
  const hi = str.charCodeAt(idx);
  if (hi >= 0xD800 && hi <= 0xDBFF && idx + 1 < str.length) return idx + 2;
  return idx + 1;
}

function handleCommitInput(key) {
  // Ctrl+V / Cmd+V — Paste from clipboard
  if (key === '\x16' || key === CSI + '118;9u') {
    (async () => {
      const result = await perms.clipboardRead('permission.reason.clipboardRead', 'permission.denied.clipboardRead');
      if (result && result.text) {
        const clean = result.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        state.commitMsg = state.commitMsg.substring(0, state.commitCursor) + clean + state.commitMsg.substring(state.commitCursor);
        state.commitCursor += clean.length;
        render();
      }
    })();
    return;
  }
  // IME 입력과 이스케이프 시퀀스가 하나의 청크로 합쳐진 경우 분리 처리
  // (예: "최적화\x1b[13;5u" → "최적화" + "\x1b[13;5u")
  const escIdx = key.indexOf('\x1b');
  if (escIdx > 0) {
    handleCommitInput(key.substring(0, escIdx));
    if (state.mode === 'commit') {
      handleCommitInput(key.substring(escIdx));
    }
    return;
  }
  if (key === ESC || key === '\x1b') {
    state.mode = 'normal';
    state.commitMsg = '';
    state.commitCursor = 0;
    state.commitAmend = false;
    render();
    return;
  }
  // Ctrl+A / Cmd+A → toggle amend
  if (key === '\x01' || key === CSI + '97;9u') {
    if (!guardAction('commit-amend')) return;
    toggleCommitAmend();
    return;
  }
  // Ctrl+Enter (13;5u) / Cmd+Enter (13;9u, macOS) → submit commit or continue rebase
  if (key === CSI + '13;5u' || key === CSI + '13;9u') {
    // 제출 조건은 [Commit] 버튼의 딤 처리와 같은 판정을 쓴다 — 초록으로 보이는데
    // 제출이 거부되거나, 흐린데 눌리는 어긋남이 생기지 않는다. 막혀도 모드와 메시지는
    // 그대로 남아 조건이 갖춰지면 다시 제출할 수 있다.
    if (!guardAction('commit-submit')) return;
    const isAmendCommit = state.commitAmend && !state.operationState;
    const isRebaseOp = state.operationState && (state.operationState.type === 'rebase-merge' || state.operationState.type === 'rebase-apply');
    state.mode = 'normal';
    if (isRebaseOp) {
      // Fork-style: write message to rebase message file, then rebase --continue
      const contOp = startSpinner(t('input.rebaseContinue'), CHECKOUT_SCOPES, 'commit-submit');
      (async () => {
        try {
          const writeErr = await gitWriteRebaseMessage(state.cwd, state.commitMsg, state.operationState.type);
          if (writeErr) {
            stopSpinner(contOp);
            showErrorDialog(t('input.failedWriteRebaseMessage') + writeErr);
            render();
            return;
          }
          const err = await gitRebaseContinueAsync(state.cwd);
          if (!err) {
            state.commitMsg = '';
            state.commitCursor = 0;
          }
          await refreshAsync();
          if (state.rightView === 'log') refreshLog();
          stopSpinner(contOp);
          if (err && isRebaseConflictError(err)) {
            switchToDiffViewForConflict();
            render();
          } else if (err) {
            showErrorDialog(err);
          } else {
            render();
          }
        } catch (e) {
          stopSpinner(contOp);
          showErrorDialog(e.message || t('git.rebaseContinueFailed'));
          render();
        }
      })();
    } else {
      const commitOp = startSpinner(isAmendCommit ? t('input.amending') : t('input.committing'), COMMIT_SCOPES, 'commit-submit');
      const commitPromise = isAmendCommit
        ? gitCommitAmendAsync(state.cwd, state.commitMsg)
        : gitCommitAsync(state.cwd, state.commitMsg);
      commitPromise.then(async err => {
        if (err) {
          stopSpinner(commitOp);
          showErrorDialog(err);
          render();
          return;
        }
        state.commitMsg = '';
        state.commitCursor = 0;
        state.commitAmend = false;
        // settle: 커밋은 끝났지만 목록은 아직 커밋 직전 상태다. 이 갱신이 끝날 때까지
        // 새 쓰기를 받으면 이미 커밋된 파일을 상대로 Unstage 를 쏘게 된다.
        refreshInBackground({}, {
          refreshLog: true, refreshFresh: true,
          message: isAmendCommit ? t('input.amending') : t('input.committing'),
          settle: true, scopes: commitOp.scopes, button: commitOp.button,
        });
        stopSpinner(commitOp);
      });
    }
    return;
  }
  // Enter → insert newline
  if (key === '\r' || key === '\n') {
    state.commitMsg = state.commitMsg.substring(0, state.commitCursor) + '\n' + state.commitMsg.substring(state.commitCursor);
    state.commitCursor += 1;
    render();
    return;
  }
  // Up arrow → move to previous line
  if (key === CSI + 'A') {
    // 접힌 줄도 한 줄로 친다 — 화면에 보이는 대로 오르내린다.
    state.commitCursor = commitWrap.moveVertical(state.commitMsg, ui.commitWrapW || 100000, state.commitCursor, -1);
    render();
    return;
  }
  // Down arrow → move to next line
  if (key === CSI + 'B') {
    state.commitCursor = commitWrap.moveVertical(state.commitMsg, ui.commitWrapW || 100000, state.commitCursor, 1);
    render();
    return;
  }
  // Left arrow
  if (key === CSI + 'D') {
    if (state.commitCursor > 0) {
      state.commitCursor = prevCharIndex(state.commitMsg, state.commitCursor);
    }
    render();
    return;
  }
  // Right arrow
  if (key === CSI + 'C') {
    if (state.commitCursor < state.commitMsg.length) {  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
      state.commitCursor = nextCharIndex(state.commitMsg, state.commitCursor);
    }
    render();
    return;
  }
  // Home → start of current line
  if (key === CSI + 'H' || key === CSI + '1~') {
    const lineStart = state.commitMsg.lastIndexOf('\n', state.commitCursor - 1) + 1;
    state.commitCursor = lineStart;
    render();
    return;
  }
  // End → end of current line
  if (key === CSI + 'F' || key === CSI + '4~') {
    const nextNL = state.commitMsg.indexOf('\n', state.commitCursor);
    state.commitCursor = nextNL === -1 ? state.commitMsg.length : nextNL;  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
    render();
    return;
  }
  // Backspace – delete character before cursor
  if (key === '\x7f' || key === '\b') {
    if (state.commitCursor > 0) {
      const prev = prevCharIndex(state.commitMsg, state.commitCursor);
      state.commitMsg = state.commitMsg.substring(0, prev) + state.commitMsg.substring(state.commitCursor);
      state.commitCursor = prev;
    }
    render();
    return;
  }
  // Delete key – delete character after cursor
  if (key === CSI + '3~') {
    if (state.commitCursor < state.commitMsg.length) {  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
      const next = nextCharIndex(state.commitMsg, state.commitCursor);
      state.commitMsg = state.commitMsg.substring(0, state.commitCursor) + state.commitMsg.substring(next);
    }
    render();
    return;
  }
  // Regular character
  if (key.length === 1 && key.charCodeAt(0) >= 32) {
    state.commitMsg = state.commitMsg.substring(0, state.commitCursor) + key + state.commitMsg.substring(state.commitCursor);
    state.commitCursor += key.length;
    render();
    return;
  }
  // Multi-byte character (IME input / paste)
  if (key.length > 1 && !key.startsWith('\x1b')) {
    const clean = key.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (clean.length === 0) return;
    state.commitMsg = state.commitMsg.substring(0, state.commitCursor) + clean + state.commitMsg.substring(state.commitCursor);
    state.commitCursor += clean.length;
    render();
    return;
  }
}

function handleRebaseMenuInput(key) {
  if (key === ESC || key === '\x1b') {
    state.mode = 'normal';
    render();
    return;
  }
  if (key === 'c') {
    state.mode = 'normal';
    // 'b' 메뉴의 continue/abort/skip 도 화면의 같은 버튼을 눌린 채로 둔다(커밋 자리의
    // "Continue Rebase", 상단 Abort·Skip).
    const menuContOp = startSpinner(t('input.rebaseContinue'), CHECKOUT_SCOPES, 'commit-submit');
    gitRebaseContinueAsync(state.cwd).then(async err => {
      await refreshAsync();
      if (state.rightView === 'log') refreshLog();
      stopSpinner(menuContOp);
      if (err) showErrorDialog(err);
      render();
    });
    return;
  }
  if (key === 'a') {
    state.mode = 'normal';
    const menuAbortOp = startSpinner(t('input.abortingRebase'), CHECKOUT_SCOPES, 'op-abort');
    gitRebaseAbortAsync(state.cwd).then(async err => {
      await refreshAsync();
      if (state.rightView === 'log') refreshLog();
      stopSpinner(menuAbortOp);
      if (err) showErrorDialog(err);
      render();
    });
    return;
  }
  if (key === 's') {
    state.mode = 'normal';
    const menuSkipOp = startSpinner(t('input.rebaseSkip'), CHECKOUT_SCOPES, 'op-skip');
    gitRebaseSkipAsync(state.cwd).then(async err => {
      await refreshAsync();
      if (state.rightView === 'log') refreshLog();
      stopSpinner(menuSkipOp);
      if (err) showErrorDialog(err);
      render();
    });
    return;
  }
}

async function handleNameInput(key) {
  // Ctrl+V / Cmd+V — Paste from clipboard
  if (key === '\x16' || key === CSI + '118;9u') {
    (async () => {
      const result = await perms.clipboardRead('permission.reason.clipboardRead', 'permission.denied.clipboardRead');
      if (result && result.text) {
        state.inputBuffer += result.text.replace(/[\r\n]/g, '');
        render();
      }
    })();
    return;
  }
  // IME 입력과 이스케이프 시퀀스가 하나의 청크로 합쳐진 경우 분리 처리
  const escIdx = key.indexOf('\x1b');
  if (escIdx > 0) {
    handleNameInput(key.substring(0, escIdx));
    if (state.mode === 'new-branch' || state.mode === 'new-tag' || state.mode === 'rename-stash' || state.mode === 'new-remote' || state.mode === 'new-remote-url') {
      handleNameInput(key.substring(escIdx));
    }
    return;
  }
  if (key === ESC || key === '\x1b') {
    state.mode = 'normal';
    state.inputBuffer = '';
    state.inputTarget = '';
    render();
    return;
  }
  if (key === '\r' || key === '\n') {
    const name = state.inputBuffer.trim();
    if (name.length === 0) {
      showErrorDialog(t('menu.nameCannotEmpty'));
      render();
      return;
    }
    // 브랜치 생성은 로컬 변경에 막힐 수 있어 stash 재시도 제안까지 공통 경로에서 처리한다.
    if (state.mode === 'new-branch') {
      const startPoint = state.inputTarget;
      state.mode = 'normal';
      state.inputBuffer = '';
      state.inputTarget = '';
      const branchOp = startSpinner(t('input.branch'), CHECKOUT_SCOPES);
      await runCreateBranch(name, startPoint, t('menu.branch'), branchOp);
      return;
    }
    let err;
    if (state.mode === 'rename-stash') {
      err = await gitStashRename(state.cwd, state.inputTarget, name);
    } else if (state.mode === 'new-remote') {
      state.mode = 'new-remote-url';
      state.inputTarget = name;
      state.inputBuffer = '';
      render();
      return;
    } else if (state.mode === 'new-remote-url') {
      err = await gitRemoteAdd(state.cwd, state.inputTarget, name);
    } else {
      err = await gitCreateTag(state.cwd, name, state.inputTarget);
    }
    const opName = state.mode === 'rename-stash'
      ? t('menu.renameStash2')
      : state.mode === 'new-remote-url'
        ? t('menu.remote')
        : t('menu.tag2');
    state.mode = 'normal';
    state.inputBuffer = '';
    state.inputTarget = '';
    if (err) {
      showErrorDialog(opName + t('menu.failed') + err);
      render();
    } else {
      refreshAsync().then(() => {
        if (state.rightView === 'log') refreshLog();
        render();
      });
    }
    return;
  }
  if (key === '\x7f' || key === '\b' || key === CSI + '3~') {
    state.inputBuffer = state.inputBuffer.slice(0, -1);
    render();
    return;
  }
  if (key.length === 1 && key.charCodeAt(0) >= 32) {
    state.inputBuffer += key;
    render();
    return;
  }
  if (key.length > 1 && !key.startsWith('\x1b')) {
    state.inputBuffer += key;
    render();
    return;
  }
}

function applyScrollbarOffset(target, offset) {
  hostScroll.applyOffset(target, offset);
  if (target === 'logList') maybeLoadMoreLog();
}

// 호스트가 스크롤을 맡는 동안의 휠은 호스트가 처리한다고 보고 있다. 플러그인에도 오면 아래의 휠
// 처리가 같은 휠을 한 번 더 움직여 내용이 튄다 — 실제로 오는지 동작 기록에 남긴다(2초에 한 줄).
let _wheelTrace = { at: 0, count: 0 };
function traceWheelWhileHostScroll(cb, cx, cy) {
  _wheelTrace.count++;
  const now = Date.now();
  if (now - _wheelTrace.at < 2000) return;
  try { require('./timing').record('wheel-while-host-scroll', { count: _wheelTrace.count, cb, cx, cy }); } catch { /* 진단 기록 실패는 무시한다 */ }
  _wheelTrace = { at: now, count: 0 };
}

async function handleMouseData(data) {
  const mouseRegex = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
  let mouseMatch;
  let hadMouse = false;
  while ((mouseMatch = mouseRegex.exec(data)) !== null) {
    hadMouse = true;
    const cb = parseInt(mouseMatch[1], 10);
    const cx = parseInt(mouseMatch[2], 10);
    const cy = parseInt(mouseMatch[3], 10);
    const isRelease = mouseMatch[4] === 'm';

    const L = ui.lastLayout;
    const titleH = (L.titleRows || 2) + 1; // title rows + separator
    const bodyTop = L.startRow + titleH;
    const midStart = L.startCol + L.leftW + L.divider1W;
    const rightStart = midStart + L.middleW + L.divider2W;
    const div1Col = L.startCol + L.leftW;
    const div2Col = midStart + L.middleW;

    // Motion events (cb bit 5 set) -> drag resize / hover
    // 마우스가 움직이는 내내 몰려오므로 그리기는 한 프레임에 한 번으로 묶는다(render.js requestRender).
    // 브랜치 끌기만은 놓을 자리가 바뀔 때만 그리고, 그 그리기가 호스트 툴팁을 띄우므로 곧바로 그린다.
    if ((cb & 32) !== 0) {
      if (ui.dragging === 'vertical') {
        ui.verticalDividerRatio = Math.max(1 / L.width, Math.min(0.5, (cx - L.startCol) / L.width));
        requestRender();
        continue;
      }
      if (ui.dragging === 'vertical2') {
        const remaining = L.width - L.leftW - L.divider1W;
        const relX = cx - midStart;
        ui.filesDividerRatio = Math.max(0.15, Math.min(0.7, relX / remaining));
        requestRender();
        continue;
      }
      if (ui.dragging === 'horizontal') {
        const contentH = Math.max(1, L.bodyH - 2);
        const relY = cy - bodyTop;
        ui.logListRatio = Math.max(0.1, Math.min(0.9, relY / contentH));
        requestRender();
        continue;
      }
      if (ui.dragging === 'commit') {
        // 커밋 영역은 패널 바닥에 붙어 있다 — 구분선을 끌어 올린 만큼 메시지 줄이 늘어난다.
        // 구분선이 이미 그 줄에 있으면(제자리 클릭 포함) 건드리지 않는다: 자동 높이를 고정값으로 바꾸지 않는다.
        if (ui.commitButtonZone && cy !== ui.commitSeparatorRow) {
          const want = ui.commitButtonZone.row - cy - 1 - (state.conflictView ? 1 : 0);
          const rows = Math.max(1, Math.min(ui.commitMsgRowsMax || 1, want));
          if (rows !== ui.commitMsgRows) {
            ui.commitMsgRows = rows;
            requestRender();
          }
        }
        continue;
      }
      if (ui.dragging === 'scrollbar') {
        const info = ui.scrollbarDragInfo;
        const relY = cy - info.trackTop;
        const ratio = Math.max(0, Math.min(1, relY / Math.max(1, info.trackH - 1)));
        applyScrollbarOffset(info.target, Math.round(ratio * info.maxScroll));
        requestRender();
        continue;
      }

      // 브랜치 끌어 놓기 — 좌버튼(cb&3 === 0)을 누른 채 움직일 때만 성립한다.
      // 버튼을 떼고 움직이는 hover(cb=35)까지 끌기로 보면 마우스만 스쳐도 끌린다.
      if ((cb & 3) === 0) {
        const dragRow = cy - bodyTop;
        const inLeftPanel = !ui.leftPanelCollapsed && cx >= L.startCol && cx < L.startCol + L.leftW;
        if (ui.dragging === 'branch') {
          const target = inLeftPanel ? branchDropTargetAt(dragRow) : null;
          const movedTo = (ui.branchDropTarget ? ui.branchDropTarget.prefix : null) !== (target ? target.prefix : null);
          ui.branchDropTarget = target;
          ui.branchDragCursor = { row: cy, col: cx };
          // 호스트 툴팁은 창 위에 겹쳐 그려지고 마우스를 알아서 따라가므로, 놓을 자리가
          // 바뀔 때만 다시 그리면 된다. 프레임에 직접 그리는 폴백일 때만 마우스를 따라
          // 매번 다시 그린다 — 그러지 않으면 툴팁이 제자리에 붙박인다.
          if (movedTo || !tooltip.isSupported()) render();
          continue;
        }
        // 누른 줄에서 다른 줄로 넘어간 순간부터 끌기다 — 제자리 클릭은 그대로 클릭으로 둔다.
        if (ui.dragging === null && ui.branchDragCandidate && dragRow !== ui.branchDragCandidate.row) {
          ui.dragging = 'branch';
          ui.branchDragSource = ui.branchDragCandidate.branch;
          ui.branchDropTarget = inLeftPanel ? branchDropTargetAt(dragRow) : null;
          ui.branchDragCursor = { row: cy, col: cx };
          setMouseShape('pointer');
          render();
          continue;
        }
      }

      let newHover = -1;
      for (let i = 0; i < ui.clickableAreas.length; i++) {
        const area = ui.clickableAreas[i];
        if (cy === area.row && cx >= area.colStart && cx <= area.colEnd) {
          newHover = i;
          break;
        }
      }
      let newCommitterHover = null;
      for (const zone of ui.committerClickZones) {
        if (cy === zone.row && cx >= zone.colStart && cx <= zone.colEnd) {
          newCommitterHover = zone.action;
          break;
        }
      }
      let newRepoSetupHover = null;
      for (const zone of ui.repoSetupClickZones) {
        if (cy === zone.row && cx >= zone.colStart && cx <= zone.colEnd) {
          newRepoSetupHover = zone.action;
          break;
        }
      }
      let newTitleHover = -1;
      if (cy >= L.startRow && cy < bodyTop) {
        for (let i = 0; i < ui.titleClickZones.length; i++) {
          const zone = ui.titleClickZones[i];
          if (cy === zone.row && cx >= zone.colStart && cx <= zone.colEnd) {
            newTitleHover = i;
            break;
          }
        }
      }
      let newDivHover = null;
      const inBody = cy >= bodyTop && cy < bodyTop + L.bodyH;
      if (!ui.leftPanelCollapsed && inBody) {
        if (cx === div1Col) {
          newDivHover = 'vertical';
        }
      }
      if (L.middleW > 0 && inBody && cx === div2Col) {
        newDivHover = 'vertical2';
      }
      if ((state.rightView === 'log' || state.rightView === 'fresh') && inBody) {
        const hListH = state.rightView === 'fresh' ? ui.lastFreshListH : ui.lastLogListH;
        if (hListH > 0) {
          const hDivRow = bodyTop + hListH;
          if (cy === hDivRow && cx >= rightStart) {
            newDivHover = 'horizontal';
          }
        }
      }
      if (onCommitSeparator(cx, cy)) newDivHover = 'commit';
      // Hover: file header buttons ([Stage] / [Unstage])
      let newFileHeaderHover = -1;
      if (state.rightView !== 'log' && state.rightView !== 'fresh' && inBody) {
        const bodyRowIdx = cy - (bodyTop);
        for (let i = 0; i < ui.fileHeaderZones.length; i++) {
          const zone = ui.fileHeaderZones[i];
          const visibleLineIdx = zone.lineIdx - state.scrollOffset;
          // 뷰포트 밖으로 밀려난 헤더는 화면에 없다 — 그 자리에는 커밋 영역(차이를 접었을 때)이나
          // 빈 줄이 있으니 그 버튼으로 판정하면 안 된다.
          if (visibleLineIdx === bodyRowIdx && visibleLineIdx < ui.fileLineMap.length) {
            const btnScreenColStart = midStart + zone.btnColStart;
            const btnScreenColEnd = midStart + zone.btnColEnd;
            if (cx >= btnScreenColStart && cx <= btnScreenColEnd) {
              newFileHeaderHover = i;
              break;
            }
          }
        }
      }

      // Hover: left panel clickable rows
      let newLeftPanelHover = -1;
      if (!ui.leftPanelCollapsed && inBody) {
        const inLeft = cx >= L.startCol && cx < L.startCol + L.leftW;
        if (inLeft) {
          const bodyRowIdx = cy - (bodyTop);
          if (bodyRowIdx >= 0 && bodyRowIdx < ui.leftPanelClickMap.length && ui.leftPanelClickMap[bodyRowIdx]) {
            newLeftPanelHover = bodyRowIdx;
          }
        }
      }

      // Hover: file list (middle panel)
      let newFileRowHover = -1;
      if (state.rightView !== 'log' && state.rightView !== 'fresh' && L.middleW > 0 && inBody) {
        const inMiddle = cx >= midStart && cx < midStart + L.middleW;
        if (inMiddle) {
          const bodyRowIdx = cy - (bodyTop);
          if (bodyRowIdx >= 0 && bodyRowIdx < ui.fileLineMap.length && ui.fileLineMap[bodyRowIdx] >= 0) {
            newFileRowHover = bodyRowIdx;
          }
        }
      }

      // Hover: log list (right panel)
      let newLogRowHover = -1;
      let newLogBranchHover = null;
      if (state.rightView === 'log' && inBody) {
        const inRight = cx >= rightStart && cx < L.startCol + L.width;
        if (inRight) {
          const bodyRowIdx = cy - (bodyTop);
          // 목록 칸 맨 아랫줄이 가로 스크롤바일 수 있다 — 커밋 줄까지만 본다.
          if (bodyRowIdx >= 0 && bodyRowIdx < ui.lastLogListRows) {
            newLogRowHover = bodyRowIdx;
            // 누를 수 있는 브랜치 이름 위면 밑줄과 손가락 커서로 알린다.
            newLogBranchHover = historyBranchAt(cx, cy);
          }
        }
      }
      const prevLogBranchHover = ui.hoveredLogBranch;
      const logBranchHoverChanged = !newLogBranchHover !== !prevLogBranchHover || (newLogBranchHover
        && (newLogBranchHover.itemIdx !== prevLogBranchHover.itemIdx || newLogBranchHover.refKey !== prevLogBranchHover.refKey));

      // Hover: fresh list (right panel)
      let newFreshRowHover = -1;
      if (state.rightView === 'fresh' && inBody) {
        const inRight = cx >= rightStart && cx < L.startCol + L.width;
        if (inRight) {
          const bodyRowIdx = cy - (bodyTop);
          if (bodyRowIdx >= 0 && bodyRowIdx < ui.freshFileLineMap.length && ui.freshFileLineMap[bodyRowIdx] >= 0) {
            newFreshRowHover = bodyRowIdx;
          }
        }
      }

      // Context menu: stash items in left panel
      // Hover: fresh window button
      let newFreshWindowHover = false;
      if (state.rightView === 'fresh' && inBody && ui.freshWindowZone) {
        const bodyRowIdx = cy - bodyTop;
        if (bodyRowIdx === ui.freshWindowZone.lineIdx) {
          const relCol = cx - rightStart;
          if (relCol >= ui.freshWindowZone.colStart && relCol <= ui.freshWindowZone.colEnd) {
            newFreshWindowHover = true;
          }
        }
      }

      // Hover: scrollbar
      let newScrollbarHover = null;
      for (const sb of ui.scrollbarOverlays) {
        if (cx === sb.screenCol && cy >= sb.screenRow && cy < sb.screenRow + sb.viewportRows) {
          newScrollbarHover = sb.target;
          break;
        }
      }

      // Hover: detail copy zones (log detail metadata)
      let newDetailCopyZone = null;
      if (state.rightView === 'log' && inBody && ui.detailCopyZones && ui.detailCopyZones.length > 0) {
        const inRight = cx >= rightStart && cx < L.startCol + L.width;
        if (inRight) {
          const bodyRowIdx = cy - bodyTop;
          const relCol = cx - rightStart;
          for (const zone of ui.detailCopyZones) {
            if (bodyRowIdx === zone.lineIdx && relCol >= zone.colStart && relCol <= zone.colEnd) {
              newDetailCopyZone = zone;
              break;
            }
          }
        }
      }
      // Hover: detail Collapse All button
      let newCollapseAllHover = false;
      if (state.rightView === 'log' && inBody && ui.detailCollapseAllZone) {
        const bodyRowIdx = cy - bodyTop;
        if (bodyRowIdx === ui.detailCollapseAllZone.lineIdx) {
          const relCol = cx - rightStart;
          if (relCol >= ui.detailCollapseAllZone.colStart && relCol <= ui.detailCollapseAllZone.colEnd) {
            newCollapseAllHover = true;
          }
        }
      }

      // Hover: commit button
      let newCommitButtonHover = false;
      if (ui.commitButtonZone && state.rightView !== 'log' && state.rightView !== 'fresh') {
        if (cy === ui.commitButtonZone.row && cx >= ui.commitButtonZone.colStart && cx <= ui.commitButtonZone.colEnd) {
          newCommitButtonHover = true;
        }
      }

      let newMergeApplyHover = false;
      if (ui.mergeApplyZone && state.rightView === 'diff') {
        if (cy === ui.mergeApplyZone.row && cx >= ui.mergeApplyZone.colStart && cx <= ui.mergeApplyZone.colEnd) {
          newMergeApplyHover = true;
        }
      }

      let newMergeZoneHover = -1;
      if (ui.mergeClickZones && ui.mergeClickZones.length > 0 && state.rightView === 'diff' && inBody) {
        const rpStartCol = L.startCol + L.leftW + L.divider1W + L.middleW + L.divider2W;
        for (let i = 0; i < ui.mergeClickZones.length; i++) {
          const zone = ui.mergeClickZones[i];
          const zoneRow = bodyTop + zone.lineIdx;
          const zoneColStart = rpStartCol + zone.colStart;
          const zoneColEnd = rpStartCol + zone.colEnd;
          if (cy === zoneRow && cx >= zoneColStart && cx <= zoneColEnd) {
            newMergeZoneHover = i;
            break;
          }
        }
      }

      // Hover: diff hunk stage/unstage buttons
      let newDiffHunkHover = -1;
      if (ui.diffHunkZones && ui.diffHunkZones.length > 0 && state.rightView === 'diff' && inBody) {
        const rpStartCol = L.startCol + L.leftW + L.divider1W + L.middleW + L.divider2W;
        for (const zone of ui.diffHunkZones) {
          if (cy === bodyTop + zone.lineIdx && cx >= rpStartCol + zone.colStart && cx <= rpStartCol + zone.colEnd) {
            newDiffHunkHover = zone.hunkIdx;
            break;
          }
        }
      }

      // Hover: amend 토글 (Commit 버튼 오른쪽, 커밋/일반 모드 모두)
      let newCommitAmendHover = false;
      if (ui.commitAmendZone && cy === ui.commitAmendZone.row && cx >= ui.commitAmendZone.colStart && cx <= ui.commitAmendZone.colEnd) {
        newCommitAmendHover = true;
      }

      // Hover: 자동 요약 버튼 (amend 토글 오른쪽)
      const newCommitSummaryHover = inCommitSummaryZone(cx, cy);
      // Hover: 커밋 메시지 서식 드롭다운 (자동 요약 버튼 오른쪽)
      const newCommitFormatHover = inCommitFormatZone(cx, cy);

      // Hover: 메시지 지우기 버튼 (커밋 메시지 첫 줄 오른쪽)
      let newCommitClearHover = false;
      if (ui.commitClearZone && cy === ui.commitClearZone.row && cx >= ui.commitClearZone.colStart && cx <= ui.commitClearZone.colEnd) {
        newCommitClearHover = true;
      }

      // 마우스가 올라간 버튼의 동작 id. 막혀 있으면 힌트바에 사유를 띄우고 커서를
      // 금지 모양으로 바꾼다 — 흐린 색만으로는 "지금은 안 된다"는 알아도 "왜"는 모른다.
      // 사유 문자열이 아니라 id 를 들고 있어야, 상황이 바뀌면 렌더가 알아서 다시 판정한다.
      let newHoveredAction = null;
      if (newRepoSetupHover) {
        newHoveredAction = newRepoSetupHover;
      } else if (newTitleHover >= 0 && ui.titleClickZones[newTitleHover]) {
        newHoveredAction = ui.titleClickZones[newTitleHover].action;
      } else if (newFileHeaderHover >= 0 && ui.fileHeaderZones[newFileHeaderHover]) {
        newHoveredAction = ui.fileHeaderZones[newFileHeaderHover].action;
      } else if (newCommitButtonHover) {
        newHoveredAction = state.mode === 'commit' ? 'commit-submit' : 'commit-enter';
      } else if (newMergeApplyHover) {
        newHoveredAction = 'merge-apply';
      } else if (newDiffHunkHover >= 0) {
        newHoveredAction = 'hunk-apply';
      } else if (newCommitAmendHover) {
        newHoveredAction = 'commit-amend';
      } else if (newCommitterHover) {
        newHoveredAction = newCommitterHover;
      }
      const newDisabledReason = newHoveredAction ? disabledReason(newHoveredAction) : null;

      if (newHoveredAction !== ui.hoveredAction
        || newHover !== ui.hoveredAreaIndex || newCommitterHover !== ui.hoveredCommitterAction || newRepoSetupHover !== ui.hoveredRepoSetupAction || newTitleHover !== ui.hoveredTitleZoneIndex || newDivHover !== ui.hoveredDivider || newFileHeaderHover !== ui.hoveredFileHeaderIdx || newLeftPanelHover !== ui.hoveredLeftPanelRow || newFileRowHover !== ui.hoveredFileRow || newLogRowHover !== ui.hoveredLogRow || newFreshRowHover !== ui.hoveredFreshRow || newFreshWindowHover !== ui.hoveredFreshWindow || newScrollbarHover !== ui.hoveredScrollbarTarget || newCommitButtonHover !== ui.hoveredCommitButton || newMergeApplyHover !== ui.hoveredMergeApplyButton || newMergeZoneHover !== ui.hoveredMergeZoneIndex || newDetailCopyZone !== ui.hoveredDetailCopyZone || newCollapseAllHover !== ui.hoveredCollapseAllButton || newDiffHunkHover !== ui.hoveredDiffHunkIdx || newCommitAmendHover !== ui.hoveredCommitAmend || newCommitSummaryHover !== ui.hoveredCommitSummary || newCommitFormatHover !== ui.hoveredCommitFormat || newCommitClearHover !== ui.hoveredCommitClear || logBranchHoverChanged) {
        ui.hoveredAreaIndex = newHover;
        ui.hoveredCommitterAction = newCommitterHover;
        ui.hoveredRepoSetupAction = newRepoSetupHover;
        ui.hoveredTitleZoneIndex = newTitleHover;
        ui.hoveredDivider = newDivHover;
        ui.hoveredFileHeaderIdx = newFileHeaderHover;
        ui.hoveredLeftPanelRow = newLeftPanelHover;
        ui.hoveredFileRow = newFileRowHover;
        ui.hoveredLogRow = newLogRowHover;
        ui.hoveredLogBranch = newLogBranchHover ? { itemIdx: newLogBranchHover.itemIdx, refKey: newLogBranchHover.refKey } : null;
        ui.hoveredFreshRow = newFreshRowHover;
        ui.hoveredFreshWindow = newFreshWindowHover;
        ui.hoveredScrollbarTarget = newScrollbarHover;
        ui.hoveredCommitButton = newCommitButtonHover;
        ui.hoveredMergeApplyButton = newMergeApplyHover;
        ui.hoveredMergeZoneIndex = newMergeZoneHover;
        ui.hoveredDetailCopyZone = newDetailCopyZone;
        ui.hoveredCollapseAllButton = newCollapseAllHover;
        ui.hoveredDiffHunkIdx = newDiffHunkHover;
        ui.hoveredCommitAmend = newCommitAmendHover;
        ui.hoveredCommitSummary = newCommitSummaryHover;
        ui.hoveredCommitFormat = newCommitFormatHover;
        ui.hoveredCommitClear = newCommitClearHover;
        ui.hoveredAction = newHoveredAction;
        // Update mouse cursor shape
        // 호버 시 밑줄이 그어지는 요소(= 클릭 가능한 버튼/메뉴)는 모두 손가락 커서로 맞춘다.
        // Status 패널의 브랜치명·섹션 헤더·브랜치/워크트리/스태시 줄(leftPanelClickMap)도 포함된다.
        // 지금 막혀 있는 버튼은 손가락 대신 금지 커서로 바꿔, 누르기 전에 알 수 있게 한다.
        if (!ui.dragging) {
          if (newDivHover === 'vertical' || newDivHover === 'vertical2') {
            setMouseShape('ew-resize');
          } else if (newDivHover === 'horizontal' || newDivHover === 'commit') {
            setMouseShape('ns-resize');
          } else if (newDisabledReason || (newCommitSummaryHover && commitSummary.blockedReason())) {
            setMouseShape('not-allowed');
          } else if (newRepoSetupHover || newTitleHover >= 0 || newFileHeaderHover >= 0 || newLeftPanelHover >= 0 || newCommitButtonHover || newMergeApplyHover || newMergeZoneHover >= 0 || newFreshWindowHover || newHover >= 0 || newCommitterHover || newDetailCopyZone || newCollapseAllHover || newDiffHunkHover >= 0 || newCommitAmendHover || newCommitSummaryHover || newCommitFormatHover || newCommitClearHover || newLogBranchHover) {
            setMouseShape('pointer');
          } else {
            setMouseShape('default');
          }
        }
        requestRender();
      }
      continue;
    }

    if (isRelease) {
      if (ui.dragging === 'branch') {
        const dragged = ui.branchDragSource;
        const target = ui.branchDropTarget;
        ui.dragging = null;
        ui.branchDragSource = null;
        ui.branchDropTarget = null;
        ui.branchDragCursor = null;
        ui.branchDragCandidate = null;
        setMouseShape('default');
        // 놓는 즉시 이름을 바꾸지 않는다 — 끌다 손이 미끄러진 것과 옮기려던 것을
        // 가를 방법이 없으므로, 새 이름을 채운 리네임 창을 띄워 확인을 받는다.
        // 창에서 이름을 더 손볼 수도 있고, 뒤이은 처리는 메뉴의 리네임과 같은 길로 간다.
        const newName = dragged && target ? branchRenameTarget(dragged, target.prefix) : null;
        if (newName && guardAction('branch_rename')) {
          hecaton.dialog.show({
            type: 'input',
            title: t('menu.renameBranch'),
            message: t('menu.enterNewName'),
            defaultValue: newName,
            buttons: [{ id: 'ok', label: t('menu.renameButton'), default: true }, { id: 'cancel', label: t('menu.cancel') }],
          });
          state.pendingDialogAction = 'rename-branch';
          state.pendingDialogTarget = dragged;
        }
        render();
        continue;
      }
      ui.branchDragCandidate = null;
      if (ui.dragging !== null) {
        const wasCommit = ui.dragging === 'commit';
        ui.dragging = null;
        setMouseShape('default');
        if (wasCommit) render();   // 끄는 동안 밝혀 둔 구분선을 되돌린다
      }
      continue;
    }

    // Branch selection uses the same modifiers as the file list.
    if (!isRelease && (cb === 16 || cb === 4)) {
      const row = cy - bodyTop;
      const inLeft = !ui.leftPanelCollapsed && cx >= L.startCol && cx < L.startCol + L.leftW;
      if (inLeft && branchSelection.select(ui.leftPanelClickMap[row], cb === 16 ? 'toggle' : 'range')) {
        applySelectionFilter();
        render();
        continue;
      }
      // 히스토리의 브랜치 이름도 Ctrl 로 더하고 뺀다. Shift 범위는 왼쪽 목록의 줄 순서라 히스토리에서는 쓰지 않는다.
      const branchHit = cb === 16 ? historyBranchAt(cx, cy) : null;
      if (branchHit && selectHistoryBranch(branchHit, 'toggle')) {
        render();
        continue;
      }
    }

    // Ctrl+Left click: toggle file selection (same group only)
    if (cb === 16) {
      const bodyRowIdx = cy - (bodyTop);
      const inMiddle = L.middleW > 0 && cx >= midStart && cx < midStart + L.middleW;
      if (state.rightView !== 'log' && inMiddle && bodyRowIdx >= 0 && bodyRowIdx < ui.fileLineMap.length && ui.fileLineMap[bodyRowIdx] >= 0) {
        const fileIdx = ui.fileLineMap[bodyRowIdx];
        const list = buildFileList();
        const clickedSection = list[fileIdx] && list[fileIdx].section;
        // Enforce same-group constraint
        if (state.selectedFiles.size > 0) {
          const firstSel = state.selectedFiles.values().next().value;
          const firstSection = list[firstSel] && list[firstSel].section;
          if (firstSection !== clickedSection) state.selectedFiles.clear();
        }
        if (state.selectedFiles.has(fileIdx)) {
          state.selectedFiles.delete(fileIdx);
        } else {
          state.selectedFiles.add(fileIdx);
        }
        state.focusPanel = 'status';
        render();
      }
      continue;
    }

    // Shift+Left click: range selection (same group only)
    if (cb === 4) {
      const bodyRowIdx = cy - (bodyTop);
      const inMiddle = L.middleW > 0 && cx >= midStart && cx < midStart + L.middleW;
      if (state.rightView !== 'log' && inMiddle && bodyRowIdx >= 0 && bodyRowIdx < ui.fileLineMap.length && ui.fileLineMap[bodyRowIdx] >= 0) {
        const fileIdx = ui.fileLineMap[bodyRowIdx];
        const [groupStart, groupEnd] = sectionRangeAt(buildFileList(), fileIdx);
        const anchor = Math.max(groupStart, Math.min(groupEnd - 1, state.cursor));
        const from = Math.max(groupStart, Math.min(anchor, fileIdx));
        const to = Math.min(groupEnd - 1, Math.max(anchor, fileIdx));
        state.selectedFiles.clear();
        for (let i = from; i <= to; i++) state.selectedFiles.add(i);
        state.focusPanel = 'status';
        render();
      }
      continue;
    }

    // Scroll wheel (native horizontal wheel or Shift+wheel = horizontal scroll)
    const isWheel = !isRelease && (cb & 64) !== 0;
    if (isWheel && hostScroll.isActive()) traceWheelWhileHostScroll(cb, cx, cy);
    if (isWheel) {
      const wheelStep = (cb & 1) !== 0 ? 3 : -3;
      const wheelBtn = cb & 3; // 0/1: vertical up/down, 2/3: horizontal left/right
      const isHorizontalWheel = wheelBtn === 2 || wheelBtn === 3;
      const isShiftWheel = (cb & 4) !== 0;
      const inLeft = !ui.leftPanelCollapsed && cx >= L.startCol && cx < L.startCol + L.leftW;
      const inMiddle = L.middleW > 0 && cx >= midStart && cx < midStart + L.middleW;
      const inRight = cx >= rightStart && cx < L.startCol + L.width;
      const inBody = cy >= bodyTop && cy < bodyTop + L.bodyH;
      // 커밋 메시지 영역 위의 세로 휠은 메시지를 넘긴다 — 그 위의 차이·파일 목록으로 새지 않게 여기서 끝낸다.
      if (!isHorizontalWheel && !isShiftWheel && commitMsgRowAt(cx, cy) >= 0) {
        if (state.mode === 'commit' && !hostScroll.isActive()) {
          const visible = ui.commitMsgVisibleLines || 1;
          const maxTop = Math.max(0, (ui.commitTotalRows || 0) - visible);
          const step = Math.max(1, Math.min(3, visible - 1));
          const next = Math.max(0, Math.min(maxTop, (ui.commitTopLine || 0) + ((cb & 1) !== 0 ? step : -step)));
          if (next !== ui.commitTopLine) {
            ui.commitTopLine = next;
            render();
          }
        }
        continue;
      }
      if (isHorizontalWheel || isShiftWheel) {
        if (inBody && (inMiddle || inRight)) {
          // 히스토리 화면은 위가 커밋 목록, 아래가 상세다 — 포인터가 있는 쪽을 옮긴다.
          const inLogList = inRight && state.rightView === 'log' && cy - bodyTop < ui.lastLogListH;
          const target = inMiddle ? 'files' : inLogList ? 'logList'
            : state.rightView === 'log' ? 'logDetail'
            : state.rightView === 'fresh' ? 'freshDetail' : 'diff';
          hostScroll.moveHorizontal(target, wheelStep);
          state.focusPanel = inMiddle || inLogList ? 'status' : 'diff';
          render();
        }
        continue;
      }
      if (inBody && inLeft) {
        const prev = ui.leftPanelScrollOffset;
        ui.leftPanelScrollOffset = Math.max(0, Math.min(ui.leftMaxScroll || 0, ui.leftPanelScrollOffset + wheelStep));
        if (ui.leftPanelScrollOffset !== prev) render();
      } else if (inBody && inMiddle) {
        // Middle panel (diff mode only): file list viewport scroll
        const maxScroll = ui.filesMaxScroll || 0;
        if (maxScroll > 0) {
          const prev = state.scrollOffset;
          if (cb === 64) state.scrollOffset = Math.max(0, state.scrollOffset - 3);
          else state.scrollOffset = Math.min(maxScroll, state.scrollOffset + 3);
          if (state.scrollOffset !== prev) {
            ui.filesScrollPin = state.cursor;
            render();
          }
        }
      } else if (inRight && (inBody || state.rightView === 'diff')) {
        let changed = false;
        if (state.rightView === 'fresh') {
          // Fresh mode: top = file list scroll, bottom = detail scroll
          const bodyRowIdx = cy - (bodyTop);
          if (bodyRowIdx < ui.lastFreshListH) {
            const maxScroll = ui.freshListMaxScroll || 0;
            if (maxScroll > 0) {
              const prev = state.freshScrollOffset;
              if (cb === 64) state.freshScrollOffset = Math.max(0, state.freshScrollOffset - 3);
              else state.freshScrollOffset = Math.min(maxScroll, state.freshScrollOffset + 3);
              if (state.freshScrollOffset !== prev) {
                ui.freshScrollPin = state.freshCursor;
                changed = true;
              }
            }
            state.focusPanel = 'status';
          } else {
            const prev = state.diffScrollOffset;
            const maxDiff = Math.max(0, state.freshDetailLines.length - Math.max(1, Math.floor((L.bodyH - 2) * (1 - ui.logListRatio)) - 1));
            state.diffScrollOffset = Math.max(0, Math.min(maxDiff, state.diffScrollOffset + wheelStep));
            if (state.diffScrollOffset !== prev) changed = true;
            state.focusPanel = 'diff';
          }
        } else if (state.rightView === 'log') {
          // Log mode: top = log scroll, bottom = detail scroll
          const bodyRowIdx = cy - (bodyTop);
          if (bodyRowIdx < ui.lastLogListH) {
            const maxScroll = ui.logListMaxScroll || 0;
            if (maxScroll > 0) {
              const prev = state.logScrollOffset;
              if (cb === 64) state.logScrollOffset = Math.max(0, state.logScrollOffset - 3);
              else state.logScrollOffset = Math.min(maxScroll, state.logScrollOffset + 3);
              if (state.logScrollOffset !== prev) {
                ui.logScrollPin = state.logCursor;
                changed = true;
                maybeLoadMoreLog();
              }
            }
            if (cb !== 64) maybeLoadMoreLog();
            state.focusPanel = 'status';
          } else {
            const prev = state.diffScrollOffset;
            const maxDiff = Math.max(0, (ui.filteredDetailCount || state.logDetailLines.length) - (ui.lastDetailContentH || 1));
            state.diffScrollOffset = Math.max(0, Math.min(maxDiff, state.diffScrollOffset + wheelStep));
            if (state.diffScrollOffset !== prev) changed = true;
            state.focusPanel = 'diff';
          }
        } else {
          // Diff mode: diff scroll
          const prev = state.diffScrollOffset;
          const maxDiff = Math.max(0, (ui.diffMaxScroll || 0));
          state.diffScrollOffset = Math.max(0, Math.min(maxDiff, state.diffScrollOffset + wheelStep));
          if (state.diffScrollOffset !== prev) changed = true;
          state.focusPanel = 'diff';
        }
        if (changed) render();
      }
      continue;
    }

    // Left click
    if (cb === 0) {
      // 새로 누르는 순간 지난 끌기 후보는 버린다 — 브랜치 줄을 누를 때만 다시 잡는다.
      ui.branchDragCandidate = null;
      // Title rows click
      if (cy >= L.startRow && cy < bodyTop) {
        let handled = false;
        for (const zone of ui.titleClickZones) {
          if (cy === zone.row && cx >= zone.colStart && cx <= zone.colEnd) {
            // 딤드로 그린 버튼은 여기서 끝낸다 — 렌더가 판정한 그대로 막고 사유만 알린다.
            if (zone.enabled === false) {
              handled = true;
              guardAction(zone.action);
              break;
            }
            if (zone.action === 'toggleStatus') {
              ui.leftPanelCollapsed = !ui.leftPanelCollapsed;
              render();
              handled = true;
            } else if (zone.action === 'toggleHistory') {
              ui.rightTopCollapsed = !ui.rightTopCollapsed;
              render();
              handled = true;
            } else if (zone.action === 'toggleLogSort') {
              ui.logSortMode = ui.logSortMode === 'date' ? 'branch' : 'date';
              if (!rebuildLogGraphRows()) refreshLog();
              updateLogDetail();
              render();
              handled = true;
            } else if (zone.action === 'toggleLogHighlight') {
              ui.logHighlight = !ui.logHighlight;
              render();
              handled = true;
            } else if (zone.action === 'toggleLogSelectionFilter') {
              ui.logSelectionFilter = !ui.logSelectionFilter;
              // 고른 브랜치가 없으면 그래프는 그대로다(평소 Filter/Hide) — 다를 때만 다시 그린다.
              applySelectionFilter();
              render();
              handled = true;
            } else if (zone.action === 'toggleLogRecovery') {
              ui.logShowRecovery = !ui.logShowRecovery;
              // 끌 때는 그리기 단계에서 걸러 내면 되지만, 켤 때는 유실 커밋이 캐시에 없을
              // 수 있다 — 꺼져 있는 동안에는 reflog 를 아예 조회하지 않기 때문이다.
              // 그때만 다시 읽는다.
              if (ui.logShowRecovery && !logCacheHasRecovery()) refreshLog({ force: true });
              else if (!rebuildLogGraphRows()) refreshLog();
              updateLogDetail();
              render();
              handled = true;
            } else if (zone.action === 'toggleDetail') {
              ui.rightBottomCollapsed = !ui.rightBottomCollapsed;
              render();
              handled = true;
            } else if (zone.action === 'toggleFiles') {
              ui.middlePanelCollapsed = !ui.middlePanelCollapsed;
              render();
              handled = true;
            } else if (zone.action === 'toggleDiffPanel') {
              // 접으면 커밋 메시지 영역은 스테이지 아래로 옮겨 그려진다(render.buildFileListPanel).
              ui.rightPanelCollapsed = !ui.rightPanelCollapsed;
              render();
              handled = true;
            } else if (zone.action === 'toggleFileTree') {
              setFileTreeView(!ui.fileTreeView);
              render();
              handled = true;
            } else if (zone.action === 'toggleDiffWrap') {
              if (state.rightView === 'diff' && state.diffView === 'side') state.sideDiffWrap = !state.sideDiffWrap;
              else state.diffWrap = !state.diffWrap;
              state.diffScrollOffset = 0;
              state.diffScrollX = 0;
              render();
              handled = true;
            } else if (zone.action === 'toggleDiff') {
              state.diffView = state.diffView === 'side' ? 'unified' : 'side';
              state.diffScrollOffset = 0;
              state.diffScrollX = 0;
              render();
              handled = true;
            } else if (zone.action === 'tab-local') {
              ui.leftPanelActiveBranch = null;
              state.rightView = 'diff';
              refreshInBackground({ statusOnly: true });
              updateDiff();
      
              state.focusPanel = 'status';
              render();
              handled = true;
            } else if (zone.action === 'tab-commits') {
              state.rightView = 'log';
              refreshLog();
              state.logCursor = 0;
              state.logScrollOffset = 0;
              state.diffScrollOffset = 0;
              updateLogDetail();
              state.focusPanel = 'status';
              render();
              handled = true;
            } else if (zone.action === 'tab-fresh') {
              state.rightView = 'fresh';
              refreshFresh();
              state.freshCursor = 0;
              state.freshScrollOffset = 0;
              state.diffScrollOffset = 0;
              updateFreshDetail();
      
              state.focusPanel = 'status';
              render();
              handled = true;
            } else if (zone.action === 'git-fetch') {
              handled = true;
              requestFetch();
            } else if (zone.action === 'git-pull') {
              handled = true;
              requestPull();
            } else if (zone.action === 'git-push') {
              handled = true;
              requestPush();
            } else if (zone.action === 'git-stash') {
              handled = true;
              if (!guardAction('git-stash')) break;
              state.pendingStash = true;
              hecaton.dialog.show({
                type: 'message',
                title: t('input.stash'),
                message: t('input.stashChanges'),
                buttons: [
                  { id: 'stash_confirm', label: t('input.stash'), default: true },
                  { id: 'cancel', label: t('menu.cancel') },
                ],
              });
              handled = true;
            } else if (zone.action === 'op-abort') {
              handled = true;
              if (!guardAction('op-abort')) break;
              const opType = state.operationState ? state.operationState.type : null;
              const opLabel = opType === 'merge' ? 'merge' : opType === 'cherry-pick' ? 'cherry-pick' : opType === 'revert' ? 'revert' : 'rebase';
              const abortFn = opType === 'merge' ? () => gitMergeAbort(state.cwd)
                : opType === 'cherry-pick' ? () => gitCherryPickAbort(state.cwd)
                : opType === 'revert' ? () => gitRevertAbort(state.cwd)
                : () => gitRebaseAbortAsync(state.cwd);
              const abortOp = startSpinner(t('menu.aborting') + opLabel + '...', CHECKOUT_SCOPES, 'op-abort');
              Promise.resolve(abortFn()).then(async err => {
                await refreshAsync();
                if (state.rightView === 'log') refreshLog();
                stopSpinner(abortOp);
                if (err) showErrorDialog(err);
                render();
              });
              handled = true;
            } else if (zone.action === 'op-skip') {
              handled = true;
              if (!guardAction('op-skip')) break;
              const opType = state.operationState ? state.operationState.type : null;
              const skipFn = opType === 'cherry-pick' ? () => gitCherryPickSkip(state.cwd)
                : opType === 'revert' ? () => gitRevertSkip(state.cwd)
                : () => gitRebaseSkipAsync(state.cwd);
              const skipOp = startSpinner(t('input.skipping'), CHECKOUT_SCOPES, 'op-skip');
              Promise.resolve(skipFn()).then(async err => {
                await refreshAsync();
                if (state.rightView === 'log') refreshLog();
                stopSpinner(skipOp);
                if (err && isRebaseConflictError(err)) {
                  switchToDiffViewForConflict();
                }
                if (err) showErrorDialog(err);
                render();
              });
              handled = true;
            } else if (zone.action === 'tab_init' || zone.action === 'tab_change_repo' || zone.action === 'tab_clone') {
              handled = true;
              await handleContextMenuAction(zone.action);
            }
            break;
          }
        }
        if (handled) continue;
      }

      // 비저장소 첫 화면의 본문 설정 버튼
      let setupHandled = false;
      for (const zone of ui.repoSetupClickZones) {
        if (cy !== zone.row || cx < zone.colStart || cx > zone.colEnd) continue;
        setupHandled = true;
        if (zone.enabled === false) guardAction(zone.action);
        else await handleContextMenuAction(zone.action);
        break;
      }
      if (setupHandled) continue;

      // Divider drag start: first vertical divider
      if (!ui.leftPanelCollapsed) {
        if (cx === div1Col && cy >= bodyTop && cy < bodyTop + L.bodyH) {
          ui.dragging = 'vertical';
          setMouseShape('ew-resize');
          continue;
        }
      }
      // Divider drag start: second vertical divider (diff mode only)
      if (L.middleW > 0 && cx === div2Col && cy >= bodyTop && cy < bodyTop + L.bodyH) {
        ui.dragging = 'vertical2';
        setMouseShape('ew-resize');
        continue;
      }
      // 커밋 영역 위 구분선: 끌어서 메시지 영역 높이를 바꾼다
      if (onCommitSeparator(cx, cy)) {
        ui.dragging = 'commit';
        setMouseShape('ns-resize');
        render();
        continue;
      }
      // Horizontal divider drag start (log/fresh mode)
      if (state.rightView === 'log' || state.rightView === 'fresh') {
        const hListH = state.rightView === 'fresh' ? ui.lastFreshListH : ui.lastLogListH;
        if (hListH > 0) {
          const hDivRow = bodyTop + hListH;
          if (cy === hDivRow && cx >= rightStart) {
            ui.dragging = 'horizontal';
            setMouseShape('ns-resize');
            continue;
          }
        }
      }

      // Scrollbar drag start
      {
        let sbHandled = false;
        for (const sb of ui.scrollbarOverlays) {
          if (cx === sb.screenCol && cy >= sb.screenRow && cy < sb.screenRow + sb.viewportRows) {
            ui.dragging = 'scrollbar';
            ui.scrollbarDragInfo = {
              target: sb.target,
              trackTop: sb.screenRow,
              trackH: sb.viewportRows,
              maxScroll: sb.maxScroll
            };
            const relY = cy - sb.screenRow;
            const ratio = Math.max(0, Math.min(1, relY / Math.max(1, sb.viewportRows - 1)));
            applyScrollbarOffset(sb.target, Math.round(ratio * sb.maxScroll));
            render();
            sbHandled = true;
            break;
          }
        }
        if (sbHandled) continue;
      }

      // Click on committer controls at the right edge of the hint bar
      let committerHandled = false;
      for (const zone of ui.committerClickZones) {
        if (cy === zone.row && cx >= zone.colStart && cx <= zone.colEnd) {
          committerHandled = await handleCommitterAction(zone.action);
          break;
        }
      }
      if (committerHandled) continue;

      // Click on hint bar buttons
      for (const area of ui.clickableAreas) {
        if (cy === area.row && cx >= area.colStart && cx <= area.colEnd) {
          handleKey(actionToKey(area.action));
          break;
        }
      }

      // Click on left panel (clickMap-based)
      {
        const bodyRowIdx2 = cy - (bodyTop);
        const inLeft = !ui.leftPanelCollapsed && cx >= L.startCol && cx < L.startCol + L.leftW;
        if (inLeft && bodyRowIdx2 >= 0 && bodyRowIdx2 < ui.leftPanelClickMap.length) {
          const entry = ui.leftPanelClickMap[bodyRowIdx2];
          if (entry) {
            let leftHandled = true;
            if (entry.action === 'tab-local') {
              ui.leftPanelActiveBranch = null;
              state.rightView = 'diff';
              updateDiff();
      
              state.focusPanel = 'status';
              render();
            } else if (entry.action === 'tab-commits') {
              state.rightView = 'log';
              refreshLog();
              state.logCursor = 0;
              state.logScrollOffset = 0;
              state.diffScrollOffset = 0;
              updateLogDetail();
              state.focusPanel = 'status';
              render();
            } else if (entry.action === 'tab-fresh') {
              state.rightView = 'fresh';
              refreshFresh();
              state.freshCursor = 0;
              state.freshScrollOffset = 0;
              state.diffScrollOffset = 0;
              updateFreshDetail();
      
              state.focusPanel = 'status';
              render();
            } else if (entry.action === 'toggle-section') {
              ui.collapsedSections[entry.section] = !ui.collapsedSections[entry.section];
              render();
            } else if (entry.action === 'toggle-group') {
              ui.collapsedGroups[entry.group] = !ui.collapsedGroups[entry.group];
              render();
            } else if (entry.action === 'goto-branch' || entry.action === 'goto-head') {
              const gotoHead = entry.action === 'goto-head';
              if (!gotoHead) {
                branchSelection.select(entry);
                // 선택 필터가 켜져 있으면 고른 브랜치로 그래프부터 다시 거른다 — 아래에서 그 브랜치 팁을
                // 찾아 커서를 옮기므로 그보다 먼저여야 한다.
                applySelectionFilter();
                if (branchSelection.entryRef(entry).startsWith('refs/remotes/')) {
                  ui.remoteRecentBranchUsage[entry.branch] = Date.now();
                }
                // 로컬 브랜치는 여기서부터 끌어 옮길 수 있다. 아직 끌기로 올리지는 않는다 —
                // 다른 줄로 넘어가야 끌기가 되므로(motion 처리 참고) 평범한 클릭은 그대로다.
                // 리모트 추적 브랜치는 로컬에서 이름을 바꿀 대상이 아니라 잡지 않는다.
                // 상단 브랜치명 줄(reveal)도 트리의 그 줄이 따로 있으므로 잡지 않는다.
                ui.branchDragCandidate = (!entry.reveal && branchSelection.entryRef(entry).startsWith('refs/heads/'))
                  ? { branch: entry.branch, row: bodyRowIdx2 }
                  : null;
                ui.leftPanelActiveBranch = entry.branch;
                // 상단 브랜치명 줄 클릭 — 목록의 그 줄까지 상위 토글을 펼치고 스크롤한다.
                if (entry.reveal) revealBranch(entry.branch);
              }
              if (state.rightView !== 'log') {
                state.rightView = 'log';
                refreshLog();
                state.logCursor = 0;
                state.logScrollOffset = 0;
                state.diffScrollOffset = 0;
                updateLogDetail();
              }
              if (gotoHead) {
                if (selectLogHead()) updateLogDetail();
              } else {
                const targetBranch = entry.branch;
                let foundIdx = -1;
                // Check if target is the current branch (may be detached HEAD)
                const isCurrentBranch = state.branches.some(b => b.isCurrent && b.name === targetBranch);
                for (let si = 0; si < state.logItems.length; si++) {
                  const item = state.logItems[si];
                  if (item.type !== 'commit' || !item.decoration) continue;
                  const refs = item.decoration.replace(/^\s*\(/, '').replace(/\)$/, '').split(', ');
                  for (const ref of refs) {
                    const trimmed = ref.trim();
                    const cleaned = trimmed.startsWith('HEAD -> ') ? trimmed.substring(8) : trimmed;
                    if (cleaned === targetBranch) { foundIdx = si; break; }
                    // Detached HEAD: decoration is bare "HEAD", match if clicking current branch
                    if (isCurrentBranch && trimmed === 'HEAD') { foundIdx = si; break; }
                  }
                  if (foundIdx >= 0) break;
                }
                if (foundIdx >= 0) {
                  const selectIdx = state.logSelectables.indexOf(foundIdx);
                  if (selectIdx >= 0) {
                    state.logCursor = selectIdx;
                    state.diffScrollOffset = 0;
                    updateLogDetail();
                  }
                }
              }
              state.focusPanel = 'status';
              render();
            } else if (entry.action === 'goto-stash') {
              const now = Date.now();
              // 더블클릭 Apply는 쓰기 작업 — 지금 불가능하면 선택 동작으로만 처리한다.
              if (ui.lastClickStashRef === entry.ref && now - ui.lastClickStashTime < 400 && guardAction('stash_apply')) {
                // Double-click: show Apply Stash dialog
                ui.lastClickStashRef = null;
                ui.lastClickStashTime = 0;
                const stashEntry = state.stashes.find(s => s.ref === entry.ref);
                const stashMessage = stashEntry ? stashEntry.message : '';
                const displayRef = entry.ref + (stashMessage ? '  ' + stashMessage : '');
                hecaton.dialog.show({
                  type: 'message',
                  title: t('menu.applyStash'),
                  message: t('input.applyChangesStashYourWorkingDirectory', { displayRef }),
                  checkboxes: [{ id: 'delete_after', label: t('menu.deleteStashAfterApplyingStashWill'), checked: false }],
                  buttons: [
                    { id: 'apply', label: t('menu.apply'), default: true },
                    { id: 'cancel', label: t('menu.cancel') },
                  ],
                });
                state.pendingDialogAction = 'stash-apply-confirm';
                state.pendingDialogTarget = entry.ref;
              } else {
                ui.lastClickStashRef = entry.ref;
                ui.lastClickStashTime = now;
              }
              ui.leftPanelActiveBranch = 'stash:' + entry.shortHash;
              if (state.rightView !== 'log') {
                state.rightView = 'log';
                refreshLog();
                state.logCursor = 0;
                state.logScrollOffset = 0;
                state.diffScrollOffset = 0;
                updateLogDetail();
              }
              const targetHash = entry.shortHash;
              let foundIdx = -1;
              for (let si = 0; si < state.logItems.length; si++) {
                const item = state.logItems[si];
                if (item.type === 'commit' && item.ref === targetHash) { foundIdx = si; break; }
              }
              if (foundIdx >= 0) {
                const selectIdx = state.logSelectables.indexOf(foundIdx);
                if (selectIdx >= 0) {
                  state.logCursor = selectIdx;
                  state.diffScrollOffset = 0;
                  updateLogDetail();
                }
              }
              state.focusPanel = 'status';
              render();
            } else {
              leftHandled = false;
            }
            if (leftHandled) continue;
          }
        }
      }

      // Click on merge conflict UI zones
      if (ui.mergeClickZones && ui.mergeClickZones.length > 0 && state.rightView === 'diff') {
        const rpStartCol = L.startCol + L.leftW + L.divider1W + L.middleW + L.divider2W;
        let mergeHandled = false;
        for (const zone of ui.mergeClickZones) {
          const zoneRow = bodyTop + zone.lineIdx;
          const zoneColStart = rpStartCol + zone.colStart;
          const zoneColEnd = rpStartCol + zone.colEnd;
          if (cy === zoneRow && cx >= zoneColStart && cx <= zoneColEnd) {
            // 버튼(btn-*)과 코드 영역(select-*)은 강조 대상만 다르고 고르는 결과는 같다.
            const pick = zone.action === 'select-ours' || zone.action === 'btn-ours' ? 'ours'
              : zone.action === 'select-theirs' || zone.action === 'btn-theirs' ? 'theirs'
              : zone.action === 'btn-both' ? 'both'
              : null;
            if (pick) {
              ui.mergeChunkCursor = zone.chunkIndex;
              setConflictSelection(zone.chunkIndex, pick);
              ensureConflictCursorVisible();
              render();
              mergeHandled = true;
            } else if (zone.action === 'prev-conflict' || zone.action === 'next-conflict') {
              if (moveConflictChunkCursor(zone.action === 'prev-conflict' ? -1 : 1)) render();
              mergeHandled = true;
            } else if (zone.action === 'focus-chunk') {
              ui.mergeChunkCursor = zone.chunkIndex;
              ensureConflictCursorVisible();
              render();
              mergeHandled = true;
            } else if (zone.action === 'apply-merge') {
              await applyConflictSelections();
              mergeHandled = true;
            }
            break;
          }
        }
        if (mergeHandled) continue;
      }

      if (ui.mergeApplyZone && cy === ui.mergeApplyZone.row && cx >= ui.mergeApplyZone.colStart && cx <= ui.mergeApplyZone.colEnd) {
        await applyConflictSelections();
        continue;
      }

      // Click on diff hunk stage/unstage buttons
      if (ui.diffHunkZones && ui.diffHunkZones.length > 0 && state.rightView === 'diff') {
        const rpStartCol = L.startCol + L.leftW + L.divider1W + L.middleW + L.divider2W;
        let hunkHandled = false;
        for (const zone of ui.diffHunkZones) {
          if (cy === bodyTop + zone.lineIdx && cx >= rpStartCol + zone.colStart && cx <= rpStartCol + zone.colEnd) {
            await applyHunkAction(zone.hunkIdx);
            hunkHandled = true;
            break;
          }
        }
        if (hunkHandled) continue;
      }

      // Click on 메시지 지우기 버튼 — 커서 이동보다 먼저 본다(메시지 줄 위에 얹혀 있다).
      if (ui.commitClearZone && cy === ui.commitClearZone.row && cx >= ui.commitClearZone.colStart && cx <= ui.commitClearZone.colEnd) {
        if (state.mode === 'commit' && state.commitMsg.length > 0) {  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
          state.commitMsg = '';
          state.commitCursor = 0;
          render();
        }
        continue;
      }

      // Click on amend 토글 (Commit 버튼 오른쪽)
      if (ui.commitAmendZone && cy === ui.commitAmendZone.row && cx >= ui.commitAmendZone.colStart && cx <= ui.commitAmendZone.colEnd) {
        // 커밋 모드에서는 amend on/off 토글, 일반 모드에서는 amend 커밋 모드로 진입
        if (!guardAction('commit-amend')) continue;
        if (state.mode === 'commit') {
          toggleCommitAmend();
        } else {
          enterAmendCommitMode();
        }
        continue;
      }

      // Click on 자동 요약 버튼 (amend 토글 오른쪽) — 기다리지 않는다. 요청이 도는 동안에도
      // 입력은 계속 받아야 하고, 실패는 그쪽이 오류 창으로 알린다.
      if (inCommitSummaryZone(cx, cy)) {
        // 키가 없으면 호스트 입력창이 뜬다 — 위와 같은 이유로 커서를 돌려 둔다.
        setMouseShape('default');
        ui.hoveredCommitSummary = false;
        commitSummary.run().catch(() => null);
        continue;
      }

      // Click on 커밋 메시지 서식 드롭다운 — 고르기·추가·제거 메뉴(호스트 메뉴)를 연다.
      if (inCommitFormatZone(cx, cy)) {
        setMouseShape('default');
        ui.hoveredCommitFormat = false;
        commitSummary.showFormatMenu().catch(() => null);
        continue;
      }

      // Click on commit button zone
      if (ui.commitButtonZone && cy === ui.commitButtonZone.row && cx >= ui.commitButtonZone.colStart && cx <= ui.commitButtonZone.colEnd) {
        // 커밋 모드면 제출, 아니면 커밋 모드 진입 — 버튼 색을 정한 판정과 같은 id 를 쓴다.
        if (state.mode === 'commit') {
          if (guardAction('commit-submit')) handleCommitInput(CSI + '13;5u');
        } else if (guardAction('commit-enter')) {
          enterCommitMode();
        }
        continue;
      }

      // Click on commit input row -> enter commit mode
      // 버튼이 아니라 입력 영역이라 막혔을 때 사유를 띄우지 않는다 — 지나가는 클릭까지
      // 안내가 뜨면 잔소리가 된다. 왜 안 되는지는 바로 아래 [Commit] 버튼이 알려 준다.
      // 입력 줄은 커밋 영역이 그려진 패널(차이 아래 또는, 차이를 접었으면 스테이지 아래) 폭만큼이다.
      const msgRow = commitMsgRowAt(cx, cy);
      if (msgRow >= 0) {
        if (state.mode !== 'commit') {
          if (isEnabled('commit-enter')) enterCommitMode();
        } else {
          // 누른 자리로 커서를 옮긴다. 커서 블록이 그 줄의 뒤쪽 글자를 한 칸 밀어 두었으니 그만큼 뺀다.
          const rows = commitWrap.rows(state.commitMsg, ui.commitWrapW || 100000);
          const row = rows[Math.min(rows.length - 1, (ui.commitTopLine || 0) + msgRow)];
          let col = cx - ui.commitInputColStart - 1;
          const cell = ui.commitCursorCell;
          if (cell && cell.relRow === msgRow && col >= cell.col) col -= 1;
          state.commitCursor = commitWrap.indexAt(state.commitMsg, row, Math.max(0, col));
          render();
        }
        continue;
      }

      const bodyRowIdx = cy - (bodyTop);
      const inMiddle = cx >= midStart && cx < midStart + L.middleW;
      const inRight = cx >= rightStart && cx < L.startCol + L.width;

      // Click on middle panel
      if (inMiddle && bodyRowIdx >= 0 && bodyRowIdx < L.bodyH) {
        if (state.rightView === 'log') {
          // Log list click
          const itemIdx = state.logScrollOffset + bodyRowIdx;
          const selectIdx = state.logSelectables.indexOf(itemIdx);
          if (selectIdx >= 0) {
            state.logCursor = selectIdx;
            state.diffScrollOffset = 0;
            updateLogDetail();
          }
        } else {
          // File header button click ([Stage] / [Unstage])
          let headerHandled = false;
          for (const zone of ui.fileHeaderZones) {
            const visibleLineIdx = zone.lineIdx - state.scrollOffset;
            // 화면에 보이는 헤더만 — 뷰포트 아래 줄(커밋 영역 등)을 눌러 숨은 버튼이 눌리면 안 된다.
            if (visibleLineIdx === bodyRowIdx && visibleLineIdx < ui.fileLineMap.length) {
              const btnScreenColStart = midStart + zone.btnColStart;
              const btnScreenColEnd = midStart + zone.btnColEnd;
              if (cx >= btnScreenColStart && cx <= btnScreenColEnd) {
                if (zone.action === 'toggleIgnored') {
                  const opening = ui.collapsedSections.ignored !== false;
                  ui.collapsedSections.ignored = opening ? false : true;
                  if (opening && !state.ignoredLoaded) {
                    state.ignoredLoading = true;
                    render();
                    refreshAsync({ statusOnly: true, includeIgnored: true }).then(() => render());
                  } else {
                    render();
                  }
                  headerHandled = true;
                  break;
                }
                headerHandled = true;
                // 딤드로 그린 버튼은 렌더가 판정한 그대로 막고 사유만 알린다.
                if (zone.enabled === false) {
                  guardAction(zone.action);
                  break;
                }
                if (zone.action === 'unlockIndex') {
                  // 쓰기 작업이 도는 동안 락 삭제를 허용하면 그 작업의 index.lock을
                  // 지울 수 있다 — 반드시 작업 종료 후에만.
                  if (!guardAction('unlockIndex')) break;
                  hecaton.dialog.show({
                    type: 'message',
                    title: t('input.unlockGitIndex'),
                    message: t('input.deleteIndexLockOnlyContinueAfter'),
                    buttons: [
                      { id: 'unlock', label: t('input.deleteLock'), style: 'danger' },
                      { id: 'cancel', label: t('menu.cancel'), default: true },
                    ],
                  });
                  state.pendingDialogAction = 'unlock-index-confirm';
                  break;
                }
                if (zone.action === 'stageAll' || zone.action === 'unstageAll') {
                  requestStageAll(zone.action === 'stageAll');
                  break;
                }
                requestStageSelection(zone.action === 'stageSelected');
                break;
              }
            }
          }
          if (headerHandled) { continue; }
          // File list click
          if (bodyRowIdx < ui.fileLineMap.length && ui.fileLineMap[bodyRowIdx] >= 0) {
            state.selectedFiles.clear();
            const fileIdx = ui.fileLineMap[bodyRowIdx];
            const clicked = buildFileList()[fileIdx];
            const now = Date.now();

            if (clicked && clicked.kind === 'dir') {
              // 트리에서 제일 잦은 동작이라 더블클릭 뒤에 숨기지 않는다. 접고 펴면
              // 아래 줄이 통째로 밀리므로 커서는 인덱스가 아니라 그 폴더를 다시 찾아 옮긴다.
              toggleFileDir(clicked, fileIdx);
              ui.lastClickFileIdx = -1;
              ui.lastClickTime = 0;
            } else if (fileIdx === ui.lastClickFileIdx && now - ui.lastClickTime < 400) {
              // Double-click: stage/unstage toggle — 막혀 있으면 예약해 둔다. 파일을
              // 연달아 더블클릭하는 흐름이라, 앞의 git 이 도는 사이 누른 것이 버려지면
              // 눌렀는지 아닌지를 목록으로 되짚어야 한다. 대상이 파일 하나로 분명하므로
              // 그대로 실어 보내면 된다.
              const item = buildFileList()[fileIdx];
              const isUnstage = item && item.type === 'staged';
              if (item && item.type !== 'ignored') {
                requestStageFiles(!isUnstage, [item.file]);
              }
              ui.lastClickFileIdx = -1;
              ui.lastClickTime = 0;
            } else {
              state.cursor = fileIdx;
              ui.lastClickFileIdx = fileIdx;
              ui.lastClickTime = now;
            }
            updateDiff();
          }
        }
        state.focusPanel = 'status';
        render();
      }

      // Click on right panel
      if (inRight && bodyRowIdx >= 0 && bodyRowIdx < L.bodyH) {
        if (state.rightView === 'fresh') {
          // Fresh mode: check window button click first
          if (ui.freshWindowZone && bodyRowIdx === ui.freshWindowZone.lineIdx) {
            const relCol = cx - rightStart;
            if (relCol >= ui.freshWindowZone.colStart && relCol <= ui.freshWindowZone.colEnd) {
              state.freshTimeWindow = (state.freshTimeWindow + 1) % FRESH_TIME_WINDOWS.length;
              refreshFresh();
              state.diffScrollOffset = 0;
              updateFreshDetail();
              render();
              continue;
            }
          }
          // Fresh mode: top = file list, bottom = detail
          if (bodyRowIdx < ui.lastFreshListH) {
            const mapIdx = bodyRowIdx;
            if (mapIdx >= 0 && mapIdx < ui.freshFileLineMap.length && ui.freshFileLineMap[mapIdx] >= 0) {
              state.freshCursor = ui.freshFileLineMap[mapIdx];
              state.diffScrollOffset = 0;
              updateFreshDetail();
            }
            state.focusPanel = 'status';
          } else {
            state.focusPanel = 'diff';
          }
        } else if (state.rightView === 'log') {
          // Log mode: top = log list, bottom = detail
          if (bodyRowIdx < ui.lastLogListH) {
            // 목록 칸 맨 아랫줄은 가로 스크롤바일 수 있다(호스트가 그린다) — 커밋을 고르지 않는다.
            const itemIdx = bodyRowIdx < ui.lastLogListRows ? state.logScrollOffset + bodyRowIdx : -1;
            const selectIdx = state.logSelectables.indexOf(itemIdx);
            if (selectIdx >= 0) {
              state.logCursor = selectIdx;
              state.diffScrollOffset = 0;
              updateLogDetail();
            }
            // 브랜치 이름 위를 눌렀으면 그 커밋과 함께 브랜치도 고른다.
            const branchHit = historyBranchAt(cx, cy);
            if (branchHit) selectHistoryBranch(branchHit, 'single');
            state.focusPanel = 'status';
          } else {
            // Detail area: check for copy zone click
            let copyHandled = false;
            if (ui.detailCopyZones && ui.detailCopyZones.length > 0) {
              const relCol = cx - rightStart;
              for (const zone of ui.detailCopyZones) {
                if (bodyRowIdx === zone.lineIdx && relCol >= zone.colStart && relCol <= zone.colEnd) {
                  perms.clipboardWrite(zone.text, 'permission.reason.clipboardWrite', 'permission.denied.clipboardWrite');
                  // 복사는 쓰기 작업이 아니다 — spinner 대신 비차단 토스트로 알린다.
                  showToast(t('input.copied') + zone.text);
                  state.focusPanel = 'diff';
                  copyHandled = true;
                  break;
                }
              }
            }
            if (copyHandled) { render(); continue; }
            // Check for Collapse/Expand All button on refs line
            const refsRowIdx = ui.lastLogListH + 1; // separator + refs line
            if (bodyRowIdx === refsRowIdx && ui.detailCollapseAllZone) {
              const relCol = cx - rightStart;
              if (relCol >= ui.detailCollapseAllZone.colStart && relCol <= ui.detailCollapseAllZone.colEnd) {
                // Toggle all detail files
                const allFiles = [];
                for (const entry of (state.logDetailLines || [])) {
                  const m = entry.match && entry.match(/^diff --git a\/.+ b\/(.+)/);
                  if (m) allFiles.push(m[1]);
                }
                // Also check from detailFileHeaderMap
                for (const f of ui.detailFileHeaderMap) {
                  if (f && !allFiles.includes(f)) allFiles.push(f);
                }
                const allCollapsed = allFiles.length > 0 && allFiles.every(f => ui.collapsedDetailFiles.has(f));
                if (allCollapsed) {
                  ui.collapsedDetailFiles.clear();
                } else {
                  for (const f of allFiles) ui.collapsedDetailFiles.add(f);
                }
                state.focusPanel = 'diff';
                render();
                continue;
              }
            }
            // Check for file header toggle click
            const detailRowIdx = bodyRowIdx - ui.lastLogListH - 1 - 1; // -separator -refs line
            if (detailRowIdx >= 0 && detailRowIdx < ui.detailFileHeaderMap.length) {
              const file = ui.detailFileHeaderMap[detailRowIdx];
              if (file) {
                if (ui.collapsedDetailFiles.has(file)) {
                  ui.collapsedDetailFiles.delete(file);
                } else {
                  ui.collapsedDetailFiles.add(file);
                }
              }
            }
            state.focusPanel = 'diff';
          }
        } else {
          state.focusPanel = 'diff';
        }
        render();
      }
    }

  }
  return hadMouse;
}

function cleanup() {
  process.stdout.write(ansi.mouseShape('default') + CSI + '?7h' + ansi.showCursor + ansi.reset + ansi.clear);  // i18n-ok: 터미널 제어 시퀀스
  // 툴팁은 창이 들고 있는 상태라 플러그인이 사라져도 남는다 — 반드시 지우고 나간다.
  tooltip.reset();
}

// 커밋 메시지 영역 안이면 그 영역에서 몇 번째 줄인지(0부터), 밖이면 -1.
function commitMsgRowAt(cx, cy) {
  if (!(ui.commitInputRow > 0) || cx < ui.commitInputColStart || cx > ui.commitInputColEnd) return -1;
  const rel = cy - ui.commitInputRow;
  return rel >= 0 && rel < (ui.commitMsgVisibleLines || 1) ? rel : -1;
}

function onCommitSeparator(cx, cy) {
  return ui.commitSeparatorRow > 0 && cy === ui.commitSeparatorRow
    && cx >= ui.commitInputColStart && cx <= ui.commitInputColEnd;
}

function inCommitSummaryZone(cx, cy) {
  const z = ui.commitSummaryZone;
  return !!z && cy === z.row && cx >= z.colStart && cx <= z.colEnd;
}

function inCommitFormatZone(cx, cy) {
  const z = ui.commitFormatZone;
  return !!z && cy === z.row && cx >= z.colStart && cx <= z.colEnd;
}

function joinPath(...parts) { return parts.join('/').replace(/\\/g, '/').replace(/\/+/g, '/'); }

function handleContextMenuRequest(col, row) {
  ui.contextMenuBranches = null;
  const L = ui.lastLayout;
  if (!L) return;

  // 자동 요약 버튼: 프로바이더 설정(API 키·모델) 메뉴
  if (inCommitSummaryZone(col, row)) {
    // 메뉴와 그 뒤의 입력창은 호스트가 그린다. 버튼 위에서 정한 커서(막힘 표시 등)가 그 위에
    // 남으면 확인 버튼이 눌리지 않는 것처럼 보인다 — 기본 모양으로 돌리고, hover 를 비워
    // 다음 마우스 이동에서 다시 정하게 한다.
    setMouseShape('default');
    ui.hoveredCommitSummary = false;
    commitSummary.showMenu().catch(() => null);
    return;
  }
  // 서식 드롭다운: 오른쪽 클릭도 같은 메뉴다.
  if (inCommitFormatZone(col, row)) {
    setMouseShape('default');
    ui.hoveredCommitFormat = false;
    commitSummary.showFormatMenu().catch(() => null);
    return;
  }

  const titleH = (L.titleRows || 2) + 1;
  const bodyTop = L.startRow + titleH;
  const midStart = L.startCol + L.leftW + L.divider1W;
  const cx = col;
  const cy = row;

  // Title bar: tab context menu
  if (cy >= L.startRow && cy < bodyTop) {
    for (let i = 0; i < ui.titleClickZones.length; i++) {
      const zone = ui.titleClickZones[i];
      if (cy === zone.row && cx >= zone.colStart && cx <= zone.colEnd) {
        const act = zone.action;
        if (act === 'tab-local' || act === 'tab-commits' || act === 'tab-fresh') {
          ui.contextMenuTab = true;
          ui.contextMenuStashRef = null;
          ui.contextMenuFileItem = null;
          ui.contextMenuFileItems = [];
          ui.contextMenuFilePath = '';
          hecaton.menu.show({ items: buildTabContextMenuItems() }).catch(() => null);
          render();
          return;
        }
      }
    }
  }

  // Left panel
  if (!ui.leftPanelCollapsed) {
    const bodyRowIdx = cy - bodyTop;
    const inLeft = cx >= L.startCol && cx < L.startCol + L.leftW;
    if (inLeft && bodyRowIdx >= 0 && bodyRowIdx < ui.leftPanelClickMap.length) {
      const entry = ui.leftPanelClickMap[bodyRowIdx];
      if (entry && entry.action === 'goto-branch') {
        const target = branchSelection.capture(entry);
        applySelectionFilter();
        ui.contextMenuBranch = entry.branch;
        ui.contextMenuRemoteBranch = entry.branch;
        ui.contextMenuWorktree = null;
        hecaton.menu.show({ items: buildBranchesContextMenuItems(target) }).catch(() => null);
        render();
        return;
      }
      if (entry && (entry.action === 'goto-worktree' || (entry.action === 'toggle-section' && entry.section === 'worktrees'))) {
        ui.contextMenuWorktree = entry.action === 'goto-worktree' ? entry.path : null;
        hecaton.menu.show({ items: buildWorktreeContextMenuItems(ui.contextMenuWorktree) }).catch(() => null);
        render();
        return;
      }
      if (isRemoteMenuTarget(entry)) {
        ui.contextMenuStashRef = null;
        ui.contextMenuFileItem = null;
        ui.contextMenuFileItems = [];
        ui.contextMenuFilePath = '';
        // remote 그룹 행이면 remote 이름 추출 → remote 관리 항목 노출
        let remoteName = null;
        if (entry.action === 'toggle-group' && typeof entry.group === 'string' && entry.group.startsWith('r:')) {
          remoteName = entry.group.substring(2).split('/')[0];
        }
        ui.contextMenuRemote = remoteName && state.remotes.includes(remoteName) ? remoteName : null;
        hecaton.menu.show({ items: buildRemotesContextMenuItems(ui.contextMenuRemote) }).catch(() => null);
        render();
        return;
      }
      if (entry && entry.action === 'goto-stash' && entry.ref) {
        ui.leftPanelActiveBranch = 'stash:' + entry.shortHash;
        ui.contextMenuStashRef = entry.ref;
        const stashEntry = state.stashes.find(s => s.ref === entry.ref);
        const stashMessage = stashEntry ? stashEntry.message : '';
        hecaton.menu.show({ items: buildStashContextMenuItems(entry.ref, stashMessage) }).catch(() => null);
        render();
        return;
      }
    }
  }

  // Right panel: log view
  if (state.rightView === 'log') {
    const bodyRowIdx = cy - bodyTop;
    const rightStart2 = midStart + L.middleW + L.divider2W;
    const inRight2 = cx >= rightStart2 && cx < L.startCol + L.width;
    if (inRight2 && bodyRowIdx >= 0 && bodyRowIdx < ui.lastLogListRows) {
      const itemIdx = state.logScrollOffset + bodyRowIdx;
      const selectIdx = state.logSelectables.indexOf(itemIdx);
      if (selectIdx >= 0) {
        state.logCursor = selectIdx;
        state.diffScrollOffset = 0;
        updateLogDetail();
        state.focusPanel = 'status';
      }
    }
    // 브랜치 이름 위면 커밋 메뉴 대신 왼쪽 목록과 같은 브랜치 메뉴를 띄운다. 이미 고른 브랜치 위면
    // 다중 선택을 그대로 대상으로 삼는다(capture 의 'context').
    const branchHit = historyBranchAt(cx, cy);
    if (branchHit) {
      const entry = { action: 'goto-branch', branch: branchHit.branch, refKey: branchHit.refKey };
      const target = branchSelection.capture(entry);
      applySelectionFilter();
      revealBranch(branchHit.branch, branchHit.refKey);
      ui.contextMenuBranch = entry.branch;
      ui.contextMenuRemoteBranch = entry.branch;
      ui.contextMenuWorktree = null;
      hecaton.menu.show({ items: buildBranchesContextMenuItems(target) }).catch(() => null);
      render();
      return;
    }
    // stash 커밋이면 stash 전용 컨텍스트 메뉴 표시
    const logItem = selectedLogRef();
    const stashRef = logItem ? ui.stashMap.get(logItem.ref) : null;
    if (stashRef) {
      ui.contextMenuStashRef = stashRef;
      const stashEntry = state.stashes.find(s => s.ref === stashRef);
      const stashMessage = stashEntry ? stashEntry.message : '';
      hecaton.menu.show({ items: buildStashContextMenuItems(stashRef, stashMessage) }).catch(() => null);
    } else {
      hecaton.menu.show({ items: buildHistoryContextMenuItems() }).catch(() => null);
    }
    render();
    return;
  }

  // Middle panel: file list (diff mode)
  {
    const bodyRowIdx = cy - bodyTop;
    const inMiddle = L.middleW > 0 && cx >= midStart && cx < midStart + L.middleW;
    if (inMiddle && bodyRowIdx >= 0 && bodyRowIdx < ui.fileLineMap.length && ui.fileLineMap[bodyRowIdx] >= 0) {
      const fileIdx = ui.fileLineMap[bodyRowIdx];
      const fileList = buildFileList();
      const item = fileList[fileIdx];
      state.cursor = fileIdx;
      updateDiff();
      state.focusPanel = 'status';
      if (item) {
        if (!state.selectedFiles.has(fileIdx)) {
          state.selectedFiles.clear();
          state.selectedFiles.add(fileIdx);
        }
        const targets = Array.from(state.selectedFiles)
          .sort((a, b) => a - b)
          .map((idx) => fileList[idx])
          .filter(Boolean);
        ui.contextMenuStashRef = null;
        ui.contextMenuFileItem = item;
        ui.contextMenuFileItems = targets;
        ui.contextMenuFilePath = joinPath(state.cwd, item.kind === 'dir' ? item.dir : item.file);
        const menuItems = item.kind === 'dir'
          ? buildDirContextMenuItems(item, targets)
          : buildFileContextMenuItems(item, targets);
        hecaton.menu.show({ items: menuItems }).catch(() => null);
      }
      render();
      return;
    }
  }
}

// 히스토리 목록의 (cx, cy) 칸에 그려진 브랜치 이름 { branch, refKey, itemIdx } — 커밋 줄의 브랜치 이름
// 위가 아니면 null. 목록 칸 맨 아랫줄은 가로 스크롤바일 수 있어 커밋 줄(lastLogListRows)까지만 본다.
function historyBranchAt(cx, cy) {
  if (state.rightView !== 'log') return null;
  const L = ui.lastLayout;
  const bodyTop = L.startRow + (L.titleRows || 2) + 1;
  const rightStart = L.startCol + L.leftW + L.divider1W + L.middleW + L.divider2W;
  const row = cy - bodyTop;
  if (cx < rightStart || cx >= L.startCol + L.width || row < 0 || row >= ui.lastLogListRows) return null;
  const itemIdx = state.logScrollOffset + row;
  const hit = logBranchRefAt(itemIdx, cx - rightStart);
  return hit ? { ...hit, itemIdx } : null;
}

// 히스토리에서 누른 브랜치를 고른다 — 왼쪽 목록에서 그 줄을 누른 것과 같은 선택이라 Esc·우클릭 메뉴·
// Ctrl 다중 선택이 그대로 따른다. 목록의 그 줄이 접혀 있거나 화면 밖이면 펼치고 스크롤해 드러낸다.
function selectHistoryBranch(hit, mode) {
  const entry = { action: 'goto-branch', branch: hit.branch, refKey: hit.refKey };
  if (!branchSelection.select(entry, mode)) return null;
  if (hit.refKey.startsWith('refs/remotes/')) ui.remoteRecentBranchUsage[hit.branch] = Date.now();
  if (ui.selectedBranchRefs.has(hit.refKey)) revealBranch(hit.branch, hit.refKey);
  applySelectionFilter();
  return entry;
}

// 선택 필터가 켜져 있으면 브랜치 선택이 곧 히스토리 Filter 다. 선택을 바꾼 자리마다 불러 그래프를
// 맞춘다 — 그래프에 걸린 선택과 같으면(필터가 꺼져 있으면 늘) 아무것도 하지 않는다.
// 다시 그렸으면 커서가 다른 커밋으로 밀렸을 수 있어 상세도 따라 바꾼다.
function applySelectionFilter() {
  if (!syncLogSelectionFilter()) return false;
  if (state.rightView === 'log') updateLogDetail();
  return true;
}

function isRemoteMenuTarget(entry) {
  if (!entry) return false;
  if (entry.action === 'toggle-section' && entry.section === 'remotes') return true;
  if (entry.action === 'toggle-group' && typeof entry.group === 'string' && entry.group.startsWith('r:')) return true;
  if (entry.action === 'goto-branch' && state.remoteBranches.includes(entry.branch)) return true;
  return false;
}

module.exports = { handleKey, handleMouseData, actionToKey, cleanup, handleContextMenuRequest, maybeLoadMoreLog, buildResolvedConflictContent };
