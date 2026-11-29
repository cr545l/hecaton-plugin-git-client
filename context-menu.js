const { t } = require('./i18n');
const perms = require('./permissions');
const branchSelection = require('./branch-selection');
const {
  state, ui, isPinnedBranch, togglePinnedBranch, unpinBranch, renamePinnedBranch,
  localRefKey, remoteRefKey, isFilteredRef, isHiddenRef, toggleFilteredRef, toggleHiddenRef,
  clearFilteredRefs, clearHiddenRefs, forgetRef, renameRef,
} = require('./state');
function baseName(p) { const s = p.replace(/\\/g, '/').replace(/\/+$/, ''); return s.substring(s.lastIndexOf('/') + 1); }
function extName(p) { const b = baseName(p); const i = b.lastIndexOf('.'); return i <= 0 ? '' : b.substring(i); }
function joinPath(...parts) { return parts.join('/').replace(/\\/g, '/').replace(/\/+/g, '/'); }
// .gitignore 에 적힐 패턴 문자열. 선택이 여럿이면 파일마다 다른 패턴이 나올 수
// 있으므로 중복을 걷어내고 순서를 지켜 모은다.
function ignorePatternsFor(targets, kind) {
  const out = [];
  for (const item of targets) {
    if (!item || !item.file) continue;
    let pattern = '';
    if (kind === 'name') pattern = baseName(item.file);
    else if (kind === 'ext') { const ext = extName(item.file); pattern = ext ? '*' + ext : ''; }
    else pattern = '/' + item.file.replace(/\\/g, '/').replace(/^\/+/, '');
    if (pattern && !out.includes(pattern)) out.push(pattern);
  }
  return out;
}

// 폴더를 무시할 때 .gitignore 에 적힐 패턴. 끝의 '/' 가 "디렉토리만"을 뜻하므로,
// 같은 이름의 파일까지 함께 사라지는 일이 없다.
function ignoreDirPatterns(dirs, kind) {
  const out = [];
  for (const d of dirs) {
    if (!d || !d.dir) continue;
    const pattern = kind === 'name' ? d.name + '/' : '/' + d.dir + '/';
    if (!out.includes(pattern)) out.push(pattern);
  }
  return out;
}

function showIgnoreDialog(target) {
  state.pendingDialogAction = 'ignore-patterns';
  state.pendingDialogTarget = target;
  hecaton.dialog.show({
    type: 'input',
    title: t('menu.ignore') + (target.patterns.length > 1 ? ` (${target.index + 1}/${target.patterns.length})` : ''),
    message: t('menu.editIgnorePattern'),
    defaultValue: target.patterns[target.index],
    buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
  });
}

// Host inputs are single-line. Collect every edit before writing any patterns.
function editIgnorePatterns(patterns) {
  if (patterns.length === 0) return;
  showIgnoreDialog({ cwd: state.cwd, patterns, index: 0, edited: [] });
}

// 무엇이 추가되는지 메뉴에서 바로 보이도록 라벨 뒤에 괄호로 붙인다. 패턴이 여럿일
// 때 전부 늘어놓으면 메뉴가 길어지므로 첫 패턴과 나머지 개수만 보여준다.
function ignoreLabel(base, patterns) {
  if (patterns.length === 0) return base;
  const rest = patterns.length > 1 ? ' +' + (patterns.length - 1) : '';
  return base + ' (' + patterns[0] + rest + ')';
}
const {
  gitCherryPick, gitRevert, gitCheckoutRef,
  gitReset, gitMerge, gitFormatPatch, gitCommitInfo,
  gitRebase, gitRebaseContinue, gitRebaseAbort, gitRebaseSkip,
  gitMergeContinue, gitMergeAbort, gitCherryPickContinue, gitCherryPickAbort, gitCherryPickSkip,
  gitRevertContinue, gitRevertAbort, gitRevertSkip,
  gitStashApply, gitStashDrop, gitStashSave, gitStashPop, gitStashRename,
  gitStageAll, gitDiscardFile, gitRemoveFromRepo,
  gitStashFile, gitStashFiles, gitIgnorePattern, gitFileHistory, gitBlameFile, gitFilePatch,
  gitSetConfig, gitCreateBranch, gitCreateTag, gitRemoteAdd,
  gitRenameBranch, gitDeleteBranch, gitSetUpstream, gitUnsetUpstream, gitGetRemoteUrl,
  gitMergeAsync, gitRebaseAsync, gitResetAsync, gitCheckoutRefAsync,
  gitCherryPickAsync, gitCherryPickNoCommitAsync, gitRevertAsync, gitStashSaveAsync, gitStashPopAsync,
  gitStageAsync, gitUnstageAsync, gitStageMultiple, gitUnstageMultiple,
  gitMergeFastForwardAsync, gitPullFastForwardAsync, gitPushToRemoteAsync, gitPushHeadToBranchAsync, gitPullFromRemoteAsync, gitFetchIntoBranchAsync, gitFetchRemoteAsync,
  gitCheckRebaseConflicts, gitIsRebaseNoop,
  gitCheckoutOurs, gitCheckoutTheirs, gitCommitMessage,
  gitExec, gitResetModeAsync, gitRewordCommitAsync, gitSquashIntoParentAsync,
  gitDropCommitAsync, gitEditCommitAsync,
  gitPullRebaseAsync, gitForcePushAsync, gitPushDeleteBranchAsync,
  gitPushTagsAsync, gitPushTagAsync, gitPushDeleteTagAsync,
  gitRemoteRemove, gitRemoteRename, gitRemoteSetUrl, gitRemotePruneAsync,
  gitDeleteTag, gitCreateTagAnnotated, gitApplyPatchFromText,
  gitWorktreeAdd, gitWorktreeRemove, gitWorktreePruneAsync, gitBranchExists,
  gitInit, gitCloneAsync, gitCleanUntrackedAsync, gitDiscardAllChangesAsync,
  resolveWorkTreeRoot, splitUpstreamRef,
} = require('./git');
const { refreshAsync, refreshLog, rebuildLogGraphRows, selectedLogRef, updateLogDetail, refreshFresh, updateFreshDetail, updateDiff, refreshInBackground, refreshTouchedInBackground, applyStageToState, applyUnstageToState, removeIndexLock, invalidateCommitterCache, expandFileTargets, setFileTreeView } = require('./refresh');
const { render } = require('./render');
const commitSummary = require('./commit-summary');
const { startSpinner, updateSpinner, stopSpinner, showToast } = require('./spinner');
// read/write 분류와 상황별 가능 여부 판정은 actions.js 한 곳에 모여 있다.
// 메뉴를 만들 때(decorateMenuItems)와 실행할 때(guardAction)가 같은 표를 보므로,
// "메뉴에선 살아 있는데 눌러도 안 되는" 어긋남이 생기지 않는다.
const { guardAction, guardOrQueue, guardDeferredAction, decorateMenuItems, operationLabel, SCOPE } = require('./actions');
// 이 작업이 무엇을 붙잡는지 startSpinner 에 함께 넘긴다 — 넘기지 않으면 예전처럼
// 전부 붙잡은 것으로 보고 모든 쓰기를 막는다(보수적 기본값).
const { INDEX, WORKTREE, REFS, REMOTE, STASH, CONFIG } = SCOPE;

// 호스트 메뉴 항목의 색은 ANSI 팔레트가 아니라 hex 로 받는다(menu.show items의 color).
// 저장소를 바꾸는 항목들 사이에서 "보기 설정만 바꾸는 항목"을 갈라 내는 데 쓴다 —
// 화면 타이틀 행의 옵션 토글이 cyan 이므로 메뉴에서도 같은 계열을 쓴다.
const MENU_OPTION_COLOR = '#56B6C2';

// ── 자주 쓰는 자원 묶음 ──
// 같은 성격의 작업이 같은 값을 보게 묶어 둔다. 한 곳만 고쳐도 전부 따라오고,
// 어떤 작업이 무엇을 붙잡는지 이름으로 읽힌다.
//
// CHECKOUT_SCOPES: 워킹트리를 갈아엎고 HEAD/ref 를 옮기는 것들 — 체크아웃, 머지,
//   리베이스, 리셋, cherry-pick, revert, 히스토리 재작성. 인덱스도 함께 다시 쓰인다.
// WORKTREE_SCOPES: 워킹트리의 파일만 되돌리거나 지운다 — discard, clean, rm.
//   `git checkout -- <path>` 계열은 인덱스를 읽어 잠그므로 INDEX 도 함께 잡는다.
// STASH_SCOPES: 워킹트리와 스태시 사이를 오간다 — stash push/pop/apply.
// PULL_SCOPES: 위에 더해 리모트까지 — pull 은 fetch 와 merge/rebase 를 한 번에 한다.
const CHECKOUT_SCOPES = [INDEX, WORKTREE, REFS];
const WORKTREE_SCOPES = [INDEX, WORKTREE];
const STASH_SCOPES = [INDEX, WORKTREE, STASH];
const PULL_SCOPES = [INDEX, WORKTREE, REFS, REMOTE];
// stash 로 워킹트리를 비우고 → 옮기고 → 되돌리는 다단계 작업. 세 단계가 차례로
// 네 자원을 건드리므로 처음부터 넷 다 붙잡은 채로 간다.
const STASH_REWRITE_SCOPES = [INDEX, WORKTREE, REFS, STASH];

// 커밋 하나에 달린 태그 수만큼 서브메뉴가 늘어나므로 상한을 둔다.
// 배경은 REF_INLINE_MAX 주석과 test/menu-payload.test.js 참고.
const HISTORY_TAG_MAX = 3;

function historyBranchEntries() {
  return state.branches
    .filter(b => !b.isCurrent)
    .map(b => ({ id: 'checkout_branch:' + b.name, label: b.name }));
}

function buildHistoryContextMenuItems() {
  const branch = state.branch || 'HEAD';

  // Branch submenu — 브랜치가 적을 때만 자식으로 붙인다. 많으면 별도 메뉴로 넘겨
  // payload가 저장소 크기를 따라 커지지 않게 한다(예전 slice(0, 20)은 21번째부터
  // 아예 닿을 수 없었다).
  const branchChildren = historyBranchEntries();

  const items = [];

  if (branchChildren.length > REF_INLINE_MAX) {
    items.push({ id: 'history_branch_open', label: branch, icon: 'git-branch' });
  } else if (branchChildren.length > 0) {
    items.push({
      id: 'branches_submenu',
      label: branch,
      icon: 'git-branch',
      children: branchChildren,
    });
  }

  items.push(
    { type: 'separator' },
    { id: 'new_branch', label: t('menu.newBranch'), icon: 'add' },
    { id: 'new_tag', label: t('menu.newTag'), icon: 'add' },
    { type: 'separator' },
    { id: 'merge', label: t('menu.mergeInto', { branch })},
    { id: 'rebase', label: t('menu.rebaseHere', { branch })},
    { id: 'reset', label: t('menu.resetHere', { branch }), icon: 'warning' },
    { type: 'separator' },
    { id: 'checkout', label: t('menu.checkoutCommit') },
    { id: 'cherry_pick', label: t('menu.cherryPickCommit') },
    { id: 'revert', label: t('menu.revertCommit') },
    { id: 'save_patch', label: t('menu.saveAsPatch'), icon: 'save' },
    { type: 'separator' },
    { id: 'amend_commit', label: t('menu.amendLastCommit') },
    {
      id: 'interactive_rebase',
      label: t('menu.interactiveRebase'),
      children: [
        { id: 'reword_commit', label: t('menu.editMessage') },
        { id: 'squash_commit', label: t('menu.squashIntoParent') },
        { id: 'fixup_commit', label: t('menu.fixupIntoParent') },
        { id: 'edit_commit', label: t('menu.editCommitStopHere') },
        { id: 'drop_commit', label: t('menu.dropCommit'), icon: 'warning' },
      ],
    },
    { type: 'separator' },
  );

  // 선택한 커밋에 태그가 달려 있으면 태그 관리 서브메뉴 노출
  const selectedItem = selectedLogRef();
  const tagRemote = state.remotes[0] || 'origin';
  if (selectedItem && selectedItem.decoration) {
    const tagRe = /tag: ([^,)]+)/g;
    let tagMatch;
    let tagCount = 0;
    while ((tagMatch = tagRe.exec(selectedItem.decoration))) {
      // 한 커밋에 태그가 몰려 있어도 메뉴 뒤쪽(Copy Commit SHA 등)을 밀어내면 안 된다.
      if (++tagCount > HISTORY_TAG_MAX) break;
      const tagName = tagMatch[1].trim();
      items.push({
        id: 'tag_menu:' + tagName,
        label: t('menu.tag3', { tagName }),
        icon: 'tag',
        children: [
          { id: 'tag_push:' + tagName, label: t('menu.push2', { tagRemote })},
          { id: 'tag_delete:' + tagName, label: t('menu.delete'), icon: 'warning' },
          { id: 'tag_delete_remote:' + tagName, label: t('menu.delete3', { tagRemote }), icon: 'warning' },
        ],
      });
    }
  }

  items.push(
    { id: 'copy_sha', label: t('menu.copyCommitSha'), icon: 'copy', shortcut: 'Ctrl+C' },
    { id: 'copy_info', label: t('menu.copyCommitInfo'), icon: 'copy', shortcut: 'Ctrl+Shift+C' },
  );

  return decorateMenuItems(items);
}

function buildStashContextMenuItems(stashRef, stashMessage) {
  const label = stashMessage ? "'" + stashMessage + "'" : stashRef;
  const items = [
    { id: 'stash_apply', label: t('menu.apply2', { label }), icon: 'add' },
    { id: 'stash_rename', label: t('menu.rename', { label })},
    { id: 'stash_drop', label: t('menu.delete4', { label }), icon: 'warning', shortcut: t('menu.delete2') },
    { type: 'separator' },
    { id: 'stash_compare', label: t('menu.compareLocalChanges') },
    { type: 'separator' },
    { id: 'stash_copy_sha', label: t('menu.copyCommitSha'), icon: 'copy', shortcut: 'Ctrl+C' },
    { id: 'stash_copy_info', label: t('menu.copyCommitInfo'), icon: 'copy', shortcut: 'Ctrl+Shift+C' },
  ];
  return decorateMenuItems(items);
}

// 폴더 메뉴가 내보내는 file_* 항목 — 전부 여러 파일을 한꺼번에 다루는 것들이다.
// 여기 없는 id 가 폴더 대상으로 들어오면 실행하지 않는다.
const DIR_SAFE_FILE_ACTIONS = new Set(['file_stage', 'file_unstage', 'file_discard', 'file_stash_one']);

function isConflictFile(item) {
  return item && item.status === 'U';
}

function buildFileContextMenuItems(fileItem, fileItems) {
  if (!fileItem || !fileItem.file) return [];

  // 다중 선택에 폴더 줄이 섞여 있으면 그 아래 파일로 펼친다 — 라벨의 개수와 활성 판정이
  // 실제로 손댈 대상과 같아야 한다(처리부도 같은 함수로 펼친다).
  const targets = expandFileTargets(
    Array.isArray(fileItems) && fileItems.length > 0 ? fileItems : [fileItem]);
  const canStage = targets.some((item) => item && item.type !== 'staged');
  const canUnstage = targets.some((item) => item && item.type === 'staged');
  // untracked 파일은 추적 대상이 아니므로 버전관리 제외 불가
  const canRemoveFromRepo = targets.some((item) => item && item.type !== 'untracked');
  const ignoreNamePatterns = ignorePatternsFor(targets, 'name');
  const ignoreExtPatterns = ignorePatternsFor(targets, 'ext');
  const ignorePathPatterns = ignorePatternsFor(targets, 'path');

  const items = [
    { id: 'file_open', label: t('menu.open') },
    {
      id: 'file_external_diff',
      label: t('menu.externalDiff'),
      children: [
        { id: 'file_external_diff_head', label: t('menu.compareWithHead') },
        { id: 'file_external_diff_index', label: t('menu.compareWithIndex') },
      ],
    },
    { id: 'file_show_in_explorer', label: t('menu.showExplorer') },
    { type: 'separator' },
    { id: 'file_blame', label: 'Blame/Timeline...' },
    { id: 'file_history', label: t('menu.history') },
    { type: 'separator' },
    { id: 'file_stage', label: t('menu.stage'), enabled: canStage },
    { id: 'file_unstage', label: t('menu.unstage'), enabled: canUnstage },
    { id: 'file_discard', label: t('menu.discardChanges'), icon: 'warning' },
    {
      id: 'file_remove',
      label: t('menu.removeFromVersionControl'),
      enabled: canRemoveFromRepo,
      children: [
        { id: 'file_remove_keep', label: t('menu.keepLocalFile') },
        { id: 'file_remove_delete', label: t('menu.deleteLocalFile'), icon: 'warning' },
      ],
    },
    ...(isConflictFile(fileItem) ? [
      { type: 'separator' },
      { id: 'file_accept_ours', label: t('menu.acceptOursHead') },
      { id: 'file_accept_theirs', label: t('menu.acceptTheirsIncoming') },
    ] : []),
    { id: 'file_stage_all', label: t('menu.stageAll') },
    {
      id: 'file_ignore',
      label: t('menu.ignore'),
      children: [
        { id: 'file_ignore_name', label: ignoreLabel(t('menu.ignoreByName'), ignoreNamePatterns), enabled: ignoreNamePatterns.length > 0 },
        { id: 'file_ignore_ext', label: ignoreLabel(t('menu.ignoreByExtension'), ignoreExtPatterns), enabled: ignoreExtPatterns.length > 0 },
        { id: 'file_ignore_path', label: ignoreLabel(t('menu.ignoreByPath'), ignorePathPatterns), enabled: ignorePathPatterns.length > 0 },
      ],
    },
    { id: 'file_stash_one', label: t('menu.stashPrefix') + targets.length + t('menu.fileSuffix') + (targets.length > 1 ? 's' : '') + '...' },
    { id: 'file_save_patch', label: t('menu.saveAsPatch'), icon: 'save' },
    { type: 'separator' },
    { id: 'file_copy_path', label: t('menu.copyPath'), icon: 'copy' },
    { id: 'file_copy_full_path', label: t('menu.copyFullPath'), icon: 'copy' },
    { type: 'separator' },
    { id: 'file_open_explorer', label: t('menu.openFileExplorer'), icon: 'folder-opened' },
    { type: 'separator' },
    ...fileTreeMenuItems(),
  ];

  return decorateMenuItems(items);
}

// 폴더 줄의 컨텍스트 메뉴. 파일 단위 동작(담기/내리기/되돌리기/스태시)은 폴더를 그 아래
// 파일 전부로 펼쳐 기존 file_* 처리부가 그대로 받는다 — 같은 동작을 두 벌로 두면 한쪽만
// 고쳐지는 날이 온다. 무시와 경로 복사만 폴더 자신이 대상이라 dir_* 로 따로 둔다.
function buildDirContextMenuItems(dirItem, selection) {
  if (!dirItem || dirItem.kind !== 'dir') return [];

  const rows = Array.isArray(selection) && selection.length > 0 ? selection : [dirItem];
  const dirs = rows.filter(r => r && r.kind === 'dir');
  if (dirs.length === 0) dirs.push(dirItem);
  const files = expandFileTargets(rows);

  const canStage = files.some(f => f.type !== 'staged');
  const canUnstage = files.some(f => f.type === 'staged');
  const canDiscard = files.some(f => f.type !== 'ignored');

  // 폴더 이름만 적으면 저장소 어디에 있든 같은 이름이 전부 걸린다('node_modules/').
  // 경로로 적으면 이 자리 하나만 걸린다('/src/util/'). 둘의 결과가 다르므로 라벨에
  // 실제로 적힐 패턴을 그대로 보여 준다.
  const dirNamePatterns = ignoreDirPatterns(dirs, 'name');
  const pathPatterns = ignoreDirPatterns(dirs, 'path');

  const label = dirs.length > 1 ?dirs.length + t('menu.folders') : "'" + dirItem.name + "'";
  const fileLabel = files.length + t('menu.file') + (files.length > 1 ? 's' : '');

  const items = [
    { id: 'file_stage', label: t('menu.stage2', { fileLabel }), enabled: canStage },
    { id: 'file_unstage', label: t('menu.unstage2', { fileLabel }), enabled: canUnstage },
    { id: 'file_discard', label: t('menu.discardChanges3', { label }), icon: 'warning', enabled: canDiscard },
    { type: 'separator' },
    {
      id: 'dir_ignore',
      label: t('menu.ignore'),
      children: [
        { id: 'dir_ignore_name', label: ignoreLabel(t('menu.ignoreByName'), dirNamePatterns), enabled: dirNamePatterns.length > 0 },
        { id: 'dir_ignore_path', label: ignoreLabel(t('menu.ignoreByPath'), pathPatterns), enabled: pathPatterns.length > 0 },
      ],
    },
    { id: 'file_stash_one', label: t('menu.stash', { fileLabel }), enabled: canDiscard },
    { type: 'separator' },
    { id: 'dir_copy_path', label: t('menu.copyPath'), icon: 'copy' },
    { id: 'dir_copy_full_path', label: t('menu.copyFullPath'), icon: 'copy' },
    { type: 'separator' },
    { id: 'dir_show_in_explorer', label: t('menu.showExplorer') },
    { id: 'dir_open_explorer', label: t('menu.openFileExplorer'), icon: 'folder-opened' },
    { type: 'separator' },
    ...fileTreeMenuItems(),
  ];

  return decorateMenuItems(items);
}

// 트리/평면 전환은 워킹트리를 보는 방식이라, 파일·폴더 메뉴와 탭 메뉴 어디서 열든
// 같은 항목이 같은 자리에 있어야 한다.
// 저장소를 건드리는 나머지 항목과 달리 이것은 보기 설정만 바꾼다 — 타이틀 행의 옵션
// 토글과 같은 색을 입혀, 어느 메뉴에서 열든 성격이 색으로 먼저 읽히게 한다.
function fileTreeMenuItems() {
  return [
    { id: 'file_tree_view', label: t('menu.showFilesAsTree'), checked: !!ui.fileTreeView, color: MENU_OPTION_COLOR },
  ];
}

function buildTabContextMenuItems() {
  const hasLocalChanges = state.staged.length > 0 || state.unstaged.length > 0 || state.untracked.length > 0;
  const items = [
    { id: 'tab_refresh', label: t('menu.refresh') },
    { type: 'separator' },
    { id: 'tab_apply_patch', label: t('menu.applyPatchFromClipboard') },
    { id: 'tab_discard_all', label: t('menu.discardAllChanges'), icon: 'warning', enabled: hasLocalChanges },
    { id: 'tab_clean', label: t('menu.removeAllUntrackedFiles'), icon: 'warning' },
    { type: 'separator' },
    ...fileTreeMenuItems(),
    { type: 'separator' },
    { id: 'tab_change_repo', label: t('menu.changeRepository') },
    { id: 'tab_clone', label: t('menu.cloneRepository') },
  ];
  if (!state.isGitRepo) {
    items.push({ id: 'tab_init', label: t('menu.initRepositoryHere') });
  }
  return decorateMenuItems(items);
}

function buildWorktreeContextMenuItems(wtPath) {
  const wt = wtPath ? state.worktrees.find(w => w.path === wtPath) : null;
  const items = [];
  if (wt && !wt.isCurrent) {
    items.push({ id: 'worktree_open', label: t('menu.openThisWindow') });
  }
  items.push({ id: 'worktree_new', label: t('menu.newWorktree'), icon: 'add' });
  items.push({ type: 'separator' });
  if (wt && !wt.isCurrent && !wt.isBare) {
    items.push({ id: 'worktree_remove', label: t('menu.remove2', { baseName: baseName(wt.path) }), icon: 'warning' });
  }
  items.push({ id: 'worktree_prune', label: t('menu.pruneWorktrees') });
  if (wt) {
    // 목록에 절대경로를 표시하지 않으므로 경로 확인/이동은 여기서 한다.
    items.push({ type: 'separator' });
    items.push({ id: 'worktree_show_in_explorer', label: t('menu.showExplorer') });
    items.push({ id: 'worktree_open_explorer', label: t('menu.openFileExplorer'), icon: 'folder-opened' });
    items.push({ id: 'worktree_copy_path', label: t('menu.copyPath'), icon: 'copy' });
  }
  return decorateMenuItems(items);
}

// 호스트 menu.show는 한 번에 받을 수 있는 항목 수에 한계가 있고, 넘치면 뒤쪽 항목을
// 조용히 버린다 — 에러도 없고 잘렸다는 표시도 없다. 그래서 저장소 크기를 따라 커지는
// 목록(리모트 추적 브랜치 등)을 그대로 실으면, 그 뒤에 오는 항목이 통째로 사라진다.
//
// 실제로 리모트 추적 브랜치 45개짜리 저장소에서 브랜치 메뉴가 Tracking에서 정확히 끊겨
// Pin / Copy Branch Name이 나오지 않았다. 창을 키워도, 클릭 위치를 바꿔도 같았다
// (메뉴 아래에 빈 공간이 남는데도 끊겼다 — 높이 때문이 아니다). 리모트가 2개인 저장소는
// 같은 메뉴가 끝까지 나온다. 평탄화 22항목/1.2KB는 정상, 59항목/4.5KB에서 잘렸다.
//
// 따라서 규칙은 하나다: 한 번의 menu.show payload가 저장소 크기를 따라 커지면 안 된다.
// history 메뉴의 브랜치 서브메뉴도 같은 이유로 slice(0, 20)을 쓰고 있었지만, 자르는
// 방식은 21번째부터 아예 닿을 수 없어 아래 페이지 방식으로 바꿨다.
const REF_INLINE_MAX = 8;   // 서브메뉴로 직접 붙일 수 있는 최대 항목 수
const REF_PAGE_SIZE = 15;   // 별도 메뉴로 넘길 때 한 페이지에 싣는 항목 수

// 저장소 크기를 따라 커지는 목록을 별도 메뉴로 낼 때 쓴다. 한 페이지 항목 수를 고정하고
// 나머지는 Previous/More로 넘겨, 목록이 아무리 길어도 payload가 일정하게 유지된다.
// (예전처럼 slice로 잘라 버리면 뒤쪽 항목에는 아예 닿을 수 없다.)
function buildPagedRefMenu({ titleId, title, entries, page, pagePrefix, tail }) {
  const lastPage = Math.max(0, Math.ceil(entries.length / REF_PAGE_SIZE) - 1);
  const pageIdx = Math.min(Math.max(page || 0, 0), lastPage);
  const start = pageIdx * REF_PAGE_SIZE;
  const slice = entries.slice(start, start + REF_PAGE_SIZE);
  const paged = entries.length > REF_PAGE_SIZE;

  const items = [{
    id: titleId,
    label: title + (paged ? '  (' + (start + 1) + '-' + (start + slice.length) + ' / ' + entries.length + ')' : ''),
    enabled: false,
  }];
  for (const entry of slice) items.push(entry);

  if (paged) {
    items.push({ type: 'separator' });
    if (pageIdx > 0) items.push({ id: pagePrefix + (pageIdx - 1), label: t('menu.previous') });
    if (start + slice.length < entries.length) items.push({ id: pagePrefix + (pageIdx + 1), label: t('menu.more') });
  }
  for (const item of (tail || [])) items.push(item);
  return decorateMenuItems(items);
}

// 업스트림 후보를 쓸모 있는 순서로 놓는다 — 지금 업스트림, 같은 이름의 리모트 브랜치,
// 나머지 순. 목록을 페이지로 나눠야 하므로 정작 필요한 항목이 뒤로 밀리면 안 된다.
function orderedTrackingRefs(branchName, upstream) {
  const sameName = [];
  const rest = [];
  let current = null;
  for (const rb of state.remoteBranches) {
    if (rb === upstream) { current = rb; continue; }
    const slashIdx = rb.indexOf('/');
    const shortName = slashIdx >= 0 ? rb.substring(slashIdx + 1) : rb;
    if (shortName === branchName) sameName.push(rb);
    else rest.push(rb);
  }
  return (current ? [current] : []).concat(sameName, rest);
}

// 브랜치를 체크아웃한 워크트리들. 리모트 추적 브랜치는 같은 이름의 로컬 브랜치를 본다 — 브랜치 메뉴의
// Checkout 과 히스토리의 "develop@origin" 이 짝짓는 방식과 같다(origin/develop → develop). 업스트림으로
// 찾으면 origin/develop 에서 딴 기능 브랜치(branch.autoSetupMerge)까지 전부 걸린다.
// git 은 다른 워크트리가 잡은 브랜치를 --force 없이는 체크아웃하지 않아 보통 0~1개다 — 메뉴 payload 가
// 저장소 크기를 따라 커지지 않는다(REF_INLINE_MAX 참고).
function branchWorktrees(entry) {
  const localName = entry.local ? entry.name : splitUpstreamRef(entry.name, state.remotes).branch;
  if (!localName) return [];
  return state.worktrees.filter(w => w.path && w.branch === localName);
}

function trackingEntry(rb, upstream) {
  return { id: 'branch_track:' + rb, label: rb + (rb === upstream ? t('menu.current') : '') };
}

// 리모트가 많을 때 브랜치 메뉴 대신 따로 여는 Tracking 메뉴.
function buildBranchTrackingMenuItems(branchName, page) {
  const branch = state.branches.find(b => b.name === branchName);
  if (!branch) return [];
  const upstream = branch.upstream;
  return buildPagedRefMenu({
    titleId: 'branch_tracking_title',
    title: t('menu.setUpstream2', { branchName }),
    entries: orderedTrackingRefs(branchName, upstream).map(rb => trackingEntry(rb, upstream)),
    page,
    pagePrefix: 'branch_tracking_page:',
    tail: upstream ? [{ type: 'separator' }, { id: 'branch_untrack', label: t('menu.unsetUpstream') }] : [],
  });
}

// 브랜치가 많을 때 history 메뉴의 브랜치 서브메뉴 대신 따로 여는 체크아웃 메뉴.
function buildHistoryBranchMenuItems(page) {
  return buildPagedRefMenu({
    titleId: 'history_branch_title',
    title: t('menu.checkoutBranch'),
    entries: historyBranchEntries(),
    page,
    pagePrefix: 'history_branch_page:',
  });
}

// 히스토리 Filter/Hide 묶음 — 로컬/리모트 브랜치 메뉴가 같은 모양으로 쓴다.
// idPrefix 만 다르다(핸들러가 actionId 앞머리로 대상을 가른다).
//
// 전체 해제 항목은 지정이 하나라도 있을 때만 낸다. 이 기능의 상태는 좌측 목록의 색으로만
// 드러나는데, 필터를 걸어 둔 브랜치가 접힌 그룹 안에 있으면 그마저 안 보인다 — 아무
// 브랜치나 우클릭해서 빠져나올 길이 항상 있어야 한다.
// allowHide=false 면 Hide 를 빼고 낸다(현재 브랜치. 지금 체크아웃한 것을 감추는 건
// 의미가 없고, 그래프에서 HEAD 가 사라져 어디에 있는지 알 수 없게 된다).
const BRANCH_BATCH_ACTIONS = {
  copy: 'branch_copy_name', pin: 'branch_pin', unpin: 'branch_pin',
  filter: 'branch_filter', unfilter: 'branch_filter',
  hide: 'branch_hide', unhide: 'branch_hide', delete: 'branch_delete',
  clear_filters: 'branch_clear_filters', show_all: 'branch_show_all',
  delete_remote: 'branch_delete_remote', push: 'branch_push', ff: 'branch_ff',
};

// A single menu schema for local, remote, single and multiple selections.
// Keep ids, ordering, icons and shortcuts stable; only labels and capabilities vary.
function buildBranchesContextMenuItems(target) {
  const entries = branchSelection.resolve(target);
  if (!entries.length || entries.length !== new Set(target.refs).size) return [];
  const multiple = entries.length > 1;
  const allLocal = entries.every(e => e.local);
  const allRemote = entries.every(e => !e.local);
  const first = entries[0];
  const branchName = multiple ? t('ui.branchesSelected', { count: entries.length }) : first.name;
  const upstream = multiple ? branchName : first.upstream;
  const remote = multiple ? t('menu.branches.remotes') : (splitUpstreamRef(first.upstream, state.remotes).remote || state.remotes[0] || 'origin');
  const prefix = allRemote ? 'remotebranch_' : 'branch_';
  const localName = splitUpstreamRef(first.name, state.remotes).branch;
  const localExists = state.branches.some(b => b.name === localName);
  const checkoutId = allRemote ? (localExists ? 'remotebranch_checkout_local' : 'remotebranch_checkout_tracking') : 'branch_checkout';
  const checkoutLabel = allRemote ? (localExists ? t('menu.checkout3', { localName }) : t('menu.checkoutAs', { localName })) : t('menu.checkout2', { branchName });
  const { isEnabled } = require('./actions');
  const can = action => branchSelection.allowed(action, target) && isEnabled(BRANCH_BATCH_ACTIONS[action]) &&
    (!['delete_remote', 'push', 'ff'].includes(action) || isEnabled('branch_network_batch'));
  const hasUpstream = allLocal && entries.every(e => e.upstream);
  const heldElsewhere = state.worktrees.some(w => w.branch === first.name && !w.isCurrent);
  const allPinned = allLocal && entries.every(e => isPinnedBranch(e.name));
  const allFiltered = entries.every(e => isFilteredRef(e.ref));
  const allHidden = entries.every(e => isHiddenRef(e.ref));
  const items = [
    { id: checkoutId, label: multiple ? t('menu.checkout2', { branchName }) : checkoutLabel, icon: 'git-branch', enabled: !multiple && (!first.local || (!first.current && !heldElsewhere)) },
    { id: 'branch_rebase_onto', label: t('menu.rebaseCurrentOnto', { branchName }), icon: 'git-pull-request', enabled: !multiple && allLocal && !first.current },
    { id: 'branch_merge_into', label: t('menu.mergeIntoCurrent', { branchName }), icon: 'git-merge', enabled: !multiple && allLocal && !first.current },
    { id: 'branch_ff', label: t('menu.fastForward3', { upstream: upstream || branchName }), icon: 'arrow-down', enabled: !multiple && first.current ? hasUpstream : can('ff') },
    { id: 'branch_pull', label: t('menu.pull2', { upstream: upstream || branchName }), icon: 'cloud-download', enabled: !multiple && hasUpstream && !heldElsewhere },
    { id: 'branch_pull_rebase', label: t('menu.pullWithRebase', { upstream: upstream || branchName }), icon: 'cloud-download', enabled: !multiple && hasUpstream && !heldElsewhere },
    { id: 'branch_push', label: t('menu.push3', { branchName, remote }), icon: 'cloud-upload', enabled: can('push') },
    { id: 'branch_push_pr', label: t('menu.pushCreatePullRequest', { remote }), icon: 'git-pull-request', enabled: !multiple && allLocal && state.remotes.length > 0 },
    { id: 'branch_force_push', label: t('menu.forcePush3', { branchName, remote }), icon: 'warning', enabled: !multiple && allLocal && state.remotes.length > 0 },
    { type: 'separator' },
    { id: 'branch_rename', label: t('menu.rename2', { branchName }), icon: 'edit', shortcut: 'F2', enabled: !multiple && allLocal },
    { id: 'branch_delete', label: t('menu.deleteLocal', { branchName }), icon: 'trash', shortcut: t('menu.delete2'), enabled: can('delete') },
    { id: prefix + 'delete_remote', label: allRemote ? t('menu.deleteRemote3', { remoteBranchName: branchName }) : t('menu.deleteRemote2', { upstream: upstream || branchName }), icon: 'warning', enabled: can('delete_remote') },
    // 삭제 항목은 잘리는 창에서도 닿아야 해서 앞쪽(13행 안)에 고정돼 있다 — 새 항목은 그 뒤에 둔다.
    { type: 'separator' },
    { id: 'branch_fetch_ff', label: t('menu.fetchFastForward', { upstream: upstream || branchName }), icon: 'cloud-download', enabled: !multiple && allLocal && state.remotes.length > 0 },
    { id: prefix + 'reset', label: t('menu.resetCurrentTo', { branchName }), icon: 'warning', enabled: !multiple && !first.current },
    { type: 'separator' },
    { id: allRemote ? 'remotebranch_new_branch' : 'branch_new_branch', label: allRemote ? t('menu.newBranchFromHere') : t('menu.newBranch'), icon: 'add', shortcut: 'Ctrl+Shift+B', enabled: !multiple },
    { id: 'branch_new_tag', label: t('menu.newTag'), icon: 'tag', shortcut: 'Ctrl+Shift+T', enabled: !multiple },
    { id: 'worktree_new', label: t('menu.newWorktree'), icon: 'add', enabled: !multiple },
  ];
  // 이 브랜치를 체크아웃해 작업 중인 워크트리. 왼쪽 목록은 절대경로를 그리지 않으므로 경로는 여기서
  // 라벨로 보여 주고, 누르면 복사한다.
  const holders = multiple ? [] : branchWorktrees(first);
  items.push({
    id: prefix + 'worktrees',
    label: holders.length ? t('menu.branchWorktrees', { count: holders.length }) : t('menu.branchNoWorktree'),
    icon: 'folder-opened',
    children: holders.map(w => ({
      id: prefix + 'worktree_path:' + w.path,
      label: w.path + (w.isCurrent ? t('menu.thisWindow') : ''),
      icon: 'copy',
    })),
    enabled: holders.length > 0,
  });
  const trackingChildren = allLocal ? orderedTrackingRefs(first.name, first.upstream).map(rb => trackingEntry(rb, first.upstream)) : [];
  if (allLocal && first.upstream) {
    trackingChildren.push({ type: 'separator' }, { id: 'branch_untrack', label: t('menu.unsetUpstream'), icon: 'remove' });
  }
  if (trackingChildren.length > REF_INLINE_MAX) {
    items.push({ id: 'branch_tracking_open', label: t('menu.tracking'), icon: 'link', enabled: !multiple && allLocal });
  } else {
    items.push({ id: 'branch_tracking', label: t('menu.tracking2'), icon: 'link', children: trackingChildren, enabled: !multiple && allLocal && trackingChildren.length > 0 });
  }
  items.push(
    { type: 'separator' },
    { id: 'branch_pin', label: allPinned ? t('menu.unpin', { branchName }) : t('menu.pin', { branchName }), icon: allPinned ? 'pinned' : 'pin', enabled: can('pin') },
    { type: 'separator' },
    { id: prefix + 'filter', label: allFiltered ? t('menu.unfilter', { label: branchName }) : t('menu.filter', { label: branchName }), icon: 'filter', color: MENU_OPTION_COLOR, enabled: can('filter') },
    { id: prefix + 'hide', label: allHidden ? t('menu.unhide', { label: branchName }) : t('menu.hide', { label: branchName }), icon: allHidden ? 'eye' : 'eye-closed', color: MENU_OPTION_COLOR, enabled: can(allHidden ? 'unhide' : 'hide') },
    { id: prefix + 'clear_filters', label: t('menu.clearAllFilters', { length: ui.filteredRefs.length }), icon: 'clear-all', color: MENU_OPTION_COLOR, enabled: ui.filteredRefs.length > 0 },
    { id: prefix + 'show_all', label: t('menu.showAllBranches', { length: ui.hiddenRefs.length }), icon: 'eye', color: MENU_OPTION_COLOR, enabled: ui.hiddenRefs.length > 0 },
    { type: 'separator' },
    { id: prefix + 'copy_name', label: t('menu.copyBranchName'), icon: 'copy', enabled: can('copy') },
  );
  return decorateMenuItems(items);
}

async function handleBranchesAction(action, target = ui.contextMenuBranches) {
  const base = BRANCH_BATCH_ACTIONS[action];
  if (!base) return;
  if (!branchSelection.allowed(action, target)) { showError(t('menu.branches.changed')); return; }
  if (!guardAction(base)) return;
  const entries = branchSelection.resolve(target);
  if (['delete_remote', 'push', 'ff'].includes(action)) {
    await prepareBranchNetworkAction(action, target);
    return;
  }
  if (action === 'delete') {
    state.pendingDialogAction = 'delete-branches';
    state.pendingDialogTarget = { cwd: target.cwd, refs: [...target.refs] };
    hecaton.dialog.show({ type: 'message', title: t('menu.branches.delete'),
      message: t('menu.branches.confirmDelete', { count: entries.length }) + '\n\n' + entries.map(e => e.name).join('\n'),
      buttons: [{ id: 'delete', label: t('menu.delete2'), style: 'danger' },
        { id: 'cancel', label: t('menu.cancel'), default: true }] });
    return;
  }
  if (action === 'copy') { copyToClipboard(entries.map(e => e.name).join('\n')); return; }
  if (action === 'clear_filters') clearFilteredRefs();
  if (action === 'show_all') clearHiddenRefs();
  for (const entry of entries) {
    if (action === 'pin' && !isPinnedBranch(entry.name)) togglePinnedBranch(entry.name);
    if (action === 'unpin') unpinBranch(entry.name);
    if ((action === 'filter' || action === 'unfilter') && isFilteredRef(entry.ref) !== (action === 'filter')) toggleFilteredRef(entry.ref);
    if ((action === 'hide' || action === 'unhide') && isHiddenRef(entry.ref) !== (action === 'hide')) toggleHiddenRef(entry.ref);
  }
  if (['filter', 'unfilter', 'hide', 'unhide', 'clear_filters', 'show_all'].includes(action)) applyRefFilterChange();
  else render();
}

function branchMenuBatchAction(id, target) {
  // ':' 뒤에 대상을 싣는 항목(branch_track:<리모트 브랜치>, branch_worktree_path:<경로>)은 묶음 동작이
  // 아니다. 아래의 endsWith 판정에 넣으면 이름·경로가 "_hide" 따위로 끝날 때 엉뚱한 동작으로 샌다
  // (예: branch_track:origin/fix_hide 가 Hide 로 처리됐다).
  if (id.includes(':')) return null;
  const entries = branchSelection.resolve(target);
  if (id.endsWith('_copy_name')) return 'copy';
  if (id === 'branch_pin') return entries.every(e => isPinnedBranch(e.name)) ? 'unpin' : 'pin';
  if (id.endsWith('_filter')) return entries.every(e => isFilteredRef(e.ref)) ? 'unfilter' : 'filter';
  if (id.endsWith('_hide')) return entries.every(e => isHiddenRef(e.ref)) ? 'unhide' : 'hide';
  if (id.endsWith('_clear_filters')) return 'clear_filters';
  if (id.endsWith('_show_all')) return 'show_all';
  if (id.endsWith('_delete_remote')) return 'delete_remote';
  if (id === 'branch_delete') return 'delete';
  if (id === 'branch_push') return 'push';
  if (id === 'branch_ff') return 'ff';
  return null;
}

function findBranchMenuItem(items, id, disabled = false) {
  for (const item of items) {
    if (item.id === id) return { ...item, enabled: !disabled && item.enabled !== false };
    if (item.children) {
      const found = findBranchMenuItem(item.children, id, disabled || item.enabled === false);
      if (found) return found;
    }
  }
  return null;
}

async function branchRemoteUrls(cwd, targets, push) {
  const urls = Object.create(null);
  for (const remote of new Set(targets.map(t => t.remote))) {
    const args = ['remote', 'get-url'];
    if (push) args.push('--push');
    args.push('--all', remote);
    const result = await require('./git').gitExecChecked(args, cwd, 10000);
    if (!result.ok || !result.text.trim()) throw new Error(t('menu.branches.changed'));
    urls[remote] = result.text.trim().split(/\r?\n/);
  }
  return urls;
}

async function prepareBranchNetworkAction(action, target) {
  const snapshot = { cwd: target.cwd, refs: [...target.refs] };
  const targets = branchSelection.networkTargets(action, snapshot);
  if (!targets) { showError(t('menu.branches.changed')); return; }
  let urls;
  try { urls = await branchRemoteUrls(snapshot.cwd, targets, action !== 'ff'); }
  catch (e) { showError(e.message || String(e)); return; }
  if (!branchSelection.allowed(action, snapshot) || !guardAction(BRANCH_BATCH_ACTIONS[action]) || !guardAction('branch_network_batch')) return;
  const payload = { ...snapshot, action, targets, urls };
  if (action === 'delete_remote') {
    state.pendingDialogAction = 'delete-remote-branches';
    state.pendingDialogTarget = payload;
    const lines = Object.keys(urls).map(remote => remote + '\n' + urls[remote].join('\n') + '\n' +
      targets.filter(item => item.remote === remote).map(item => '  refs/heads/' + item.branch).join('\n'));
    hecaton.dialog.show({ type: 'message', title: t('menu.deleteRemoteBranch'),
      message: t('menu.branches.confirmRemoteDelete', { count: targets.length }) + '\n\n' + lines.join('\n\n'),
      buttons: [{ id: 'delete', label: t('menu.deleteRemote'), style: 'danger' }, { id: 'cancel', label: t('menu.cancel'), default: true }] });
  } else {
    await runBranchNetworkAction(payload);
  }
}

async function runBranchNetworkAction(payload) {
  const { action, targets, urls, cwd } = payload;
  if (!branchSelection.allowed(action, payload)) { showError(t('menu.branches.changed')); return; }
  if (!guardAction(BRANCH_BATCH_ACTIONS[action]) || !guardAction('branch_network_batch')) return;
  const opName = action === 'delete_remote' ? t('menu.deleteRemoteBranch') : action === 'push' ? t('menu.push') : t('menu.fastForward');
  // Keep the selected refs and their remote configuration stable for the batch.
  const op = startSpinner(opName, [REMOTE, REFS, CONFIG]);
  let succeeded = 0;
  const failures = [];
  try {
    const gitApi = require('./git');
    const [branches, remotes, worktrees] = await Promise.all([
      gitApi.gitBranches(cwd), gitApi.gitRemotes(cwd), gitApi.gitWorktrees(cwd),
    ]);
    const fresh = branchSelection.networkTargets(action, payload, { branches, remotes });
    const freshUrls = await branchRemoteUrls(cwd, targets, action !== 'ff');
    if (state.cwd !== cwd || JSON.stringify(fresh) !== JSON.stringify(targets) || JSON.stringify(freshUrls) !== JSON.stringify(urls) ||
      (action === 'ff' && (!worktrees.length || targets.some(item => worktrees.some(w => w.branch === item.localName))))) {
      showError(t('menu.branches.changed'));
      return;
    }
    for (const item of targets) {
      const label = item.remote + '/' + item.branch;
      if (state.cwd !== cwd) { failures.push(label + ': ' + t('menu.branches.changed')); continue; }
      let err;
      try {
        if (action === 'delete_remote') err = await gitPushDeleteBranchAsync(cwd, item.remote, 'refs/heads/' + item.branch);
        else if (action === 'push') err = await gitApi.gitPushBranchToRemoteAsync(cwd, item.remote, item.localName, item.branch);
        else err = await gitFetchIntoBranchAsync(cwd, item.remote, 'refs/heads/' + item.branch, 'refs/heads/' + item.localName);
      } catch (e) { err = e.message || String(e); }
      if (err) failures.push(label + ': ' + err);
      else {
        succeeded++;
        if (action === 'delete_remote' && state.cwd === cwd) {
          const ref = remoteRefKey(label);
          forgetRef(ref);
          ui.selectedBranchRefs.delete(ref);
        }
      }
    }
    if (state.cwd === cwd) {
      await refreshAsync();
      if (state.rightView === 'log') refreshLog();
    }
  } catch (e) {
    showError(e.message || String(e));
    return;
  } finally { stopSpinner(op); }
  reportBatchResult(opName, succeeded, failures);
  render();
}

async function deleteSelectedBranches(target) {
  if (!branchSelection.allowed('delete', target)) { showError(t('menu.branches.changed')); return; }
  const entries = branchSelection.resolve(target);
  const op = startSpinner(t('menu.deletingBranch'), [REFS]);
  const failures = [];
  let succeeded = 0;
  try {
    // Check external checkout/deletion changes since the confirmation dialog opened.
    const { gitBranches, gitWorktrees } = require('./git');
    const [branches, worktrees] = await Promise.all([gitBranches(target.cwd), gitWorktrees(target.cwd)]);
    if (state.cwd !== target.cwd || !worktrees.length || entries.some(e =>
      !branches.some(b => b.name === e.name && !b.isCurrent) || worktrees.some(w => w.branch === e.name))) {
      showError(t('menu.branches.changed'));
      return;
    }
    for (const entry of entries) {
      if (state.cwd !== target.cwd) {
        failures.push(entry.name + ': ' + t('menu.branches.changed'));
        continue;
      }
      let err;
      try { err = await gitDeleteBranch(target.cwd, entry.name, false); }
      catch (e) { err = e.message || String(e); }
      if (err) failures.push(entry.name + ': ' + err);
      else {
        succeeded++;
        if (state.cwd === target.cwd) {
          unpinBranch(entry.name);
          forgetRef(entry.ref);
          ui.selectedBranchRefs.delete(entry.ref);
        }
      }
    }
    if (state.cwd === target.cwd) {
      await refreshAsync();
      if (state.rightView === 'log') refreshLog();
    }
  } finally {
    stopSpinner(op);
  }
  reportBatchResult(t('menu.branches.delete'), succeeded, failures);
  render();
}

// 여러 건을 한 번에 도는 작업의 결과 보고. 전부 성공했으면 확인을 받을 것이 없으므로
// 힌트바에 잠깐 띄우고 넘어가고, 한 건이라도 실패했을 때만 무엇이 왜 실패했는지
// 읽고 닫아야 하는 다이얼로그로 알린다.
function reportBatchResult(opName, succeeded, failures) {
  const summary = t('menu.branches.result', { succeeded, failed: failures.length });
  if (!failures.length) {
    showToast(opName + ' — ' + summary);
    return;
  }
  hecaton.dialog.show({ type: 'message', title: opName,
    message: summary + '\n\n' + failures.join('\n\n'),
    buttons: [{ id: 'ok', label: 'OK', default: true }] });
}

function buildBranchContextMenuItems(branchName) {
  return buildBranchesContextMenuItems({ cwd: state.cwd, refs: [localRefKey(branchName)] });
}

function buildPullRequestUrl(remoteUrl, branch) {
  if (!remoteUrl) return null;
  let match = remoteUrl.match(/github\.com[:/](.+?)(?:\.git)?$/);
  if (match) return 'https://github.com/' + match[1] + '/pull/new/' + encodeURIComponent(branch);
  match = remoteUrl.match(/gitlab\.com[:/](.+?)(?:\.git)?$/);
  if (match) return 'https://gitlab.com/' + match[1] + '/-/merge_requests/new?merge_request[source_branch]=' + encodeURIComponent(branch);  // i18n-ok: GitLab URL 경로
  match = remoteUrl.match(/bitbucket\.org[:/](.+?)(?:\.git)?$/);
  if (match) return 'https://bitbucket.org/' + match[1] + '/pull-requests/new?source=' + encodeURIComponent(branch);  // i18n-ok: Bitbucket URL 경로
  return null;
}

function buildRemotesContextMenuItems(remoteName) {
  const mode = ui.remoteSortMode || 'alpha';
  const items = [
    { id: 'remote_add', label: t('menu.addNewRemote') },
  ];
  if (remoteName) {
    items.push(
      { type: 'separator' },
      { id: 'remote_prune', label: t('menu.prune2', { remoteName })},
      { id: 'remote_push_tags', label: t('menu.pushAllTags', { remoteName })},
      { id: 'remote_rename', label: t('menu.rename3', { remoteName })},
      { id: 'remote_set_url', label: t('menu.changeUrl', { remoteName })},
      { id: 'remote_copy_url', label: t('menu.copyUrl'), icon: 'copy' },
      { id: 'remote_remove', label: t('menu.remove3', { remoteName }), icon: 'warning' },
    );
  }
  items.push(
    { type: 'separator' },
    { id: 'remote_sort_title', label: t('menu.sortBranches'), enabled: false },
    { id: 'remote_sort_alpha', label: t('menu.alphabetically'), checked: mode === 'alpha' },
    { id: 'remote_sort_alpha_desc', label: t('menu.alphabeticallyBackward'), checked: mode === 'alpha_desc' },
    { id: 'remote_sort_recent', label: t('menu.recentlyUsed'), checked: mode === 'recent' },
  );
  return decorateMenuItems(items);
}

function buildPushRemoteMenuItems() {
  const currentBranch = state.branches.find(b => b.isCurrent) || state.branches.find(b => b.name === state.branch);
  const upstream = currentBranch ? currentBranch.upstream : '';
  const upstreamRemote = upstream ? upstream.split('/')[0] : '';
  const branchLabel = currentBranch ? currentBranch.name : (state.branch || 'HEAD');
  const items = [
    { id: 'push_remote_title', label: t('menu.push4', { branchLabel }), enabled: false },
  ];
  for (const r of state.remotes) {
    items.push({
      id: 'push_to_remote:' + r,
      label: r,
      checked: r === upstreamRemote,
    });
  }
  return decorateMenuItems(items);
}

function buildRemoteBranchContextMenuItems(remoteBranchName) {
  return buildBranchesContextMenuItems({ cwd: state.cwd, refs: [remoteRefKey(remoteBranchName)] });
}

// 사이드 메뉴에서 고른 브랜치 하나에 대한 동작 — 일괄 처리 경로(handleBranchesAction)를 타지 않는다.
//  branch_fetch_ff : 현재 브랜치의 리모트를 페치한 뒤 upstream 으로 merge --ff-only.
//                    branch_ff 는 이미 받아 둔 리모트 추적 ref 까지만 옮긴다.
//  *_reset         : 현재 브랜치를 고른 브랜치(로컬/리모트 추적)가 가리키는 커밋으로 리셋한다.
//                    커밋 리셋과 같은 soft/mixed/hard 선택 창을 쓴다.
// 패스트포워드가 성공했다면 변경 파일 목록은 그대로다 — git 은 손댄 파일이나 추적하지 않는
// 파일을 덮어써야 하는 패스트포워드를 거절하고, 다른 브랜치를 옮기는 경우는 작업 트리를
// 아예 건드리지 않는다. 그래서 뒷정리에서 status(이 환경에서 15~19초)를 다시 읽지 않고
// 브랜치·리모트·ahead/behind 같은 메타만 갱신한다. 혹시 어긋난 것이 있으면 워크트리 폴링이
// 바로잡는다. 실패했을 때는 무엇이 바뀌었는지 모르므로 종전대로 전부 읽는다.
function fastForwardRefresh(err) {
  return err ? {} : { metadataOnly: true, forceMeta: true };
}

async function runSingleBranchAction(actionId, entry) {
  if (!guardAction(actionId)) return;
  if (actionId === 'branch_fetch_ff') {
    // 페치로 알아내려는 버튼이라 활성화는 로컬 지식(upstream)에 기대지 않는다.
    // 추적 설정이 없으면 같은 이름의 리모트 브랜치를 페치한 뒤 찾는다.
    const parts = splitUpstreamRef(entry.upstream, state.remotes);
    const remote = parts.remote || (state.remotes.includes('origin') ? 'origin' : state.remotes[0]) || 'origin';
    const op = startSpinner(t('menu.fetchFastForwarding'), PULL_SCOPES);
    // 체크아웃하지 않은 브랜치는 merge 가 HEAD 로 들어가 버리므로, 페치와 ref 이동을
    // refspec fetch 한 번으로 한다(작업 트리는 건드리지 않는다).
    if (!entry.current) {
      const err = await gitFetchIntoBranchAsync(state.cwd, remote, parts.branch || entry.name, entry.name);
      await afterGitOp(err, t('menu.fastForward'), fastForwardRefresh(err), op);
      return;
    }
    // 현재 브랜치: 페치와 패스트포워드를 git 한 번(pull --ff-only)으로 한다.
    let err = await gitPullFastForwardAsync(state.cwd, remote, parts.branch || entry.name);
    if (err && /couldn't find remote ref/i.test(err)) {
      err = t('menu.noRemoteBranchToFastForward', { target: entry.upstream || remote + '/' + entry.name });
    }
    await afterGitOp(err, t('menu.fastForward'), fastForwardRefresh(err), op);
    return;
  }
  hecaton.dialog.show({
    type: 'message',
    title: 'Reset',
    message: t('menu.resetSoftKeepChangesStagedMixed', { value: state.branch || 'HEAD', substring: entry.name }),
    buttons: [
      { id: 'reset_soft', label: t('menu.soft') },
      { id: 'reset_mixed', label: t('menu.mixed'), default: true },
      { id: 'reset_hard', label: t('menu.hard'), style: 'danger' },
      { id: 'cancel', label: t('menu.cancel') },
    ],
  });
  state.pendingDialogAction = 'reset-confirm';
  state.pendingDialogTarget = entry.name;
}

async function handleContextMenuAction(actionId) {
  const selectedBranches = ui.contextMenuBranches;
  if (selectedBranches && (actionId.startsWith('branch_') || actionId.startsWith('remotebranch_') || actionId === 'worktree_new')) {
    const items = buildBranchesContextMenuItems(selectedBranches);
    const item = findBranchMenuItem(items, actionId);
    const multiple = selectedBranches.refs.length > 1;
    const trackingFollowup = !multiple && selectedBranches.refs[0].startsWith('refs/heads/') &&
      (actionId.startsWith('branch_track:') || actionId.startsWith('branch_tracking_page:') || actionId === 'branch_untrack');
    if (!items.length || (item && !item.enabled) || (!item && !trackingFollowup)) {
      showError(t('menu.branches.changed'));
      return;
    }
    if (!multiple && (actionId === 'branch_fetch_ff' || actionId === 'branch_reset' || actionId === 'remotebranch_reset')) {
      await runSingleBranchAction(actionId, branchSelection.resolve(selectedBranches)[0]);
      return;
    }
    const batch = branchMenuBatchAction(actionId, selectedBranches);
    if (batch && (multiple || batch === 'delete_remote' || batch === 'push' || (batch === 'ff' && !branchSelection.resolve(selectedBranches)[0].current) || !['delete', 'ff'].includes(batch))) {
      await handleBranchesAction(batch, selectedBranches);
      return;
    }
  }
  // menu_activated는 stdin 게이트를 거치지 않는다 — 지금 불가능한 액션은 여기서
  // 직접 막아야 중첩 실행(커밋 중 discard, rebase 중 checkout 등)이 안 생긴다.
  // 메뉴에서 이미 딤 처리된 항목이라도 호스트가 흘려보낼 수 있으니 한 번 더 본다.
  // 복사/열기 같은 읽기 액션은 어떤 상황에서도 그대로 통과한다.
  //
  // 예약할 수 있는 동작(리모트로 올리고 받는 것들)은 막혔을 때 버리지 않고 대기열에
  // 넣는다. 다시 태우는 길은 같은 id 로 이 함수를 부르는 것이다 — 대상을 그때 다시
  // 읽으므로, 예약 시점의 낡은 값을 들고 가지 않는다.
  // 다시 태울 때는 대기열이 이미 판정을 마친 뒤라 이 게이트를 그대로 통과한다.
  // 실패는 각 분기가 오류 창으로 알리므로, 여기서는 예약 실행이 미처리 거부로 새지
  // 않게만 받아 둔다.
  if (!guardOrQueue(actionId, () => { handleContextMenuAction(actionId).catch(() => null); })) return;

  // 자동 요약 버튼의 설정 메뉴 (API 키·모델)
  if (commitSummary.isMenuAction(actionId)) {
    await commitSummary.handleMenuAction(actionId);
    return;
  }

  // 브랜치 메뉴의 "작업 중인 워크트리" 경로 — 누르면 복사한다. 그 워크트리가 지금도 그 브랜치를 잡고
  // 있는지는 위의 브랜치 메뉴 게이트가 메뉴를 다시 만들어 확인했다(아니면 "바뀌었다"고 알리고 멈춘다).
  const worktreePath = /^(?:remote)?branch_worktree_path:(.+)$/.exec(actionId);
  if (worktreePath) {
    const copied = await perms.clipboardWrite(worktreePath[1], 'permission.reason.clipboardWrite', 'permission.denied.clipboardWrite');
    // 거부는 권한 쪽이 이미 알렸다 — 복사했다는 말은 실제로 썼을 때만 한다.
    if (copied && !copied.error_code && copied.ok !== false) showToast(t('input.copied') + worktreePath[1]);
    return;
  }

  // Tab context menu actions
  if (actionId === 'tab_refresh') {
    refreshAsync().then(() => {
      if (state.rightView === 'log') {
        refreshLog();
        updateLogDetail();
      }
      if (state.rightView === 'fresh') {
        refreshFresh();
        updateFreshDetail();
      }
      render();
    });
    return;
  }

  if (actionId === 'tab_apply_patch') {
    const clip = await perms.clipboardRead('permission.reason.clipboardRead', 'permission.denied.clipboardRead');
    if (clip && clip.error_code === 'access_denied') return;  // 거부는 토스트로 이미 알렸다
    const patchText = clip && clip.text ? clip.text : '';
    if (!patchText.trim() || !/^(diff --git |From [0-9a-f]{40} |--- )/m.test(patchText)) {
      showError(t('menu.clipboardDoesNotContainPatchCopy'));
      return;
    }
    const patchOp = startSpinner(t('menu.applyingPatch'), WORKTREE_SCOPES);
    const err = await gitApplyPatchFromText(state.cwd, patchText);
    await afterGitOp(err, t('menu.applyPatch'), {}, patchOp);
    return;
  }

  if (actionId === 'tab_change_repo') {
    // 기존 워처 정지 (폴링 RPC가 pick_folder 중 큐를 채우는 것 방지)
    if (ui.stopGitWatcher) ui.stopGitWatcher();
    const result = await hecaton.picker.folder({ title: t('menu.selectGitRepository'), default_path: state.cwd || '' });
    if (result && result.path) {
      await openRepositoryAt(result.path);
    } else {
      // 취소 시 워처 복원
      if (ui.setupGitWatcher) ui.setupGitWatcher();
    }
    return;
  }

  if (actionId === 'tab_clean') {
    const untrackedCount = state.untracked.length;
    hecaton.dialog.show({
      type: 'message',
      title: t('menu.cleanUntrackedFiles'),
      message: t('menu.removeUntrackedConfirm', { target: untrackedCount > 0 ? untrackedCount + t('menu.untrackedSuffix') : t('menu.allUntrackedFilesFolders') }),
      buttons: [
        { id: 'clean', label: t('menu.remove'), default: true, style: 'danger' },
        { id: 'cancel', label: t('menu.cancel') },
      ],
    });
    state.pendingDialogAction = 'clean-confirm';
    return;
  }

  if (actionId === 'tab_discard_all') {
    const stagedCount = state.staged.length;
    const unstagedCount = state.unstaged.length;
    const untrackedCount = state.untracked.length;
    const summary = [
stagedCount + t('menu.staged'),
unstagedCount + t('menu.unstaged'),
untrackedCount + t('menu.untracked'),
    ].join(', ');
    hecaton.dialog.show({
      type: 'message',
      title: t('menu.discardAllChanges2'),
      message: t('menu.discardAllLocalChangesTrackedFiles', { summary }),
      buttons: [
        { id: 'discard_all', label: t('menu.discardAll'), default: true, style: 'danger' },
        { id: 'cancel', label: t('menu.cancel') },
      ],
    });
    state.pendingDialogAction = 'discard-all-confirm';
    return;
  }

  if (actionId === 'tab_init') {
    const initOp = startSpinner(t('menu.initializingRepository'), undefined, 'tab_init');
    const err = await gitInit(state.cwd);
    if (err) {
      stopSpinner(initOp);
      showError(t('menu.initFailed') + err);
      return;
    }
    stopSpinner(initOp);
    await openRepositoryAt(state.cwd);
    return;
  }

  if (actionId === 'tab_clone') {
    hecaton.dialog.show({
      type: 'input',
      title: t('menu.cloneRepository2'),
      message: t('menu.enterRepositoryUrl'),
      defaultValue: '',
      buttons: [{ id: 'ok', label: t('menu.next'), default: true }, { id: 'cancel', label: t('menu.cancel') }],
    });
    state.pendingDialogAction = 'clone-url';
    return;
  }

  // Push-to-remote selection (shown when multiple remotes exist)
  if (actionId.startsWith('push_to_remote:')) {
    const remote = actionId.substring('push_to_remote:'.length);
    const currentBranch = state.branches.find(b => b.isCurrent) || state.branches.find(b => b.name === state.branch);
    const branchName = currentBranch ? currentBranch.name : state.branch;
    if (!branchName) {
      showError(t('menu.noBranchPush'));
      return;
    }
    // 리모트가 여럿일 때 Push 버튼이 띄운 메뉴에서 온다 — 버튼을 누른 동작의 연장이다.
    const pushOp = startSpinner(t('menu.pushing2') + remote + '...', [REMOTE], 'git-push');
    gitPushToRemoteAsync(state.cwd, remote, branchName).then(async err => {
      await afterGitOp(err, t('menu.push'), { metadataOnly: true, forceMeta: true }, pushOp);
    });
    return;
  }

  // Remotes context menu actions
  if (actionId.startsWith('remote_')) {
    const targetRemote = ui.contextMenuRemote || '';
    switch (actionId) {
      case 'remote_add':
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.addRemote'),
          message: t('menu.enterRemoteName'),
          defaultValue: 'origin',
          buttons: [{ id: 'ok', label: t('menu.next'), default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'new-remote-name';
        break;
      case 'remote_prune': {
        if (!targetRemote) break;
        const pruneOp = startSpinner(t('menu.pruning'), [REMOTE, REFS]);
        gitRemotePruneAsync(state.cwd, targetRemote).then(async err => { await afterGitOp(err, t('menu.prune'), { metadataOnly: true }, pruneOp); });
        break;
      }
      case 'remote_push_tags': {
        if (!targetRemote) break;
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.pushTags'),
          message: t('menu.pushAllLocalTags', { targetRemote }),
          buttons: [{ id: 'proceed', label: t('menu.pushTags'), default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'push-tags-confirm';
        state.pendingDialogTarget = targetRemote;
        break;
      }
      case 'remote_rename': {
        if (!targetRemote) break;
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.renameRemote'),
          message: t('menu.enterNewName2', { targetRemote }),
          defaultValue: targetRemote,
          buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'rename-remote';
        state.pendingDialogTarget = targetRemote;
        break;
      }
      case 'remote_set_url': {
        if (!targetRemote) break;
        const currentUrl = await gitGetRemoteUrl(state.cwd, targetRemote);
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.changeRemoteUrl'),
          message: t('menu.enterNewUrl', { targetRemote }),
          defaultValue: currentUrl,
          buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'set-remote-url';
        state.pendingDialogTarget = targetRemote;
        break;
      }
      case 'remote_copy_url': {
        if (!targetRemote) break;
        const url = await gitGetRemoteUrl(state.cwd, targetRemote);
        if (url) {
          copyToClipboard(url);
        } else {
          showError(t('menu.noUrlSetRemote') + targetRemote + "'");
        }
        break;
      }
      case 'remote_remove': {
        if (!targetRemote) break;
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.removeRemote'),
          message: t('menu.removeRemoteAllRemoteTrackingBranches', { targetRemote }),
          buttons: [{ id: 'remove', label: t('menu.remove'), default: true, style: 'danger' }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'remove-remote-confirm';
        state.pendingDialogTarget = targetRemote;
        break;
      }
      case 'remote_sort_alpha':
        ui.remoteSortMode = 'alpha';
        render();
        hecaton.menu.show({ items: buildRemotesContextMenuItems(ui.contextMenuRemote) }).catch(() => null);
        break;
      case 'remote_sort_alpha_desc':
        ui.remoteSortMode = 'alpha_desc';
        render();
        hecaton.menu.show({ items: buildRemotesContextMenuItems(ui.contextMenuRemote) }).catch(() => null);
        break;
      case 'remote_sort_recent':
        ui.remoteSortMode = 'recent';
        render();
        hecaton.menu.show({ items: buildRemotesContextMenuItems(ui.contextMenuRemote) }).catch(() => null);
        break;
    }
    return;
  }

  // Worktree context menu actions
  if (actionId.startsWith('worktree_')) {
    const wtPath = ui.contextMenuWorktree || '';
    switch (actionId) {
      case 'worktree_open':
        if (wtPath) await openRepositoryAt(wtPath);
        break;
      case 'worktree_new':
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.newWorktree2'),
          message: t('menu.enterPathNewWorktree'),
          defaultValue: state.cwd ? state.cwd + '-wt' : '',
          buttons: [{ id: 'ok', label: t('menu.next'), default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'new-worktree-path';
        break;
      case 'worktree_remove':
        if (!wtPath) break;
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.removeWorktree'),
          message: t('menu.removeWorktreeForceRemoveDiscardsUncommitted', { wtPath }),
          buttons: [
            { id: 'remove', label: t('menu.remove'), default: true, style: 'danger' },
            { id: 'force', label: t('menu.forceRemove'), style: 'danger' },
            { id: 'cancel', label: t('menu.cancel') },
          ],
        });
        state.pendingDialogAction = 'remove-worktree-confirm';
        state.pendingDialogTarget = wtPath;
        break;
      case 'worktree_prune': {
        const wtPruneOp = startSpinner(t('menu.pruningWorktrees'), [REFS]);
        const err = await gitWorktreePruneAsync(state.cwd);
        await afterGitOp(err, t('menu.worktreePrune'), { metadataOnly: true }, wtPruneOp);
        break;
      }
      case 'worktree_show_in_explorer':
        if (wtPath) {
          showInExplorer(wtPath).then(err => {
            if (err) showError(t('menu.showExplorerFailed') + err);
          });
        }
        break;
      case 'worktree_open_explorer':
        // 워크트리 경로는 파일이 아니라 디렉터리이므로 그대로 연다.
        if (wtPath) perms.openOverlay({ plugin_id: 'dev.hecaton.explorer', params: { path: wtPath } },
          'permission.reason.openTab', 'permission.denied.openTab');
        break;
      case 'worktree_copy_path':
        if (wtPath) copyToClipboard(wtPath);
        break;
    }
    return;
  }

  // Tag context menu actions (history view tag submenu)
  if (actionId.startsWith('tag_push:') || actionId.startsWith('tag_delete:') || actionId.startsWith('tag_delete_remote:')) {
    const tagName = actionId.substring(actionId.indexOf(':') + 1);
    const tagRemote = state.remotes[0] || 'origin';
    if (!tagName) return;
    if (actionId.startsWith('tag_push:')) {
      const tagPushOp = startSpinner(t('menu.pushingTag'), [REMOTE]);
      gitPushTagAsync(state.cwd, tagRemote, tagName).then(async err => { await afterGitOp(err, t('menu.pushTag'), { metadataOnly: true }, tagPushOp); });
      return;
    }
    if (actionId.startsWith('tag_delete_remote:')) {
      hecaton.dialog.show({
        type: 'message',
        title: t('menu.deleteRemoteTag'),
        message: t('menu.deleteTag3', { tagName, tagRemote }),
        buttons: [{ id: 'delete', label: t('menu.delete2'), default: true, style: 'danger' }, { id: 'cancel', label: t('menu.cancel') }],
      });
      state.pendingDialogAction = 'delete-remote-tag-confirm';
      state.pendingDialogTarget = { remote: tagRemote, tag: tagName };
      return;
    }
    hecaton.dialog.show({
      type: 'message',
      title: t('menu.deleteTag'),
      message: t('menu.deleteLocalTag', { tagName }),
      buttons: [{ id: 'delete', label: t('menu.delete2'), default: true, style: 'danger' }, { id: 'cancel', label: t('menu.cancel') }],
    });
    state.pendingDialogAction = 'delete-tag-confirm';
    state.pendingDialogTarget = tagName;
    return;
  }

  // 파일 목록 트리/평면 전환 — 어느 메뉴에서 눌러도 같은 동작.
  if (actionId === 'file_tree_view') {
    setFileTreeView(!ui.fileTreeView);
    render();
    return;
  }

  // Directory context menu actions (tree view)
  if (actionId.startsWith('dir_')) {
    const dirItem = ui.contextMenuFileItem;
    if (!dirItem || dirItem.kind !== 'dir') return;
    const rows = Array.isArray(ui.contextMenuFileItems) && ui.contextMenuFileItems.length > 0
      ? ui.contextMenuFileItems
      : [dirItem];
    const dirs = rows.filter(r => r && r.kind === 'dir');
    if (dirs.length === 0) dirs.push(dirItem);

    switch (actionId) {
      case 'dir_ignore_name':
      case 'dir_ignore_path': {
        const kind = actionId === 'dir_ignore_name' ? 'name' : 'path';
        const patterns = ignoreDirPatterns(dirs, kind);
        editIgnorePatterns(patterns);
        break;
      }
      case 'dir_copy_path': {
        copyToClipboard(dirs.map(d => d.dir).join('\n'));
        break;
      }
      case 'dir_copy_full_path': {
        copyToClipboard(dirs.map(d => joinPath(state.cwd, d.dir)).join('\n'));
        break;
      }
      case 'dir_show_in_explorer': {
        showInExplorer(ui.contextMenuFilePath).then(err => {
          if (err) showError(t('menu.showExplorerFailed') + err);
        });
        break;
      }
      case 'dir_open_explorer': {
        perms.openOverlay({ plugin_id: 'dev.hecaton.explorer', params: { path: ui.contextMenuFilePath } },
          'permission.reason.openTab', 'permission.denied.openTab');
        break;
      }
    }
    return;
  }

  // File context menu actions
  if (actionId.startsWith('file_')) {
    const menuItem = ui.contextMenuFileItem;
    const fullPath = ui.contextMenuFilePath;
    const rows = Array.isArray(ui.contextMenuFileItems) && ui.contextMenuFileItems.length > 0
      ? ui.contextMenuFileItems
      : (menuItem ? [menuItem] : []);
    // 폴더 메뉴에서 넘어온 file_* 은 폴더가 대상이다 — 그 아래 파일 전부로 펼쳐야
    // 아래 처리부가 예전 그대로 돌아간다.
    const fileItems = expandFileTargets(rows);
    // 파일 하나를 전제로 하는 항목(blame/history/외부 diff)은 폴더에서는 메뉴에 없다.
    // 그래도 첫 파일을 대표로 세워 두면 잘못된 파일에 대고 도는 길이 열리므로, 폴더가
    // 대상일 때는 여러 파일을 다루는 항목만 통과시킨다.
    const fileItem = menuItem && menuItem.kind === 'dir' ? null : menuItem;
    if (!menuItem) return;
    if (!fileItem && fileItems.length === 0) return;
    if (!fileItem && !DIR_SAFE_FILE_ACTIONS.has(actionId)) return;
    if (fileItem && !fileItem.file) return;

    switch (actionId) {
      case 'file_open': {
        const err = await openExternal(fullPath);
        if (err) showError(t('menu.openFailed') + err);
        break;
      }
      case 'file_external_diff_head': {
        const raw = await gitFilePatch(state.cwd, { ...fileItem, type: 'unstaged' });
        if (raw) {
          copyToClipboard(raw);
          showToast(t('menu.patchCopiedClipboard'));
        } else {
          showError(t('menu.noDiffWithHead'));
        }
        break;
      }
      case 'file_external_diff_index': {
        const raw = await gitFilePatch(state.cwd, { ...fileItem, type: 'staged' });
        if (raw) {
          copyToClipboard(raw);
          showToast(t('menu.indexDiffCopiedClipboard'));
        } else {
          showError(t('menu.noDiffWithIndex'));
        }
        break;
      }
      case 'file_show_in_explorer': {
        showInExplorer(fullPath).then(err => {
          if (err) showError(t('menu.showExplorerFailed') + err);
        });
        break;
      }
      case 'file_blame': {
        const raw = await gitBlameFile(state.cwd, fileItem.file);
        if (raw) {
          copyToClipboard(raw);
          showToast(t('menu.blameCopiedClipboard'));
        } else {
          showError(t('menu.blameNotAvailableThisFile'));
        }
        break;
      }
      case 'file_history': {
        const raw = await gitFileHistory(state.cwd, fileItem.file);
        if (raw) {
          copyToClipboard(raw);
          showToast(t('menu.historyCopiedClipboard'));
        } else {
          showError(t('menu.noHistoryThisFile'));
        }
        break;
      }
      case 'file_stage':
        if (fileItems.length > 0) {
          const files = fileItems.filter(item => item && item.type !== 'staged').map(item => item.file);
          if (files.length > 0) {
            // 파일 목록 헤더의 Stage 버튼과 같은 일이다 — 그 버튼을 눌린 채로 둔다.
            const stageOp = startSpinner(t('menu.staging'), [INDEX], 'stageSelected');
            const stageFlow = require('./stage-targets');
            const fallback = files.length === 1 ? t('git.couldNotStage') + files[0]
              : t('git.couldNotStagePrefix') + files.length + t('git.selectedFilesSuffix');
            const { err, expandedDirs, touched } = await stageFlow.stageTargets(state.cwd, files, fallback);
            if (err) {
              stopSpinner(stageOp);
              showError(err);
              render();
            } else {
              stopSpinner(stageOp);
              applyStageToState(files);
              refreshTouchedInBackground(touched, expandedDirs);
              stageFlow.catchUpExpanded(state.cwd, expandedDirs, late => refreshTouchedInBackground(late));
            }
          }
        }
        break;
      case 'file_unstage':
        if (fileItems.length > 0) {
          const files = fileItems.filter(item => item && item.type === 'staged').map(item => item.file);
          if (files.length > 0) {
            const unstageOp = startSpinner(t('menu.unstaging'), [INDEX], 'unstageSelected');
            const err = await gitUnstageMultiple(state.cwd, files);
            if (err) {
              stopSpinner(unstageOp);
              showError(err);
              render();
            } else {
              stopSpinner(unstageOp);
              applyUnstageToState(files);
              refreshTouchedInBackground(files);
            }
          }
        }
        break;
      case 'file_discard': {
        const count = fileItems.length;
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.discardChanges2'),
          message: t('menu.discardChangesFileSThisCannot', { count }),
          buttons: [
            { id: 'discard', label: t('menu.discard'), default: true, style: 'danger' },
            { id: 'cancel', label: t('menu.cancel') },
          ],
        });
        state.pendingDialogAction = 'discard-confirm';
        state.pendingDiscardFiles = [...fileItems];
        break;
      }
      case 'file_remove_keep':
      case 'file_remove_delete': {
        const keepLocal = actionId === 'file_remove_keep';
        const removeTargets = fileItems.filter(item => item && item.type !== 'untracked');
        if (removeTargets.length === 0) {
          showError(t('menu.noTrackedFileRemove'));
          break;
        }
        const count = removeTargets.length;
        hecaton.dialog.show({
          type: 'message',
          title: keepLocal ? t('menu.removeFromVersionControl') : t('menu.deleteFromVersionControl'),
          message: keepLocal
            ? t('menu.stopTrackingConfirm', { count })
            : t('menu.deleteAndUntrackConfirm', { count }),
          buttons: [
            { id: 'remove', label: keepLocal ? t('menu.remove') : t('menu.delete2'), default: true, style: 'danger' },
            { id: 'cancel', label: t('menu.cancel') },
          ],
        });
        state.pendingDialogAction = 'remove-from-repo-confirm';
        state.pendingRemoveFiles = removeTargets.map(item => item.file);
        state.pendingRemoveKeepLocal = keepLocal;
        break;
      }
      case 'file_accept_ours': {
        const oursOp = startSpinner(t('menu.acceptingOurs'), [INDEX, WORKTREE]);
        (async () => {
          const files = fileItems.filter(item => item && item.status === 'U').map(item => item.file);
          for (const f of files) {
            const err = await gitCheckoutOurs(state.cwd, f);
            if (err) { stopSpinner(oursOp); showError(err); render(); return; }
            const stageErr = await gitStageAsync(state.cwd, f);
            if (stageErr) { stopSpinner(oursOp); showError(stageErr); render(); return; }
          }
          await afterGitOp(null, t('menu.acceptOurs'), {}, oursOp);
        })();
        break;
      }
      case 'file_accept_theirs': {
        const theirsOp = startSpinner(t('menu.acceptingTheirs'), [INDEX, WORKTREE]);
        (async () => {
          const files = fileItems.filter(item => item && item.status === 'U').map(item => item.file);
          for (const f of files) {
            const err = await gitCheckoutTheirs(state.cwd, f);
            if (err) { stopSpinner(theirsOp); showError(err); render(); return; }
            const stageErr = await gitStageAsync(state.cwd, f);
            if (stageErr) { stopSpinner(theirsOp); showError(stageErr); render(); return; }
          }
          await afterGitOp(null, t('menu.acceptTheirs'), {}, theirsOp);
        })();
        break;
      }
      case 'file_stage_all': {
        const allFiles = [...state.unstaged.map(f => f.file), ...state.untracked.map(f => f.file)];
        if (allFiles.length === 0) break;
        const stageAllOp = startSpinner(t('menu.stagingAll'), [INDEX], 'stageAll');
        const stageAllPaths = require('./refresh').stageAllPaths();
        const stageFlow = require('./stage-targets');
        let err = null, expandedDirs = [], touched = null;
        if (stageAllPaths) ({ err, expandedDirs, touched } = await stageFlow.stageTargets(state.cwd, stageAllPaths, t('git.couldNotStageAllFiles')));
        else err = await gitStageAll(state.cwd);
        if (err) {
          stopSpinner(stageAllOp);
          showError(err);
          render();
        } else {
          stopSpinner(stageAllOp);
          applyStageToState(allFiles);
          // 경로를 모르고 git 이 직접 찾은 경우(touched 없음)는 전체를 다시 읽는다.
          if (touched) refreshTouchedInBackground(touched, expandedDirs);
          else refreshInBackground({ statusOnly: true });
          stageFlow.catchUpExpanded(state.cwd, expandedDirs, late => refreshTouchedInBackground(late));
        }
        break;
      }
      case 'file_ignore_name':
      case 'file_ignore_ext':
      case 'file_ignore_path': {
        const kind = actionId.substring('file_ignore_'.length);
        const patterns = ignorePatternsFor(fileItems, kind);
        if (kind === 'ext' && patterns.length === 0) {
          showError(t('menu.noExtensionIgnore'));
          break;
        }
        editIgnorePatterns(patterns);
        break;
      }
      case 'file_stash_one': {
        const stashOneOp = startSpinner(t('menu.stashing'), STASH_SCOPES);
        const files = fileItems.filter(item => item && item.file).map(item => item.file);
        let err;
        if (files.length === 1) {
          err = await gitStashFile(state.cwd, files[0]);
        } else if (files.length > 1) {
          err = await gitStashFiles(state.cwd, files);
        } else {
          err = t('menu.noFilesSelected');
        }
        await afterGitOp(err, t('menu.stashFile'), {}, stashOneOp);
        break;
      }
      case 'file_save_patch': {
        const patches = [];
        for (const item of fileItems) {
          if (!item) continue;
          const patch = await gitFilePatch(state.cwd, item);
          if (patch) patches.push(patch);
        }
        if (patches.length > 0) {
          copyToClipboard(patches.join('\n\n'));
          showToast(t('menu.patchCopiedClipboard'));
        } else {
          showError(t('menu.noPatchThisFile'));
        }
        break;
      }
      case 'file_copy_path': {
        const paths = fileItems
          .filter(Boolean)
          .map((item) => item.file.replace(/\\/g, '/'));
        copyToClipboard(paths.join('\n'));
        break;
      }
      case 'file_copy_full_path': {
        const paths = fileItems
          .filter(Boolean)
          .map((item) => joinPath(state.cwd, item.file));
        copyToClipboard(paths.join('\n'));
        break;
      }
      case 'file_open_explorer': {
        const dir = fullPath.substring(0, fullPath.replace(/\\/g, '/').lastIndexOf('/')) || state.cwd;
        perms.openOverlay({ plugin_id: 'dev.hecaton.explorer', params: { path: dir } },
          'permission.reason.openTab', 'permission.denied.openTab');
        break;
      }
    }
    return;
  }

  // Remote branch context menu actions
  if (actionId.startsWith('remotebranch_')) {
    const remoteBranchName = ui.contextMenuRemoteBranch;
    if (!remoteBranchName) return;
    const slashIdx = remoteBranchName.indexOf('/');
    const localName = slashIdx >= 0 ? remoteBranchName.substring(slashIdx + 1) : remoteBranchName;

    switch (actionId) {
      case 'remotebranch_checkout_local': {
        const rbCoOp = startSpinner(t('menu.checkingOut'), CHECKOUT_SCOPES);
        gitCheckoutRefAsync(state.cwd, localName).then(async err => { await afterGitOp(err, t('menu.checkout'), {}, rbCoOp); });
        break;
      }
      case 'remotebranch_checkout_tracking': {
        const trackCoOp = startSpinner(t('menu.checkingOut'), CHECKOUT_SCOPES);
        await runCreateBranch(localName, remoteBranchName, t('menu.checkout'), trackCoOp);
        break;
      }
      case 'remotebranch_new_branch':
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.newBranch2'),
          message: t('menu.enterBranchName'),
          defaultValue: localName,
          buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'new-branch';
        state.pendingDialogTarget = remoteBranchName;
        break;
      case 'remotebranch_delete_remote': {
        const remoteName = slashIdx >= 0 ? remoteBranchName.substring(0, slashIdx) : (state.remotes[0] || 'origin');
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.deleteRemoteBranch'),
          message: t('menu.deleteRemoteThisPushesDeletionLocal', { remoteBranchName, remoteName }),
          buttons: [{ id: 'delete', label: t('menu.deleteRemote'), default: true, style: 'danger' }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'delete-remote-branch-confirm';
        state.pendingDialogTarget = { remote: remoteName, branch: localName };
        break;
      }
      case 'remotebranch_filter':
        toggleFilteredRef(remoteRefKey(remoteBranchName));
        applyRefFilterChange();
        break;
      case 'remotebranch_hide':
        toggleHiddenRef(remoteRefKey(remoteBranchName));
        applyRefFilterChange();
        break;
      case 'remotebranch_clear_filters':
        clearFilteredRefs();
        applyRefFilterChange();
        break;
      case 'remotebranch_show_all':
        clearHiddenRefs();
        applyRefFilterChange();
        break;
      case 'remotebranch_copy_name':
        copyToClipboard(remoteBranchName);
        break;
    }
    return;
  }

  // Branch context menu actions
  if (actionId.startsWith('branch_')) {
    const branchName = ui.contextMenuBranch;
    if (!branchName) return;
    const branch = state.branches.find(b => b.name === branchName);
    const upstream = branch ? branch.upstream : '';
    const remote = upstream ? upstream.split('/')[0] : (state.remotes[0] || 'origin');

    if (actionId.startsWith('branch_track:')) {
      const remoteBranch = actionId.substring('branch_track:'.length);
      const upstreamOp = startSpinner(t('menu.settingUpstream'), [CONFIG]);
      const err = await gitSetUpstream(state.cwd, branchName, remoteBranch);
      await afterGitOp(err, t('menu.setUpstream'), {}, upstreamOp);
      return;
    }

    // 리모트가 많은 저장소의 Tracking — 서브메뉴 대신 페이지로 나눈 별도 메뉴로 연다.
    if (actionId === 'branch_tracking_open' || actionId.startsWith('branch_tracking_page:')) {
      const page = actionId === 'branch_tracking_open'
        ? 0
        : parseInt(actionId.substring('branch_tracking_page:'.length), 10) || 0;
      hecaton.menu.show({ items: buildBranchTrackingMenuItems(branchName, page) }).catch(() => null);
      return;
    }

    switch (actionId) {
      case 'branch_checkout': {
        const brCoOp = startSpinner(t('menu.checkingOut'), CHECKOUT_SCOPES);
        gitCheckoutRefAsync(state.cwd, branchName).then(async err => { await afterGitOp(err, t('menu.checkout'), {}, brCoOp); });
        break;
      }
      case 'branch_ff': {
        // 현재 브랜치면 워킹트리까지 옮기고, 아니면 refspec fetch 로 ref 만 옮긴다 —
        // 어느 쪽이든 리모트를 거치므로 REMOTE 도 함께 붙잡는다.
        const ffOp = startSpinner(t('menu.fastForwarding'), PULL_SCOPES);
        // 현재 브랜치는 merge --ff-only로 작업 트리까지 함께 옮긴다. 다른 브랜치는
        // 체크아웃돼 있지 않으므로 refspec fetch로 ref만 옮긴다 — merge를 쓰면 엉뚱하게
        // HEAD가 갱신된다.
        const ffPromise = branch && branch.isCurrent
          ? gitMergeFastForwardAsync(state.cwd, upstream)
          : gitFetchIntoBranchAsync(state.cwd, remote, splitUpstreamRef(upstream, state.remotes).branch, branchName);
        ffPromise.then(async err => { await afterGitOp(err, t('menu.fastForward'), fastForwardRefresh(err), ffOp); });
        break;
      }
      case 'branch_pull':
        // 체크아웃하지 않은 브랜치면 pull이 HEAD로 들어가 버린다 — 대신할 명령을 고르게 한다.
        if (!branch || !branch.isCurrent) { showPullOtherBranchDialog(branchName, upstream, false); break; }
        const brPullOp = startSpinner(t('menu.pulling'), PULL_SCOPES);
        gitPullFromRemoteAsync(state.cwd, remote, branchName).then(async err => { await afterGitOp(err, t('menu.pull'), {}, brPullOp); });
        break;
      case 'branch_pull_rebase':
        if (!branch || !branch.isCurrent) { showPullOtherBranchDialog(branchName, upstream, true); break; }
        const brPullRebaseOp = startSpinner(t('menu.pullingWithRebase'), PULL_SCOPES);
        gitPullRebaseAsync(state.cwd, remote, branchName).then(async err => {
          if (err && isRebaseConflictError(err)) {
            await refreshAsync();
            stopSpinner(brPullRebaseOp);
            if (state.rightView === 'log') refreshLog();
            if (state.rightView !== 'diff') {
              state.rightView = 'diff';
              updateDiff();
            }
            render();
            return;
          }
          await afterGitOp(err, t('menu.pullRebase'), {}, brPullRebaseOp);
        });
        break;
      case 'branch_force_push':
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.forcePush'),
          message: t('menu.forcePushUsesForceWithLease', { branchName, remote }),
          buttons: [{ id: 'force_push', label: t('menu.forcePush'), default: true, style: 'danger' }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'force-push-confirm';
        state.pendingDialogTarget = { remote, branch: branchName };
        break;
      case 'branch_delete_remote': {
        if (!upstream) break;
        const remoteBranchPart = upstream.substring(remote.length + 1);
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.deleteRemoteBranch'),
          message: t('menu.deleteRemoteThisPushesDeletionLocal2', { upstream, remote, branchName }),
          buttons: [{ id: 'delete', label: t('menu.deleteRemote'), default: true, style: 'danger' }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'delete-remote-branch-confirm';
        state.pendingDialogTarget = { remote, branch: remoteBranchPart };
        break;
      }
      case 'branch_push': {
        const branchPushOp = startSpinner(t('menu.pushing'), [REMOTE]);
        gitPushToRemoteAsync(state.cwd, remote, branchName).then(async err => { await afterGitOp(err, t('menu.push'), { metadataOnly: true, forceMeta: true }, branchPushOp); });
        break;
      }
      case 'branch_push_pr': {
        const prPushOp = startSpinner(t('menu.pushing'), [REMOTE]);
        gitPushToRemoteAsync(state.cwd, remote, branchName).then(async err => {
          if (err) { await afterGitOp(err, t('menu.push'), { metadataOnly: true, forceMeta: true }, prPushOp); return; }
          const remoteUrl = await gitGetRemoteUrl(state.cwd, remote);
          const prUrl = buildPullRequestUrl(remoteUrl, branchName);
          if (prUrl) await openExternal(prUrl);
          await afterGitOp(null, t('menu.push'), { metadataOnly: true, forceMeta: true }, prPushOp);
        });
        break;
      }
      case 'branch_new_branch':
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.newBranch2'),
          message: t('menu.enterBranchName'),
          defaultValue: '',
          buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'new-branch';
        state.pendingDialogTarget = branchName;
        break;
      case 'branch_new_tag':
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.newTag2'),
          message: t('menu.enterTagName'),
          defaultValue: '',
          buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'new-tag';
        state.pendingDialogTarget = branchName;
        break;
      case 'branch_rename':
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.renameBranch'),
          message: t('menu.enterNewName'),
          defaultValue: branchName,
          buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'rename-branch';
        state.pendingDialogTarget = branchName;
        break;
      case 'branch_delete':
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.deleteBranch'),
          message: t('menu.deleteBranch3', { branchName }),
          buttons: [{ id: 'delete', label: t('menu.delete2'), default: true, style: 'danger' }, { id: 'force', label: t('menu.forceDelete'), style: 'danger' }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'delete-branch';
        state.pendingDialogTarget = branchName;
        break;
      case 'branch_untrack': {
        // 시작 표시 없이 afterGitOp 만 부르면, 끝낼 작업이 없어 겹쳐 돌던 다른 작업을
        // 대신 끝내게 된다(예전에는 스피너 참조만 하나 깎여 티가 나지 않았다).
        const untrackOp = startSpinner(t('menu.unsettingUpstream'), [CONFIG]);
        const err = await gitUnsetUpstream(state.cwd, branchName);
        await afterGitOp(err, t('menu.unsetUpstream2'), {}, untrackOp);
        break;
      }
      case 'branch_pin':
        // 핀은 순수 UI 상태다 — git 호출 없이 토글하고 render()로 다시 그리며 저장까지 맡긴다.
        togglePinnedBranch(branchName);
        render();
        break;
      case 'branch_filter':
        toggleFilteredRef(localRefKey(branchName));
        applyRefFilterChange();
        break;
      case 'branch_hide':
        toggleHiddenRef(localRefKey(branchName));
        applyRefFilterChange();
        break;
      case 'branch_clear_filters':
        clearFilteredRefs();
        applyRefFilterChange();
        break;
      case 'branch_show_all':
        clearHiddenRefs();
        applyRefFilterChange();
        break;
      case 'branch_copy_name':
        copyToClipboard(branchName);
        break;
      case 'branch_rebase_onto': {
        const brRebaseOp = startSpinner(t('menu.checkingRebase'), CHECKOUT_SCOPES);
        // 옮길 커밋이 없으면(대상이 이미 조상) git 은 조용히 끝난다 — 먼저 안내한다.
        if (await gitIsRebaseNoop(state.cwd, branchName)) {
          stopSpinner(brRebaseOp);
          showRebaseNoopDialog(branchName);
          break;
        }
        // Pre-check for conflicts
        const conflictCheck = await gitCheckRebaseConflicts(state.cwd, branchName);
        if (conflictCheck.willConflict) {
          stopSpinner(brRebaseOp);
          const fileList = conflictCheck.files.length > 0
            ? t('menu.conflictingFiles') + conflictCheck.files.slice(0, 10).join('\n')
            : '';
          state.pendingRebaseRef = branchName;
          hecaton.dialog.show({
            type: 'message',
            title: t('menu.rebase'),
            message: t('menu.rebaseWillCauseConflictsDoYou', { fileList }),
            buttons: [
              { id: 'rebase_proceed', label: t('menu.rebase'), default: true },
              { id: 'cancel', label: t('menu.cancel') },
            ],
          });
          render();
          break;
        }
        updateSpinner(t('menu.rebasing'), brRebaseOp);
        gitRebaseAsync(state.cwd, branchName).then(async err => {
          await refreshAsync();
          stopSpinner(brRebaseOp);
          if (state.rightView === 'log') refreshLog();
          if (err && isRebaseConflictError(err)) {
            if (state.rightView !== 'diff') {
              state.rightView = 'diff';
              updateDiff();
            }
            render();
          } else if (err) {
            showError(err);
          } else {
            render();
          }
        });
        break;
      }
      case 'branch_merge_into': {
        const brMergeOp = startSpinner(t('menu.merging'), CHECKOUT_SCOPES);
        gitMergeAsync(state.cwd, branchName).then(async err => {
          await afterGitOp(err, 'Merge', {}, brMergeOp);
        });
        break;
      }
    }
    return;
  }

  // Stash context menu actions
  if (actionId.startsWith('stash_')) {
    const ref = ui.contextMenuStashRef;
    if (!ref) return;
    const stashEntry = state.stashes.find(s => s.ref === ref);
    const stashHash = stashEntry ? stashEntry.hash : '';
    const stashMessage = stashEntry ? stashEntry.message : '';
    switch (actionId) {
      case 'stash_apply': {
        const displayRef = ref + (stashMessage ? '  ' + stashMessage : '');
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.applyStash'),
          message: t('menu.applyChangesStashYourWorkingDirectory', { displayRef }),
          checkboxes: [{ id: 'delete_after', label: t('menu.deleteStashAfterApplyingStashWill'), checked: false }],
          buttons: [
            { id: 'apply', label: t('menu.apply'), default: true },
            { id: 'cancel', label: t('menu.cancel') },
          ],
        });
        state.pendingDialogAction = 'stash-apply-confirm';
        state.pendingDialogTarget = ref;
        break;
      }
      case 'stash_drop': {
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.deleteStash'),
          message: t('menu.deleteStashConfirm', { target: ref + (stashMessage ? ' (' + stashMessage + ')' : '') }),
          buttons: [
            { id: 'drop', label: t('menu.delete2'), default: true, style: 'danger' },
            { id: 'cancel', label: t('menu.cancel') },
          ],
        });
        state.pendingDialogAction = 'stash-drop-confirm';
        state.pendingDialogTarget = ref;
        break;
      }
      case 'stash_rename':
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.renameStash'),
          message: t('menu.enterNewNameStash'),
          defaultValue: stashMessage,
          buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'rename-stash';
        state.pendingDialogTarget = ref;
        break;
      case 'stash_compare': {
        // stash를 선택하고 로그 뷰로 이동하여 diff 표시
        ui.leftPanelActiveBranch = 'stash:' + (stashEntry ? stashEntry.shortHash : '');
        state.rightView = 'log';
        refreshLog();
        // stash 커밋 찾기
        const targetHash = stashEntry ? stashEntry.shortHash : '';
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
        render();
        break;
      }
      case 'stash_copy_sha':
        if (stashHash) copyToClipboard(stashHash);
        break;
      case 'stash_copy_info': {
        if (stashHash) {
          const raw = await gitCommitInfo(state.cwd, stashHash);
          if (raw) {
            copyToClipboard(raw);
          } else {
            copyToClipboard(stashHash + ' ' + stashMessage);
          }
        }
        break;
      }
    }
    return;
  }

  // 브랜치가 많은 저장소의 체크아웃 목록 — 서브메뉴 대신 페이지로 나눈 별도 메뉴로 연다.
  // 선택한 커밋과 무관하므로 logItem 확인보다 앞에 둔다.
  if (actionId === 'history_branch_open' || actionId.startsWith('history_branch_page:')) {
    const page = actionId === 'history_branch_open'
      ? 0
      : parseInt(actionId.substring('history_branch_page:'.length), 10) || 0;
    hecaton.menu.show({ items: buildHistoryBranchMenuItems(page) }).catch(() => null);
    return;
  }

  const logItem = selectedLogRef();
  if (!logItem) return;

  const hash = logItem.hash || logItem.ref;

  // Branch checkout from submenu
  if (actionId.startsWith('checkout_branch:')) {
    const branchName = actionId.substring('checkout_branch:'.length);
    // 진행 표시 없이 afterGitOp 만 부르면 끝낼 작업이 없어 다른 작업을 대신 끝낸다.
    const coOp = startSpinner(t('menu.checkingOut'), CHECKOUT_SCOPES);
    const err = await gitCheckoutRef(state.cwd, branchName);
    await afterGitOp(err, t('menu.checkout'), {}, coOp);
    return;
  }

  switch (actionId) {
    case 'new_branch':
      hecaton.dialog.show({
        type: 'input',
        title: t('menu.newBranch2'),
        message: t('menu.enterBranchName'),
        defaultValue: '',
        buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
      });
      state.pendingDialogAction = 'new-branch';
      state.pendingDialogTarget = hash;
      break;
    case 'new_tag':
      hecaton.dialog.show({
        type: 'input',
        title: t('menu.newTag2'),
        message: t('menu.enterTagName'),
        defaultValue: '',
        buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
      });
      state.pendingDialogAction = 'new-tag';
      state.pendingDialogTarget = hash;
      break;
    case 'merge': {
      const mergeOp = startSpinner(t('menu.merging'), CHECKOUT_SCOPES);
      gitMergeAsync(state.cwd, hash).then(async err => { await afterGitOp(err, 'Merge', {}, mergeOp); });
      break;
    }
    case 'rebase': {
      const rebaseOp = startSpinner(t('menu.checkingRebase'), CHECKOUT_SCOPES);
      // 옮길 커밋이 없으면(대상이 이미 조상) git 은 조용히 끝난다 — 먼저 안내한다.
      if (await gitIsRebaseNoop(state.cwd, hash)) {
        stopSpinner(rebaseOp);
        showRebaseNoopDialog(hash);
        break;
      }
      if (state.staged.length > 0 || state.unstaged.length > 0) {
        stopSpinner(rebaseOp);
        state.pendingRebaseRef = hash;
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.rebase'),
          message: t('menu.youHaveUncommittedLocalChangesWould'),
          buttons: [
            { id: 'stash_rebase', label: t('menu.stashRebase'), default: true },
            { id: 'cancel', label: t('menu.cancel') },
          ],
        });
      } else {
        // Pre-check for conflicts
        const conflictCheck = await gitCheckRebaseConflicts(state.cwd, hash);
        if (conflictCheck.willConflict) {
          stopSpinner(rebaseOp);
          const fileList = conflictCheck.files.length > 0
            ? t('menu.conflictingFiles') + conflictCheck.files.slice(0, 10).join('\n')
            : '';
          state.pendingRebaseRef = hash;
          hecaton.dialog.show({
            type: 'message',
            title: t('menu.rebase'),
            message: t('menu.rebaseWillCauseConflictsDoYou', { fileList }),
            buttons: [
              { id: 'rebase_proceed', label: t('menu.rebase'), default: true },
              { id: 'cancel', label: t('menu.cancel') },
            ],
          });
          render();
          break;
        }
        updateSpinner(t('menu.rebasing'), rebaseOp);
        gitRebaseAsync(state.cwd, hash).then(async err => {
          await refreshAsync();
          stopSpinner(rebaseOp);
          if (state.rightView === 'log') refreshLog();
          if (err && isStaleRebaseError(err)) {
            state.pendingRebaseRef = hash;
            hecaton.dialog.show({
              type: 'message',
              title: t('menu.rebase'),
              message: t('menu.staleRebaseStateWasFoundAbort'),
              buttons: [
                { id: 'abort_retry_rebase', label: t('menu.abortRetry'), default: true },
                { id: 'cancel', label: t('menu.cancel') },
              ],
            });
          } else if (err && isRebaseConflictError(err)) {
            if (state.rightView !== 'diff') {
              state.rightView = 'diff';
              updateDiff();
            }
            render();
          } else if (err) {
            showError(err);
          } else {
            render();
          }
        });
      }
      break;
    }
    case 'reset': {
      hecaton.dialog.show({
        type: 'message',
        title: 'Reset',
        message: t('menu.resetSoftKeepChangesStagedMixed', { value: (state.branch || 'HEAD'), substring: hash.substring(0, 8) }),
        buttons: [
          { id: 'reset_soft', label: t('menu.soft') },
          { id: 'reset_mixed', label: t('menu.mixed'), default: true },
          { id: 'reset_hard', label: t('menu.hard'), style: 'danger' },
          { id: 'cancel', label: t('menu.cancel') },
        ],
      });
      state.pendingDialogAction = 'reset-confirm';
      state.pendingDialogTarget = hash;
      break;
    }
    case 'checkout': {
      hecaton.dialog.show({
        type: 'message',
        title: t('menu.checkoutCommit2'),
        message: t('menu.checkoutThisWillPutYouDetached', { substring: hash.substring(0, 8) }),
        buttons: [
          { id: 'checkout', label: t('menu.checkout'), default: true },
          { id: 'cancel', label: t('menu.cancel') },
        ],
      });
      state.pendingDialogAction = 'checkout-commit-confirm';
      state.pendingDialogTarget = hash;
      break;
    }
    case 'cherry_pick': {
      hecaton.dialog.show({
        type: 'message',
        title: t('menu.cherryPickCommit2'),
        message: t('menu.cherryPickIntoChooseHowApply', { substring: hash.substring(0, 8), value: (state.branch || 'HEAD') }),
        buttons: [
          { id: 'cherry_pick_commit', label: t('menu.cherryPickCommit3'), default: true },
          { id: 'cherry_pick_stage', label: t('menu.stageOnly') },
          { id: 'cancel', label: t('menu.cancel') },
        ],
      });
      state.pendingDialogAction = 'cherry-pick-confirm';
      state.pendingDialogTarget = hash;
      break;
    }
    case 'revert': {
      const revertOp = startSpinner(t('menu.reverting'), CHECKOUT_SCOPES);
      gitRevertAsync(state.cwd, hash).then(async err => { await afterGitOp(err, 'Revert', {}, revertOp); });
      break;
    }
    case 'amend_commit': {
      const headHash = (await gitExec(['rev-parse', 'HEAD'], state.cwd)).trim();
      const fullHash = (await gitExec(['rev-parse', hash], state.cwd)).trim();
      if (!headHash || headHash !== fullHash) {
        showError(t('menu.onlyLastCommitHeadCanAmended'));
        break;
      }
      const message = await gitCommitMessage(state.cwd, 'HEAD');
      state.rightView = 'diff';
      state.mode = 'commit';
      state.commitAmend = true;
      state.commitMsg = message;
      state.commitCursor = message.length;  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
      updateDiff();
      render();
      break;
    }
    case 'reword_commit': {
      const message = await gitCommitMessage(state.cwd, hash);
      hecaton.dialog.show({
        type: 'input',
        title: t('menu.editCommitMessage'),
        message: t('menu.editMessage2', { substring: hash.substring(0, 8) }),
        defaultValue: message,
        buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
      });
      state.pendingDialogAction = 'reword-commit';
      state.pendingDialogTarget = hash;
      break;
    }
    case 'squash_commit':
    case 'fixup_commit': {
      if (hasLocalChanges()) {
        showError(t('menu.cannotRewriteHistoryWithUncommittedChanges'));
        break;
      }
      const isFixup = actionId === 'fixup_commit';
      hecaton.dialog.show({
        type: 'message',
        title: isFixup ? 'Fixup' : 'Squash',
        message: (isFixup ? 'Fixup ' : 'Squash ') + hash.substring(0, 8) + t('menu.intoItsParent')
          + (isFixup ? t('menu.commitMessageWillDiscarded') : t('menu.commitMessagesWillCombined')),
        buttons: [
          { id: 'proceed', label: isFixup ? 'Fixup' : 'Squash', default: true },
          { id: 'cancel', label: t('menu.cancel') },
        ],
      });
      state.pendingDialogAction = isFixup ? 'fixup-commit' : 'squash-commit';
      state.pendingDialogTarget = hash;
      break;
    }
    case 'edit_commit': {
      if (hasLocalChanges()) {
        showError(t('menu.cannotRewriteHistoryWithUncommittedChanges'));
        break;
      }
      hecaton.dialog.show({
        type: 'message',
        title: t('menu.editCommit'),
        message: t('menu.rebaseWillStopAtSoYou', { substring: hash.substring(0, 8) }),
        buttons: [
          { id: 'proceed', label: t('menu.start'), default: true },
          { id: 'cancel', label: t('menu.cancel') },
        ],
      });
      state.pendingDialogAction = 'edit-commit';
      state.pendingDialogTarget = hash;
      break;
    }
    case 'drop_commit': {
      if (hasLocalChanges()) {
        showError(t('menu.cannotRewriteHistoryWithUncommittedChanges'));
        break;
      }
      hecaton.dialog.show({
        type: 'message',
        title: t('menu.dropCommit2'),
        message: 'Drop ' + hash.substring(0, 8) + (logItem.subject ? ' (' + logItem.subject + ')' : '') + t('menu.fromHistoryDescendantCommitsWillRebased'),
        buttons: [
          { id: 'drop', label: 'Drop', default: true, style: 'danger' },
          { id: 'cancel', label: t('menu.cancel') },
        ],
      });
      state.pendingDialogAction = 'drop-commit';
      state.pendingDialogTarget = hash;
      break;
    }
    case 'save_patch': {
      const patch = await gitFormatPatch(state.cwd, hash);
      if (patch) {
        copyToClipboard(patch);
        showToast(t('menu.patchCopiedClipboard'));
      } else {
        showError(t('menu.failedGeneratePatch'));
      }
      break;
    }
    case 'copy_sha':
      copyToClipboard(hash);
      break;
    case 'copy_info': {
      const raw = await gitCommitInfo(state.cwd, hash);
      if (raw) {
        copyToClipboard(raw);
      } else {
        copyToClipboard(hash + ' ' + (logItem.subject || ''));
      }
      break;
    }
  }
}

// ── 확인창이 실제로 실행할 동작 ──
// 다이얼로그를 열 때 통과한 판정을 확인 버튼 시점에 한 번 더 보기 위한 대응표다.
// 여는 쪽(handleContextMenuAction 의 guardAction)과 같은 id 를 가리켜야 두 검사가
// 같은 규칙을 본다. 여기 없는 pending 은 재검사 없이 지나간다 — 새 확인창을 만들면
// 함께 등록해야 그 사이 시작된 작업과 겹치지 않는다.
const DIALOG_ACTION_IDS = {
  'ignore-patterns': 'file_ignore_path',
  'delete-remote-branches': 'branch_network_batch',
  'delete-branches': 'branch_delete',
  'unlock-index-confirm': 'unlockIndex',
  'delete-branch': 'branch_delete',
  'delete-remote-branch-confirm': 'branch_delete_remote',
  'delete-tag-confirm': 'tag_delete:',
  'delete-remote-tag-confirm': 'tag_delete_remote:',
  'discard-confirm': 'file_discard',
  'discard-all-confirm': 'tab_discard_all',
  'clean-confirm': 'tab_clean',
  'remove-from-repo-confirm': 'file_remove_keep',
  'checkout-commit-confirm': 'checkout',
  'cherry-pick-confirm': 'cherry_pick',
  'reset-confirm': 'reset',
  'reword-commit': 'reword_commit',
  'edit-commit': 'edit_commit',
  'drop-commit': 'drop_commit',
  'squash-commit': 'squash_commit',
  'fixup-commit': 'fixup_commit',
  'force-push-confirm': 'branch_force_push',
  'push-name-mismatch': 'git-push',
  'push-tags-confirm': 'remote_push_tags',
  'stash-apply-confirm': 'stash_apply',
  'stash-drop-confirm': 'stash_drop',
  'rename-stash': 'stash_rename',
  'rename-branch': 'branch_rename',
  'rename-remote': 'remote_rename',
  'set-remote-url': 'remote_set_url',
  'remove-remote-confirm': 'remote_remove',
  'new-remote-name': 'remote_add',
  'new-remote-url': 'remote_add',
  'new-branch': 'new_branch',
  'new-tag': 'new_tag',
  'new-tag-message': 'new_tag',
  'new-worktree-branch': 'worktree_new',
  'new-worktree-path': 'worktree_new',
  'remove-worktree-confirm': 'worktree_remove',
  'clone-url': 'tab_clone',
  // 체크아웃하지 않은 브랜치의 Pull — 고른 대체 명령(ff / checkout & pull)을 실행한다
  'pull-other-branch': 'branch_pull',
  'pull-other-branch-rebase': 'branch_pull_rebase',
};

// 재검사에 걸려 실행하지 않을 때, 확인창이 들고 있던 대상까지 함께 버린다.
// 남겨 두면 다음 확인창이 엉뚱한 대상을 물려받는다.
function clearPendingTargets() {
  state.pendingDiscardFiles = null;
  state.pendingRemoveFiles = null;
  state.pendingRemoveKeepLocal = false;
  state.pendingRebaseRef = null;
  state.pendingStash = false;
  state.pendingStashCreateBranch = null;
}

async function handleDialogResult(params) {
  try { return await handleDialogResultInner(params); }
  finally { require('./operation-error').showDeferred(); }
}

async function handleDialogResultInner(params) {
  if (await require('./operation-error').resolve(params)) return;
  const buttonId = params && params.button_id;

  // Name input dialog results (new-branch, new-tag, rename-stash, rename-branch, new-remote, delete-branch)
  if (state.pendingDialogAction) {
    const action = state.pendingDialogAction;
    const target = state.pendingDialogTarget || '';
    state.pendingDialogAction = null;
    state.pendingDialogTarget = null;

    // 확인창이 떠 있는 동안 상황이 바뀔 수 있다 — 다른 작업이 시작되거나, 인덱스가
    // 잠기거나, rebase 가 걸린다. 열 때의 판정만 믿으면 그 사이에 시작된 작업과
    // 겹친 채로 실행된다. 취소는 아무것도 실행하지 않으므로 그대로 통과시킨다.
    const deferredId = DIALOG_ACTION_IDS[action];
    if (deferredId && buttonId && buttonId !== 'cancel' && !guardDeferredAction(deferredId)) {
      clearPendingTargets();
      render();
      return;
    }

    if (commitSummary.isDialogAction(action)) {
      await commitSummary.handleDialog(action, target, params);
      return;
    }

    if (action === 'ignore-patterns') {
      if (buttonId !== 'ok' || typeof params.value !== 'string' || target.cwd !== state.cwd) return;
      const pattern = params.value;
      if (!pattern.trim() || /[\r\n\0]/.test(pattern)) {
        showIgnoreDialog(target);
        return;
      }
      target.edited.push(pattern);
      target.index++;
      if (target.index < target.patterns.length) {
        showIgnoreDialog(target);
        return;
      }
      const ignoreOp = startSpinner(t('menu.ignoring'), [WORKTREE]);
      let err = null;
      for (const edited of new Set(target.edited)) {
        err = await gitIgnorePattern(target.cwd, edited);
        if (err) break;
      }
      await afterGitOp(err, t('menu.ignore'), {}, ignoreOp);
      return;
    }

    if (action === 'unlock-index-confirm') {
      if (buttonId === 'unlock') {
        const unlockOp = startSpinner(t('menu.unlocking'), [INDEX], 'unlockIndex');
        const err = await removeIndexLock();
        stopSpinner(unlockOp);
        if (err) {
          showError(err);
          render();
        } else {
          refreshInBackground({ statusOnly: true });
        }
      }
      return;
    }

    // 체크아웃하지 않은 브랜치의 Pull — 고른 대체 명령을 실행한다.
    if (action === 'pull-other-branch' || action === 'pull-other-branch-rebase') {
      if (!target || (buttonId !== 'ff' && buttonId !== 'checkout_pull')) return;
      const rebase = action === 'pull-other-branch-rebase';
      const entry = state.branches.find(b => b.name === target);
      const parts = splitUpstreamRef(entry ? entry.upstream : '', state.remotes);
      const remote = parts.remote || state.remotes[0] || 'origin';
      const remoteBranch = parts.branch || target;

      if (buttonId === 'ff') {
        const otherFfOp = startSpinner(t('menu.fastForwarding'), PULL_SCOPES);
        const err = await gitFetchIntoBranchAsync(state.cwd, remote, remoteBranch, target);
        await afterGitOp(err, t('menu.fastForward'), fastForwardRefresh(err), otherFfOp);
        return;
      }
      // Checkout & Pull — 체크아웃부터 실패하면(로컬 수정 등) pull은 시도하지 않는다.
      // 두 명령이 한 동작이므로 두 번째는 startSpinner 가 아니라 updateSpinner 다.
      // 다시 start 하면 진행 중인 작업이 하나 더 등록되는데 끝내는 쪽은 afterGitOp 의
      // stopSpinner 하나뿐이라, 끝나지 않는 작업이 남아 이후 쓰기가 전부 막힌다.
      const coPullOp = startSpinner(t('menu.checkingOut'), PULL_SCOPES);
      const coErr = await gitCheckoutRefAsync(state.cwd, target);
      if (coErr) { await afterGitOp(coErr, t('menu.checkout'), {}, coPullOp); return; }
      updateSpinner(rebase ? t('menu.pullingWithRebase') : t('menu.pulling'), coPullOp);
      const pullErr = rebase
        ? await gitPullRebaseAsync(state.cwd, remote, remoteBranch)
        : await gitPullFromRemoteAsync(state.cwd, remote, remoteBranch);
      await afterGitOp(pullErr, rebase ? t('menu.pullRebase') : t('menu.pull'), {}, coPullOp);
      return;
    }

    if (action === 'delete-remote-branches') {
      if (buttonId === 'delete') await runBranchNetworkAction(target);
      return;
    }
    if (action === 'delete-branches') {
      if (buttonId === 'delete') await deleteSelectedBranches(target);
      return;
    }

    // delete-branch is a message dialog with delete/force/cancel buttons
    if (action === 'delete-branch') {
      if (buttonId === 'delete') {
        // 이 갈래만 afterGitOp 을 쓰지 않는다 — 실패가 곧 "force 로 다시 물어볼 일"이라
        // 오류 창을 바로 띄우면 안 되기 때문이다. 대신 갱신을 직접 기다린 뒤 작업을
        // 내리므로 뒷정리 구간이 아예 없다(force 갈래는 평소대로 afterGitOp).
        const delOp = startSpinner(t('menu.deletingBranch'), [REFS]);
        const err = await gitDeleteBranch(state.cwd, target, false);
        // 사라진 브랜치의 핀/필터 지정은 남기지 않는다 — 같은 이름이 다시 생기면
        // 지정한 적 없는 브랜치가 핀·필터 상태로 되살아난다.
        if (!err) { unpinBranch(target); forgetRef(localRefKey(target)); }
        if (!state.spinnerActive) state.error = null;
        await refreshAsync();
        if (state.rightView === 'log') refreshLog();
        stopSpinner(delOp);
        if (err) {
          if (isBranchNotFullyMergedError(err)) {
            showForceDeleteBranchDialog(target, err);
          } else {
            showError(t('menu.deleteBranchFailed') + err);
          }
        } else {
          render();
        }
      } else if (buttonId === 'force') {
        const forceDelOp = startSpinner(t('menu.deletingBranch'), [REFS]);
        const err = await gitDeleteBranch(state.cwd, target, true);
        // 사라진 브랜치의 핀/필터 지정은 남기지 않는다 — 같은 이름이 다시 생기면
        // 지정한 적 없는 브랜치가 핀·필터 상태로 되살아난다.
        if (!err) { unpinBranch(target); forgetRef(localRefKey(target)); }
        await afterGitOp(err, t('menu.deleteBranch2'), {}, forceDelOp);
      }
      return;
    }
    if (action === 'reset-confirm') {
      const resetMode = buttonId === 'reset_soft' ? 'soft'
        : buttonId === 'reset_mixed' ? 'mixed'
        : buttonId === 'reset_hard' ? 'hard'
        : null;
      if (resetMode) {
        // soft/mixed 는 워킹트리를 건드리지 않지만 hard 는 갈아엎는다 — 셋을 갈라
        // 적으면 같은 버튼이 모드에 따라 다르게 막혀 읽기 어렵다. 가장 넓은 쪽으로 맞춘다.
        const resetModeOp = startSpinner(t('menu.resetting2') + resetMode + ')...', CHECKOUT_SCOPES);
        gitResetModeAsync(state.cwd, target, resetMode).then(async err => { await afterGitOp(err, 'Reset', {}, resetModeOp); });
      }
      return;
    }
    if (action === 'stash-drop-confirm') {
      if (buttonId === 'drop') {
        const stashDropOp = startSpinner(t('menu.deletingStash'), [STASH]);
        const err = await gitStashDrop(state.cwd, target);
        await afterGitOp(err, t('menu.stashDelete'), {}, stashDropOp);
      }
      return;
    }
    if (action === 'stash-apply-confirm') {
      if (buttonId === 'apply') {
        const deleteAfter = params.checkboxes && params.checkboxes.delete_after;
        const applyStashOp = startSpinner(t('menu.applyingStash'), STASH_SCOPES);
        const err = await gitStashApply(state.cwd, target);
        if (!err && deleteAfter) {
          const dropErr = await gitStashDrop(state.cwd, target);
          await afterGitOp(dropErr, t('menu.stashApplyDelete'), {}, applyStashOp);
        } else {
          await afterGitOp(err, t('menu.stashApply'), {}, applyStashOp);
        }
      }
      return;
    }
    if (action === 'discard-confirm') {
      if (buttonId === 'discard') {
        const discardOp = startSpinner(t('menu.discarding'), WORKTREE_SCOPES);
        const files = state.pendingDiscardFiles || [];
        state.pendingDiscardFiles = null;
        let err = null;
        for (const item of files) {
          if (!item) continue;
          const oneErr = await gitDiscardFile(state.cwd, item);
          if (!err && oneErr) err = oneErr;
        }
        await afterGitOp(err, t('menu.discard'), {}, discardOp);
      } else {
        state.pendingDiscardFiles = null;
      }
      return;
    }
    if (action === 'remove-from-repo-confirm') {
      const keepLocal = !!state.pendingRemoveKeepLocal;
      const files = state.pendingRemoveFiles || [];
      state.pendingRemoveFiles = null;
      state.pendingRemoveKeepLocal = false;
      if (buttonId === 'remove') {
        const removeOp = startSpinner(keepLocal ? t('menu.removing') : t('menu.deleting'), WORKTREE_SCOPES);
        let err = null;
        for (const file of files) {
          if (!file) continue;
          const oneErr = await gitRemoveFromRepo(state.cwd, file, keepLocal);
          if (!err && oneErr) err = oneErr;
        }
        await afterGitOp(err, keepLocal ? t('menu.removeFromVersionControl2') : t('menu.delete2'), {}, removeOp);
      }
      return;
    }
    if (action === 'checkout-commit-confirm') {
      if (buttonId === 'checkout') {
        const commitCoOp = startSpinner(t('menu.checkingOut'), CHECKOUT_SCOPES);
        gitCheckoutRefAsync(state.cwd, target).then(async err => { await afterGitOp(err, t('menu.checkout'), {}, commitCoOp); });
      }
      return;
    }
    if (action === 'cherry-pick-confirm') {
      if (buttonId === 'cherry_pick_commit') {
        await runCherryPickFromDialog(target, true);
      } else if (buttonId === 'cherry_pick_stage') {
        await runCherryPickFromDialog(target, false);
      }
      return;
    }
    if (action === 'reword-commit') {
      if (buttonId === 'ok' && params.value != null) {
        const newMessage = params.value.replace(/\r\n/g, '\n');
        if (!newMessage.trim()) {
          showError(t('menu.commitMessageCannotEmpty'));
          return;
        }
        await runHistoryRewrite('Reword', () => gitRewordCommitAsync(state.cwd, target, newMessage));
      }
      return;
    }
    if (action === 'squash-commit' || action === 'fixup-commit') {
      if (buttonId === 'proceed') {
        const isFixup = action === 'fixup-commit';
        await runHistoryRewrite(isFixup ? 'Fixup' : 'Squash', () => gitSquashIntoParentAsync(state.cwd, target, isFixup));
      }
      return;
    }
    if (action === 'edit-commit') {
      if (buttonId === 'proceed') {
        await runHistoryRewrite(t('menu.editCommit2'), () => gitEditCommitAsync(state.cwd, target));
      }
      return;
    }
    if (action === 'drop-commit') {
      if (buttonId === 'drop') {
        await runHistoryRewrite(t('menu.dropCommit3'), () => gitDropCommitAsync(state.cwd, target));
      }
      return;
    }
    // New tag 2단계: 이름 입력 후 메시지 입력 (빈 메시지 = lightweight)
    if (action === 'new-tag') {
      if (buttonId === 'ok' && params.value != null) {
        const tagName = params.value.trim();
        if (!tagName) {
          showError(t('menu.nameCannotEmpty'));
          return;
        }
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.newTag2'),
          message: t('menu.messageLeaveEmptyLightweightTag', { tagName }),
          defaultValue: '',
          buttons: [{ id: 'ok', label: t('menu.create'), default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'new-tag-message';
        state.pendingDialogTarget = { ref: target, name: tagName };
      }
      return;
    }
    if (action === 'new-tag-message') {
      if (buttonId === 'ok' && params.value != null && target && target.name) {
        const tagMessage = params.value.trim();
        const tagOp = startSpinner(t('menu.tag'), [REFS]);
        const err = tagMessage
          ? await gitCreateTagAnnotated(state.cwd, target.name, tagMessage, target.ref)
          : await gitCreateTag(state.cwd, target.name, target.ref);
        await afterGitOp(err, t('menu.tag2'), {}, tagOp);
      }
      return;
    }
    if (action === 'force-push-confirm') {
      if (buttonId === 'force_push' && target) {
        const forcePushOp = startSpinner(t('menu.forcePushing'), [REMOTE]);
        gitForcePushAsync(state.cwd, target.remote, target.branch).then(async err => { await afterGitOp(err, t('menu.forcePush2'), { metadataOnly: true, forceMeta: true }, forcePushOp); });
      }
      return;
    }
    // Renamed branch: upstream name no longer matches the local name, so the
    // user picked which remote branch to update.
    if (action === 'push-name-mismatch') {
      if (target && (buttonId === 'push_local' || buttonId === 'push_upstream')) {
        // Push 버튼이 띄운 확인창이다(pushCurrentBranch) — 버튼을 누른 동작의 연장이다.
        const mismatchPushOp = startSpinner(t('menu.pushing'), [REMOTE], 'git-push');
        const pushPromise = buttonId === 'push_local'
          ? gitPushToRemoteAsync(state.cwd, target.remote, target.local)
          : gitPushHeadToBranchAsync(state.cwd, target.remote, target.upstreamBranch);
        pushPromise.then(async err => { await afterGitOp(err, t('menu.push'), { metadataOnly: true, forceMeta: true }, mismatchPushOp); });
      }
      return;
    }
    if (action === 'delete-remote-branch-confirm') {
      if (buttonId === 'delete' && target) {
        const delRemoteOp = startSpinner(t('menu.deletingRemoteBranch'), [REMOTE]);
        gitPushDeleteBranchAsync(state.cwd, target.remote, target.branch).then(async err => {
          // 사라진 리모트 브랜치의 필터/숨김 지정은 남기지 않는다(로컬 삭제와 같은 이유).
          if (!err) forgetRef(remoteRefKey(target.remote + '/' + target.branch));
          await afterGitOp(err, t('menu.deleteRemoteBranch2'), { metadataOnly: true }, delRemoteOp);
        });
      }
      return;
    }
    if (action === 'push-tags-confirm') {
      if (buttonId === 'proceed' && target) {
        const pushTagsOp = startSpinner(t('menu.pushingTags'), [REMOTE]);
        gitPushTagsAsync(state.cwd, target).then(async err => { await afterGitOp(err, t('menu.pushTags2'), { metadataOnly: true }, pushTagsOp); });
      }
      return;
    }
    if (action === 'remove-remote-confirm') {
      if (buttonId === 'remove' && target) {
        const rmRemoteOp = startSpinner(t('menu.removingRemote'), [CONFIG]);
        const err = await gitRemoteRemove(state.cwd, target);
        await afterGitOp(err, t('menu.removeRemote2'), {}, rmRemoteOp);
      }
      return;
    }
    if (action === 'rename-remote') {
      if (buttonId === 'ok' && params.value != null) {
        const newName = params.value.trim();
        if (!newName) {
          showError(t('menu.nameCannotEmpty'));
          return;
        }
        // remote rename 은 config 뿐 아니라 remote-tracking ref 도 함께 옮긴다
        const renameRemoteOp = startSpinner(t('menu.renamingRemote'), [CONFIG, REMOTE]);
        const err = await gitRemoteRename(state.cwd, target, newName);
        await afterGitOp(err, t('menu.renameRemote2'), {}, renameRemoteOp);
      }
      return;
    }
    if (action === 'set-remote-url') {
      if (buttonId === 'ok' && params.value != null) {
        const newUrl = params.value.trim();
        if (!newUrl) {
          showError(t('menu.urlCannotEmpty'));
          return;
        }
        const setUrlOp = startSpinner(t('menu.updatingRemoteUrl'), [CONFIG]);
        const err = await gitRemoteSetUrl(state.cwd, target, newUrl);
        await afterGitOp(err, t('menu.setRemoteUrl'), {}, setUrlOp);
      }
      return;
    }
    if (action === 'delete-tag-confirm') {
      if (buttonId === 'delete' && target) {
        const delTagOp = startSpinner(t('menu.deletingTag'), [REFS]);
        const err = await gitDeleteTag(state.cwd, target);
        await afterGitOp(err, t('menu.deleteTag2'), {}, delTagOp);
      }
      return;
    }
    if (action === 'delete-remote-tag-confirm') {
      if (buttonId === 'delete' && target) {
        const delRemoteTagOp = startSpinner(t('menu.deletingRemoteTag'), [REMOTE]);
        gitPushDeleteTagAsync(state.cwd, target.remote, target.tag).then(async err => { await afterGitOp(err, t('menu.deleteRemoteTag2'), { metadataOnly: true }, delRemoteTagOp); });
      }
      return;
    }
    // New worktree 2단계: 경로 → 브랜치
    if (action === 'new-worktree-path') {
      if (buttonId === 'ok' && params.value != null) {
        const wtPath = params.value.trim();
        if (!wtPath) {
          showError(t('menu.pathCannotEmpty'));
          return;
        }
        hecaton.dialog.show({
          type: 'input',
          title: t('menu.newWorktree2'),
          message: t('menu.enterBranchWorktreeExistingBranchChecked'),
          defaultValue: baseName(wtPath),
          buttons: [{ id: 'ok', label: t('menu.create'), default: true }, { id: 'cancel', label: t('menu.cancel') }],
        });
        state.pendingDialogAction = 'new-worktree-branch';
        state.pendingDialogTarget = wtPath;
      }
      return;
    }
    if (action === 'new-worktree-branch') {
      if (buttonId === 'ok' && params.value != null) {
        const branchName = params.value.trim();
        if (!branchName) {
          showError(t('menu.branchCannotEmpty'));
          return;
        }
        const wtAddOp = startSpinner(t('menu.creatingWorktree'), [REFS, CONFIG]);
        const exists = await gitBranchExists(state.cwd, branchName);
        const err = await gitWorktreeAdd(state.cwd, target, branchName, !exists);
        await afterGitOp(err, t('menu.worktreeAdd'), { metadataOnly: true }, wtAddOp);
      }
      return;
    }
    if (action === 'remove-worktree-confirm') {
      if ((buttonId === 'remove' || buttonId === 'force') && target) {
        const wtRmOp = startSpinner(t('menu.removingWorktree'), [REFS, CONFIG]);
        const err = await gitWorktreeRemove(state.cwd, target, buttonId === 'force');
        await afterGitOp(err, t('menu.worktreeRemove'), { metadataOnly: true }, wtRmOp);
      }
      return;
    }
    if (action === 'clean-confirm') {
      if (buttonId === 'clean') {
        const cleanOp = startSpinner(t('menu.cleaning'), WORKTREE_SCOPES);
        const err = await gitCleanUntrackedAsync(state.cwd);
        await afterGitOp(err, t('menu.clean'), { statusOnly: true }, cleanOp);
      }
      return;
    }
    if (action === 'discard-all-confirm') {
      if (buttonId === 'discard_all') {
        const discardAllOp = startSpinner(t('menu.discardingAllChanges'), WORKTREE_SCOPES);
        const err = await gitDiscardAllChangesAsync(state.cwd);
        await afterGitOp(err, t('menu.discardAllChanges3'), { statusOnly: true }, discardAllOp);
      }
      return;
    }
    // Clone 2단계: URL → 대상 폴더 선택
    if (action === 'clone-url') {
      if (buttonId === 'ok' && params.value != null) {
        const cloneUrl = params.value.trim();
        if (!cloneUrl) {
          showError(t('menu.urlCannotEmpty'));
          return;
        }
        if (ui.stopGitWatcher) ui.stopGitWatcher();
        const result = await hecaton.picker.folder({ title: t('menu.selectDestinationFolder'), default_path: state.cwd || '' });
        if (!result || !result.path) {
          if (ui.setupGitWatcher) ui.setupGitWatcher();
          return;
        }
        const repoName = cloneUrl.replace(/\/+$/, '').split('/').pop().replace(/\.git$/, '') || 'repo';
        const cloneOp = startSpinner(t('menu.cloning') + repoName + '...', undefined, 'tab_clone');
        const err = await gitCloneAsync(result.path, cloneUrl, repoName);
        stopSpinner(cloneOp);
        if (err) {
          if (ui.setupGitWatcher) ui.setupGitWatcher();
          showError(t('menu.cloneFailed') + err);
          return;
        }
        const sep = result.path.includes('\\') ? '\\' : '/';
        await openRepositoryAt(result.path.replace(/[\\/]+$/, '') + sep + repoName);
      }
      return;
    }

    // Step 1 of add remote: got the name, now ask for URL
    if (action === 'new-remote-name' && buttonId === 'ok' && params.value != null) {
      const remoteName = params.value.trim();
      if (!remoteName) {
        showError(t('menu.remoteNameCannotEmpty'));
        return;
      }
      hecaton.dialog.show({
        type: 'input',
        title: t('menu.addRemote'),
        message: t('menu.enterUrl', { remoteName }),
        defaultValue: '',
        buttons: [{ id: 'ok', label: 'OK', default: true }, { id: 'cancel', label: t('menu.cancel') }],
      });
      state.pendingDialogAction = 'new-remote-url';
      state.pendingDialogTarget = remoteName;
      return;
    }

    // Step 2 of add remote: got the URL, execute
    if (action === 'new-remote-url' && buttonId === 'ok' && params.value != null) {
      const remoteUrl = params.value.trim();
      if (!remoteUrl) {
        showError(t('menu.remoteUrlCannotEmpty'));
        return;
      }
      const addRemoteOp = startSpinner(t('menu.addingRemote'), [CONFIG]);
      const err = await gitRemoteAdd(state.cwd, target, remoteUrl);
      await afterGitOp(err, t('menu.remote'), {}, addRemoteOp);
      return;
    }

    if (buttonId === 'ok' && params.value != null) {
      const name = params.value.trim();
      if (!name) {
        showError(t('menu.nameCannotEmpty'));
        return;
      }
      const opName = action === 'rename-branch' ? t('menu.renameBranch2')
        : action === 'rename-stash' ? t('menu.renameStash2')
        : action === 'new-branch' ? t('menu.branch')
        : t('menu.tag2');
      // 리네임은 ref(와 딸린 config 섹션)만 옮긴다 — 인덱스도 워킹트리도 그대로이므로
      // 도는 동안 스테이징을 막을 이유가 없다. 브랜치 생성은 runCreateBranch 에서
      // 체크아웃까지 이어질 수 있어 밝히지 않는다(= 전부 붙잡은 것으로 본다).
      const opScopes = action === 'rename-branch' ? [REFS, CONFIG]
        : action === 'rename-stash' ? [STASH]
        : action === 'new-tag' ? [REFS]
        : null;
      const nameOp = startSpinner(opName + '...', opScopes);
      let err;
      if (action === 'rename-branch') {
        const renameRes = await gitRenameBranch(state.cwd, target, name);
        // ref 가 옮겨졌으면 config 갱신이 실패했더라도 핀은 새 이름을 따라가야 한다
        // 핀도 필터 지정도 이름으로 물려 있어 함께 옮긴다
        if (renameRes.renamed) {
          renamePinnedBranch(target, name);
          renameRef(localRefKey(target), localRefKey(name));
        }
        err = renameRes.error;
      } else if (action === 'rename-stash') {
        err = await gitStashRename(state.cwd, target, name);
      } else if (action === 'new-branch') {
        await runCreateBranch(name, target, opName, nameOp);
        return;
      } else if (action === 'new-tag') {
        err = await gitCreateTag(state.cwd, name, target);
      }
      await afterGitOp(err, opName, {}, nameOp);
    }
    return;
  }

  // Operation menu dialog result (rebase/merge/cherry-pick/revert)
  if (state.pendingRebaseMenu) {
    state.pendingRebaseMenu = false;
    const op = state.operationState;
    const opType = op ? op.type : 'rebase-merge';
    const isRebase = opType === 'rebase-merge' || opType === 'rebase-apply';
    if (buttonId !== 'continue' && buttonId !== 'abort' && buttonId !== 'skip') return;
    // 확인창이 떠 있는 사이에 작업이 끝났거나(다른 창에서 abort) 다른 쓰기가 시작됐을
    // 수 있다. op-abort 계열은 진행 중인 작업이 있어야만 성립하므로 그것까지 함께 본다.
    if (!guardDeferredAction(buttonId === 'skip' ? 'op-skip' : 'op-abort')) { render(); return; }
    // 같은 continue/abort/skip 을 'b' 메뉴나 타이틀 버튼으로 하면 진행 표시가 켜지고
    // 그동안 다른 쓰기가 막힌다. 이 다이얼로그 경로만 그러지 않으면 같은 명령인데
    // 들어온 문이 다르다는 이유로 보호가 사라진다 — 인덱스·워킹트리·ref 를 통째로
    // 옮기는 명령이므로 그 사이 스테이징이나 커밋이 끼어들면 안 된다.
    const opLabel = operationLabel(opType);
    const menuOpLabel = buttonId === 'continue' ?opLabel + t('menu.continue')
      : buttonId === 'abort' ? t('menu.aborting') + opLabel.toLowerCase() + '...'
      :opLabel + t('menu.skip');
    // 화면의 같은 버튼(Continue 는 커밋 자리의 "Continue Rebase/Commit Merge", Abort·Skip 은
    // 상단)을 눌린 채로 둔다 — 들어온 문이 달라도 같은 작업이다.
    const menuOp = startSpinner(menuOpLabel, CHECKOUT_SCOPES,
      buttonId === 'continue' ? 'commit-submit' : buttonId === 'abort' ? 'op-abort' : 'op-skip');
    let err;
    if (buttonId === 'continue') {
      if (isRebase) err = await gitRebaseContinue(state.cwd);
      else if (opType === 'merge') err = await gitMergeContinue(state.cwd);
      else if (opType === 'cherry-pick') err = await gitCherryPickContinue(state.cwd);
      else if (opType === 'revert') err = await gitRevertContinue(state.cwd);
    } else if (buttonId === 'abort') {
      if (isRebase) err = await gitRebaseAbort(state.cwd);
      else if (opType === 'merge') err = await gitMergeAbort(state.cwd);
      else if (opType === 'cherry-pick') err = await gitCherryPickAbort(state.cwd);
      else if (opType === 'revert') err = await gitRevertAbort(state.cwd);
    } else if (buttonId === 'skip') {
      if (isRebase) err = await gitRebaseSkip(state.cwd);
      else if (opType === 'cherry-pick') err = await gitCherryPickSkip(state.cwd);
      else if (opType === 'revert') err = await gitRevertSkip(state.cwd);
    }
    refreshAsync().then(() => {
      if (state.rightView === 'log') refreshLog();
      stopSpinner(menuOp);
      if (err && isRebaseConflictError(err)) {
        // Conflict on continue/skip — show info dialog and switch to diff view
        if (state.rightView !== 'diff') {
          state.rightView = 'diff';
          updateDiff();
        }
        render();
      } else if (err) {
        showError(err);
      } else {
        render();
      }
    });
    return;
  }

  // Committer input dialog result
  if (state.pendingCommitterEdit && buttonId === 'ok' && params.value != null) {
    const field = state.pendingCommitterEdit;
    state.pendingCommitterEdit = null;
    if (!guardDeferredAction(field === 'name' ? 'committer-name' : 'committer-email')) { render(); return; }
    const configKey = field === 'name' ? 'user.name' : 'user.email';
    const val = params.value.trim();
    if (val) {
      // .git/config.lock 을 잡는다 — 같은 CONFIG 를 쓰는 작업과 겹치면 실패한다.
      const setOp = startSpinner(t('menu.settingCommitter'), [CONFIG], field === 'name' ? 'committer-name' : 'committer-email');
      const err = await gitSetConfig(state.cwd, configKey, val);
      if (err) {
        stopSpinner(setOp);
        showError(t('menu.setPrefix') + field + t('menu.failedSuffix') + err);
      } else {
        // 방금 내가 바꾼 값이다 — TTL 을 기다리지 않고 다음 refresh 가 바로 다시 읽게 한다.
        invalidateCommitterCache();
        refreshInBackground({}, { message: t('menu.settingCommitter'), settle: true, scopes: setOp.scopes, button: setOp.button });
        stopSpinner(setOp);
      }
    }
    return;
  }
  if (state.pendingCommitterEdit) {
    state.pendingCommitterEdit = null;
    return;
  }
  if (state.pendingStash && buttonId === 'stash_confirm') {
    state.pendingStash = false;
    if (!guardDeferredAction('git-stash')) { render(); return; }
    const stashOp = startSpinner(t('menu.stashing'), STASH_SCOPES, 'git-stash');
    // 새 파일도 함께 넣는다(-u) — 빼면 스태시한 뒤에도 작업 트리에 파일이 남는다.
    gitStashSaveAsync(state.cwd, true).then(async stashErr => {
      if (stashErr) {
        stopSpinner(stashOp);
        showError(t('menu.stashFailed') + stashErr);
      } else {
        await refreshAsync();
        stopSpinner(stashOp);
        render();
      }
    });
    return;
  }
  if (state.pendingStash) {
    state.pendingStash = false;
    return;
  }
  // 로컬 변경에 막힌 브랜치 생성 — stash 로 워킹트리를 비우고 다시 만든 뒤 되돌린다.
  if (state.pendingStashCreateBranch) {
    const req = state.pendingStashCreateBranch;
    state.pendingStashCreateBranch = null;
    if (buttonId !== 'stash_create_branch') {
      render();
      return;
    }
    if (!guardDeferredAction('new_branch')) { render(); return; }
    const label = req.opName + '...';
    (async () => {
      // stash → 브랜치 생성(체크아웃) → stash 복원. 세 단계가 인덱스·워킹트리·ref·
      // 스태시를 차례로 옮기므로 처음부터 넷 다 붙잡은 채로 간다.
      const seqOp = startSpinner(label + t('menu.13Stashing'), STASH_REWRITE_SCOPES);
      const stashErr = await gitStashSaveAsync(state.cwd);
      if (stashErr) {
        stopSpinner(seqOp);
        showError(t('menu.stashFailed') + stashErr);
        return;
      }
      updateSpinner(label + t('menu.23CreatingBranch'), seqOp);
      const createErr = await gitCreateBranch(state.cwd, req.name, req.startPoint);
      if (createErr) {
        // 브랜치가 만들어지지 않았으니 원래 자리에서 그대로 되돌려 놓는다.
        updateSpinner(label + t('menu.33RestoringStash'), seqOp);
        await gitStashPopAsync(state.cwd);
        await refreshAsync();
        stopSpinner(seqOp);
        if (state.rightView === 'log') refreshLog();
        showError(req.opName + t('menu.failed') + createErr);
        return;
      }
      updateSpinner(label + t('menu.33RestoringStash'), seqOp);
      const popErr = await gitStashPopAsync(state.cwd);
      await refreshAsync();
      stopSpinner(seqOp);
      if (state.rightView === 'log') refreshLog();
      if (popErr) {
        // 브랜치는 만들어졌고 변경분은 stash 에 남아 있다 — 유실이 아니라는 점을 알린다.
        showError(t('menu.branchCreatedRestoreFailed', { name: req.name, error: popErr }));
      } else {
        render();
      }
    })();
    return;
  }
  // no-op 안내에서 고른 되돌리기 — 브랜치를 그 리비전으로 옮긴다(앞선 커밋은 떨어져 나간다).
  if (state.pendingRebaseRef && buttonId === 'rebase_reset_hard') {
    const ref = state.pendingRebaseRef;
    state.pendingRebaseRef = null;
    if (!guardDeferredAction('reset')) { render(); return; }
    const resetOp = startSpinner(t('menu.resetting'), CHECKOUT_SCOPES);
    gitResetAsync(state.cwd, ref).then(async err => { await afterGitOp(err, 'Reset', {}, resetOp); });
    return;
  }
  if (state.pendingRebaseRef && buttonId === 'rebase_proceed') {
    const ref = state.pendingRebaseRef;
    state.pendingRebaseRef = null;
    if (!guardDeferredAction('rebase')) { render(); return; }
    const rebaseOp = startSpinner(t('menu.rebasing'), CHECKOUT_SCOPES);
    gitRebaseAsync(state.cwd, ref).then(async err => {
      await refreshAsync();
      stopSpinner(rebaseOp);
      if (state.rightView === 'log') refreshLog();
      if (err && isStaleRebaseError(err)) {
        state.pendingRebaseRef = ref;
        hecaton.dialog.show({
          type: 'message',
          title: t('menu.rebase'),
          message: t('menu.staleRebaseStateWasFoundAbort'),
          buttons: [
            { id: 'abort_retry_rebase', label: t('menu.abortRetry'), default: true },
            { id: 'cancel', label: t('menu.cancel') },
          ],
        });
      } else if (err && isRebaseConflictError(err)) {
        if (state.rightView !== 'diff') {
          state.rightView = 'diff';
          updateDiff();
        }
        render();
      } else if (err) {
        showError(err);
      } else {
        render();
      }
    });
    return;
  }
  if (state.pendingRebaseRef && buttonId === 'abort_retry_rebase') {
    const ref = state.pendingRebaseRef;
    state.pendingRebaseRef = null;
    // 중단된 rebase 를 스스로 걷어내고 다시 시도하는 길이다 — 그 rebase 를 이유로
    // 막으면 빠져나올 방법이 없어진다. 자원 겹침만 본다.
    if (!guardDeferredAction('rebase', { allowDuringOperation: true })) { render(); return; }
    (async () => {
      const retryOp = startSpinner(t('menu.abortingStaleRebase'), CHECKOUT_SCOPES);
      await gitRebaseAbort(state.cwd);
      updateSpinner(t('menu.retryingRebase'), retryOp);
      const retryErr = await gitRebaseAsync(state.cwd, ref);
      await refreshAsync();
      stopSpinner(retryOp);
      if (state.rightView === 'log') refreshLog();
      if (retryErr && isRebaseConflictError(retryErr)) {
        if (state.rightView !== 'diff') {
          state.rightView = 'diff';
          updateDiff();
        }
        render();
      } else if (retryErr) {
        showError(t('menu.rebaseFailed') + retryErr);
      } else {
        render();
      }
    })();
    return;
  }
  if (state.pendingRebaseRef && buttonId === 'stash_rebase') {
    const ref = state.pendingRebaseRef;
    state.pendingRebaseRef = null;
    // 중단된 rebase 를 스스로 걷어내는 단계를 품고 있다 — allowDuringOperation.
    if (!guardDeferredAction('rebase', { allowDuringOperation: true })) { render(); return; }
    (async () => {
      // stash → rebase → stash 복원. 인덱스·워킹트리·ref·스태시를 차례로 옮긴다.
      const srOp = startSpinner(t('menu.stashRebase13Stashing'), STASH_REWRITE_SCOPES);
      const stashErr = await gitStashSaveAsync(state.cwd);
      if (stashErr) {
        stopSpinner(srOp);
        showError(t('menu.stashFailed') + stashErr);
        return;
      }
      updateSpinner(t('menu.stashRebase23Rebasing'), srOp);
      let rebaseErr = await gitRebaseAsync(state.cwd, ref);
      if (rebaseErr && isStaleRebaseError(rebaseErr)) {
        updateSpinner(t('menu.stashRebase23AbortingStale'), srOp);
        await gitRebaseAbort(state.cwd);
        rebaseErr = await gitRebaseAsync(state.cwd, ref);
      }
      if (rebaseErr && isRebaseConflictError(rebaseErr)) {
        await refreshAsync();
        stopSpinner(srOp);
        if (state.rightView === 'log') refreshLog();
        if (state.rightView !== 'diff') {
          state.rightView = 'diff';
          updateDiff();
        }
        render();
        return;
      }
      if (rebaseErr) {
        updateSpinner(t('menu.stashRebase33RestoringStash'), srOp);
        await gitStashPopAsync(state.cwd);
        await refreshAsync();
        stopSpinner(srOp);
        if (state.rightView === 'log') refreshLog();
        showError(t('menu.rebaseFailed') + rebaseErr);
        return;
      }
      updateSpinner(t('menu.stashRebase33RestoringStash'), srOp);
      const popErr = await gitStashPopAsync(state.cwd);
      await refreshAsync();
      stopSpinner(srOp);
      if (state.rightView === 'log') refreshLog();
      if (popErr) {
        showError(t('menu.rebaseSucceededButStashPopFailed') + popErr);
      } else {
        render();
      }
    })();
  } else {
    state.pendingRebaseRef = null;
  }
}

async function runCherryPickFromDialog(ref, commitImmediately) {
  if (commitImmediately) {
    const cpOp = startSpinner(t('menu.cherryPicking'), CHECKOUT_SCOPES);
    gitCherryPickAsync(state.cwd, ref).then(async err => { await afterGitOp(err, t('menu.cherryPick'), {}, cpOp); });
    return;
  }

  // --no-commit 은 HEAD 를 옮기지 않는다 — 인덱스와 워킹트리에만 얹는다.
  const cpNoCommitOp = startSpinner(t('menu.cherryPickingWithoutCommit'), WORKTREE_SCOPES);
  try {
    const message = await gitCommitMessage(state.cwd, ref);
    const err = await gitCherryPickNoCommitAsync(state.cwd, ref);
    await refreshAsync();
    stopSpinner(cpNoCommitOp);

    if (err && isRebaseConflictError(err)) {
      if (state.rightView !== 'diff') state.rightView = 'diff';
      updateDiff();
      render();
      return;
    }
    if (err) {
      showError(t('menu.cherryPickFailed') + err);
      return;
    }

    state.rightView = 'diff';
    state.mode = 'commit';
    state.commitAmend = false;
    state.commitMsg = message;
    state.commitCursor = message.length;  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
    state.diffScrollOffset = 0;
    state.diffScrollX = 0;
    updateDiff();
    render();
  } catch (e) {
    stopSpinner(cpNoCommitOp);
    showError(t('menu.cherryPickFailed') + ((e && e.message) || e || t('menu.operationFailed')));
  }
}

// 히스토리 Filter/Hide 를 바꾼 뒤 화면에 반영한다. 지정은 순수 UI 상태라 git 을 다시
// 부르지 않는다 — 캐시된 커밋으로 그래프만 다시 만들고(rebuildLogGraphRows) render()가
// 저장까지 맡는다. 캐시가 아직 없으면(로그를 한 번도 안 읽었으면) 그때만 refreshLog 로
// 채우고, 그것도 히스토리를 보고 있을 때만 한다 — 다른 탭에서 우클릭했다고 로그를
// 새로 읽을 이유가 없다(다음에 탭을 열 때 어차피 읽는다).
function applyRefFilterChange() {
  const rebuilt = rebuildLogGraphRows();
  if (state.rightView === 'log') {
    if (rebuilt) updateLogDetail();
    else refreshLog();
  }
  render();
}

function hasLocalChanges() {
  return state.staged.length > 0 || state.unstaged.length > 0;
}

// 다른 경로의 저장소로 전환 (탭 변경/worktree 열기/clone 완료 공용)
async function openRepositoryAt(path) {
  if (ui.stopGitWatcher) ui.stopGitWatcher();
  // 폴더 선택/worktree 열기로 하위 디렉터리가 들어와도 워크트리 루트로 맞춘다 —
  // git 출력 경로(루트 기준)와 pathspec 해석 기준(cwd)이 어긋나면 파일 조작이 전부 실패한다.
  path = await resolveWorkTreeRoot(path);
  state.cwd = path;
  branchSelection.reset();
  await require('./persist').attachRepo(path);
  state.isGitRepo = false;
  state.error = null;
  state.branch = '';
  state.gitDir = '';
  state.gitCommonDir = '';
  state.worktrees = [];
  state.isLinkedWorktree = false;
  state.staged = [];
  state.unstaged = [];
  state.untracked = [];
  state.ignored = [];
  state.ignoredLoaded = false;
  state.ignoredLoading = false;
  state.diffLines = [];
  state.currentDiffFile = null;
  state.logEntries = [];
  state.logCursor = 0;
  state.logScrollOffset = 0;
  state.diffScrollOffset = 0;
  render();
  await refreshAsync();
  if (state.rightView === 'log') { refreshLog(); updateLogDetail(); }
  if (state.rightView === 'fresh') { refreshFresh(); updateFreshDetail(); }
  render();
  if (ui.setupGitWatcher) ui.setupGitWatcher();
}

// 히스토리 재작성(reword/squash/fixup/drop/edit) 공통 실행기.
// 충돌이 나면 diff 뷰로 전환해 기존 rebase continue/abort UI([b] 메뉴)로 이어간다.
async function runHistoryRewrite(opName, fn) {
  // reword/squash/fixup/drop/edit 은 전부 rebase 로 도는 재작성이다 —
  // 인덱스·워킹트리·ref 를 함께 옮긴다.
  const rewriteOp = startSpinner(opName + '...', CHECKOUT_SCOPES);
  let err = null;
  try {
    err = await fn();
  } catch (e) {
    err = (e && e.message) || t('menu.operationFailed');
  }
  await refreshAsync();
  stopSpinner(rewriteOp);
  if (state.rightView === 'log') refreshLog();
  if (err && isRebaseConflictError(err)) {
    if (state.rightView !== 'diff') {
      state.rightView = 'diff';
      updateDiff();
    }
    render();
  } else if (err) {
    showError(opName + t('menu.failed') + err);
  } else {
    render();
  }
}

// op 은 startSpinner 가 돌려준 작업 표다. 자원을 좁게 밝힌 작업은 다른 작업과 겹쳐
// 돌 수 있으므로 반드시 넘겨야 한다 — 넘기지 않으면 stopSpinner 가 "가장 나중에
// 시작된 작업"을 끝내므로, 겹친 상대를 대신 끝내 버린다.
async function afterGitOp(err, opName, refreshOpts = {}, op = null) {
  if (err) {
    stopSpinner(op);
    // Present failure before background refresh, which can fail independently.
    showError(opName + t('menu.failed') + err);
    refreshInBackground(refreshOpts, { refreshLog: !refreshOpts.statusOnly });
    return;
  }
  if (!state.spinnerActive) state.error = null;
  // git 명령 자체는 대개 수십 ms 만에 끝나고, 결과를 화면에 반영하는 refresh가 그보다
  // 훨씬 오래 걸린다. 라벨을 넘기지 않으면 사용자가 보는 거의 모든 시간 동안
  // "Refreshing..."만 떠서 정작 무슨 작업이었는지 알 수 없다. 후속 갱신까지가 한 동작이다.
  // settle: 이 갱신이 끝나야 목록이 작업 결과를 반영한다 — 그때까지는 새 쓰기를 받지 않는다.
  const followup = { refreshLog: !refreshOpts.statusOnly, message: opName + '...', settle: true };
  // 뒷정리가 막을 범위는 방금 끝난 작업과 같다. 상단 버튼이 시킨 작업이면 그 버튼도
  // 뒷정리가 끝날 때까지 눌린 채로 이어 간다.
  if (op) {
    followup.scopes = op.scopes;
    if (op.button) followup.button = op.button;
  }
  // stopSpinner 보다 먼저 건다. 순서를 뒤집으면 스피너 참조가 잠깐 0이 되어
  // 두 표시 사이에서 제목이 한 번 맨 상태로 떨어졌다 돌아온다.
  refreshInBackground(refreshOpts, followup);
  stopSpinner(op);
}

function showError(msg) {
  require('./operation-error').show(msg);
}

function isStaleRebaseError(err) {
  return err && (err.includes('rebase-merge') || err.includes('rebase-apply'));
}

// 해시는 짧게, 브랜치/태그 이름은 그대로 보여준다.
function shortRefLabel(ref) {
  return /^[0-9a-f]{20,40}$/i.test(ref) ? ref.substring(0, 8) : ref;
}

// 대상이 이미 HEAD 의 조상이면 git rebase 는 "up to date" 만 남기고 조용히 끝난다.
// 사용자 눈에는 스피너만 돌다 아무 일도 안 일어난 것으로 보이므로,
// 실행하지 않고 이유를 알린 뒤 실제로 의도했을 동작(그 리비전으로 되돌리기)을 제시한다.
function showRebaseNoopDialog(ref) {
  const short = shortRefLabel(ref);
  const branch = state.branch || 'HEAD';
  state.pendingRebaseRef = ref;
  hecaton.dialog.show({
    type: 'message',
    title: t('menu.rebase'),
    message: t('menu.alreadyAncestorThereNoCommitsMove', { short, branch, branch2: branch, short2: short }),
    buttons: [
      { id: 'rebase_reset_hard', label: 'Reset', default: true, style: 'success' },
      { id: 'cancel', label: t('menu.cancel') },
    ],
  });
  render();
}

function isRebaseConflictError(err) {
  return err && (err.includes('could not apply') || err.includes('Resolve all conflicts') || err.includes('CONFLICT') || err.includes('fix conflicts') || err.includes('needs merge'));
}

function isBranchNotFullyMergedError(err) {
  return !!(err && /not fully merged/i.test(err));
}

// `git checkout -b` 는 브랜치 생성과 체크아웃을 함께 한다. 기준점이 HEAD 와 다르면
// 실제 체크아웃이 일어나므로, 수정 중인 파일의 내용이 두 커밋 사이에서 다르면 git 이 거부한다.
// 이때 git 은 브랜치를 만들지 않고 워킹트리도 건드리지 않은 채 중단하므로, stash 후 재시도가 안전하다.
function isCheckoutOverwriteError(err) {
  return !!(err && /would be overwritten by (checkout|merge)/i.test(err));
}

function showStashCreateBranchDialog(name, startPoint, opName, err) {
  state.pendingStashCreateBranch = { name, startPoint, opName };
  hecaton.dialog.show({
    type: 'message',
    title: opName,
    message: t('menu.yourLocalChangesWouldOverwrittenBy2', { err }),
    buttons: [
      { id: 'stash_create_branch', label: t('menu.stashCreate'), default: true },
      { id: 'cancel', label: t('menu.cancel') },
    ],
  });
  render();
}

// 브랜치 생성의 공통 실행 경로 — 로컬 변경에 막힌 경우에만 stash 재시도를 제안한다.
// 그 외에는 평소대로 성공/실패 처리하므로, 기준점이 HEAD 와 같은 흔한 경우엔 확인창이 끼어들지 않는다.
// op 은 호출부가 이미 켜 둔 진행 표시다(이 함수는 시작하지 않고 끝내기만 한다).
async function runCreateBranch(name, startPoint, opName, op = null) {
  const err = await gitCreateBranch(state.cwd, name, startPoint);
  if (isCheckoutOverwriteError(err)) {
    stopSpinner(op);
    showStashCreateBranchDialog(name, startPoint, opName, err);
    return;
  }
  await afterGitOp(err, opName, {}, op);
}

// 체크아웃하지 않은 브랜치에 Pull을 눌렀을 때 — 왜 그대로는 안 되는지 알리고,
// 같은 의도를 이루는 두 명령 중에서 고르게 한다.
//   Fast-Forward   : git fetch <remote> <upstream>:<branch>
//                    ref만 옮긴다. 워킹트리·현재 브랜치를 건드리지 않지만 갈라졌으면 거절된다.
//   Checkout & Pull: git checkout <branch> && git pull [--rebase] <remote> <upstream>
//                    진짜 pull이라 갈라져도 병합/리베이스로 합칠 수 있지만 워킹트리가 바뀐다.
function showPullOtherBranchDialog(branchName, upstream, rebase) {
  const branch = state.branches.find(b => b.name === branchName);
  const ahead = branch ? (branch.ahead || 0) : 0;
  const behind = branch ? (branch.behind || 0) : 0;
  const current = state.branch || 'HEAD';

  // 다른 워크트리가 잡고 있으면 두 선택지 모두 git이 거절한다 — 고르게 하지 않고 알려만 준다.
  const holder = state.worktrees.find(w => !w.isCurrent && w.branch === branchName);
  if (holder) {
    showError(t('menu.checkedOutInAnotherWorktree', { branchName, path: holder.path }));
    return;
  }

  let situation;
  if (behind === 0 && ahead === 0) situation = "'" + branchName + t('menu.alreadyMatches') + upstream + "'.";
  else if (ahead > 0 && behind > 0) {
    situation = t('menu.divergedFromUpstream', { branchName, upstream, ahead, behind });
  } else if (behind > 0) situation = t('menu.behindUpstream', { branchName, behind, upstream });
  else situation = t('menu.aheadOfUpstream', { branchName, ahead, upstream });

  const pullLabel = rebase ? t('menu.checkoutPullRebase') : t('menu.checkoutPull');
  hecaton.dialog.show({
    type: 'message',
    title: rebase ? t('menu.pullPrefix') + branchName + t('menu.withRebaseSuffix'): t('menu.pullPrefix') + branchName + "'",
    message: t('menu.gitPullAlwaysMergesIntoChecked', { current, branchName, situation, pullLabel, branchName2: branchName }),
    buttons: [
      { id: 'ff', label: t('menu.fastForward2'), default: !(ahead > 0 && behind > 0) },
      { id: 'checkout_pull', label: pullLabel, default: ahead > 0 && behind > 0 },
      { id: 'cancel', label: t('menu.cancel') },
    ],
  });
  state.pendingDialogAction = rebase ? 'pull-other-branch-rebase' : 'pull-other-branch';
  state.pendingDialogTarget = branchName;
}

function showForceDeleteBranchDialog(branchName, err) {
  hecaton.dialog.show({
    type: 'message',
    title: t('menu.deleteBranch'),
    message: t('menu.branchNotFullyMergedIntoCurrent', { branchName, err }),
    buttons: [
      { id: 'force', label: t('menu.forceDelete'), default: true },
      { id: 'cancel', label: t('menu.cancel') },
    ],
  });
  state.pendingDialogAction = 'delete-branch';
  state.pendingDialogTarget = branchName;
  render();
}

function copyToClipboard(text) {
  perms.clipboardWrite(text, 'permission.reason.clipboardWrite', 'permission.denied.clipboardWrite');
}

async function openExternal(fullPath) {
  try {
    let program, args;
    if (process.platform === 'win32') {
      program = 'cmd'; args = ['/c', 'start', '', fullPath];
    } else if (process.platform === 'darwin') {
      program = 'open'; args = [fullPath];
    } else {
      program = 'xdg-open'; args = [fullPath];
    }
    // 거부는 호출부가 이미 띄우는 실패 메시지로 알린다 — 토스트까지 겹치면 같은 말을 두 번 한다.
    const r = await perms.exec({ program, args, timeout_ms: 5000 }, 'permission.reason.openExternal');
    if (r && r.ok) return null;
    if (r && r.error_code === 'access_denied') return t('permission.denied.openExternal');
    return (r && r.error) || t('menu.failedOpenFile');
  } catch (e) {
    return e.message || t('menu.failedOpenFile');
  }
}

async function showInExplorer(fullPath) {
  const result = await hecaton.fs.reveal({ path: fullPath }).catch(() => null);
  if (!result || !result.ok) {
    return (result && result.error) || t('menu.failedShowFile');
  }
  return null;
}

module.exports = {
  buildBranchesContextMenuItems,
  buildHistoryContextMenuItems,
  buildStashContextMenuItems,
  buildFileContextMenuItems,
  buildDirContextMenuItems,
  buildRemotesContextMenuItems,
  buildPushRemoteMenuItems,
  buildRemoteBranchContextMenuItems,
  buildBranchContextMenuItems,
  buildBranchTrackingMenuItems,
  buildHistoryBranchMenuItems,
  buildTabContextMenuItems,
  buildWorktreeContextMenuItems,
  handleContextMenuAction,
  handleDialogResult,
  runCreateBranch,
  isCheckoutOverwriteError,
};
