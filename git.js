// Git operations via hecaton host API (exec_process, fs_*)
// No direct child_process or fs usage — all operations go through host permission system.

const { t } = require('./i18n');
const perms = require('./permissions');
const nodePath = require('path');
const coordinate = require('./coordinate');
const gitProcess = require('./git-process');
const { readRebaseProgress } = require('./rebase-progress');

// Hecaton's process.exec `ok` flag means that the host successfully started and
// waited for the process. Git command success is reported separately through
// exit_code (legacy hosts may omit it).
function gitProcessSucceeded(result) {
  if (!result || !result.ok || result.__rpcError || result.error || result.error_code) return false;
  const exitCode = result.exit_code !== undefined
    ? result.exit_code
    : (result.code !== undefined ? result.code : null);
  return exitCode === null || exitCode === 0;
}

// 이 파일의 모든 읽기는 여기를 지난다. 마감 없이 돌고, 같은 조회는 합쳐지고, 끊을 수 있다
// (git-process.js "읽기 실행의 단일 창구"). 호출부가 넘기는 timeout_ms 는 스트리밍을 못 쓰는
// 호스트에서 exec 로 내려갈 때만 쓰인다.
function readGit(params) {
  return gitProcess.read(params);
}

async function gitExec(args, cwd, timeout) {
  const result = await readGit({ program: 'git', args, cwd, timeout_ms: timeout || 5000 });
  if (result && result.ok) {
    return (result.stdout || '').replace(/\r\n/g, '\n');
  } else {
    return '';
  }
}

// gitExec은 실패(타임아웃/spawn 실패/비정상 종료)를 빈 출력으로 뭉갠다. "실제로 0건"과
// "명령이 실패해 아무것도 못 읽었다"를 구분해야 하는 호출자는 이 쪽을 쓴다.
// 예: for-each-ref가 실패했을 때 브랜치 목록을 빈 배열로 덮어쓰면 브랜치가 통째로 사라진다.
async function gitExecChecked(args, cwd, timeout) {
  const result = await readGit({ program: 'git', args, cwd, timeout_ms: timeout || 5000 });
  const ok = gitProcessSucceeded(result);
  const exitCode = result && result.exit_code !== undefined
    ? result.exit_code
    : (result && result.code !== undefined ? result.code : null);
  return { ok, text: ok ? (result.stdout || '').replace(/\r\n/g, '\n') : '', exitCode };
}

// 사용자가 결과를 기다리며 보고 있는 조회(히스토리 등)용 — 마감 시간이 없다.
//
// exec + timeout_ms 는 느린 조회를 빠르게 만들지 못하고 한 일을 버리기만 한다: 2026-11-10
// 실측으로 정리가 밀린 저장소의 log 가 86초 걸렸는데, 30초에 죽이고 다음 갱신 때 처음부터
// 다시 도는 일을 반복해 끝내 한 번도 완주하지 못했다. 그 타임아웃은 호스트 큐에서 기다린
// 시간까지 센다. 그래서 여기서는 끝날 때까지 두고, 대신 호출부가 걸린 시간을 보여 주고
// cancel() 로 끊을 수 있게 한다.
//
// 반환: { promise, cancel, startedAt }. promise 는 { ok, text, exitCode, cancelled } 로 풀린다.
// 스트리밍을 못 쓰는 호스트에서는 종전의 exec 로 내려간다 — 읽기는 도중에 끊겨도 남는 것이
// 없어 쓰기와 달리 폴백이 안전하다. 그때의 마감은 legacyTimeout 이고 cancel 은 아무 일도 않는다.
function gitReadJob(args, cwd, legacyTimeout) {
  const job = gitProcess.readJob({ program: 'git', args, cwd, timeout_ms: legacyTimeout || 5000 });
  return {
    startedAt: job.startedAt,
    cancel: () => job.cancel(),
    promise: job.promise.then(result => {
      const ok = gitProcessSucceeded(result);
      const exitCode = result && result.exit_code !== undefined ? result.exit_code : null;
      return {
        ok,
        text: ok ? (result.stdout || '').replace(/\r\n/g, '\n') : '',
        exitCode,
        cancelled: !!(result && result.cancelled),
      };
    }, () => ({ ok: false, text: '', exitCode: null, cancelled: false })),
  };
}

async function git(args, cwd, timeout) {
  const result = await readGit({ program: 'git', args, cwd, timeout_ms: timeout || 5000 });
  if (!result || !result.ok) {
    const err = new Error(result ? result.error || 'git failed' : t('git.execProcessFailed'));
    err.stderr = result ? (result.stderr || '') : '';
    err.stdout = result ? (result.stdout || '') : '';
    if (result && result.stdout) return result.stdout.replace(/\r\n/g, '\n');
    throw err;
  }
  return (result.stdout || '').replace(/\r\n/g, '\n');
}

async function gitResult(args, cwd, timeout) {
  return await readGit({ program: 'git', args, cwd, timeout_ms: timeout || 5000 });
}

const PATHSPEC_ARG_BUDGET = 16000;
const PATHSPEC_FILE_THRESHOLD = 512;
let pathspecSequence = 0;
const MAX_GIT_ERROR_DETAIL = 3500;

function resultText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (value.message) return String(value.message);
  try { return JSON.stringify(value); } catch { return String(value); }
}

function isLongPathFailure(message) {
  // Git for Windows can skip a whole directory with only a warning and exit 0.
  // Remote errors and Unix filename limits cannot be fixed by core.longpaths.
  return process.platform === 'win32'
    && /^(?:warning:|error:|fatal:)[^\n]*\b(?:filename|file name|path|pathname) (?:is )?too long\b/im.test(message);
}

// git stash 는 intent-to-add(git add -N) 항목을 저장하지 못한다. 내용이 인덱스에 없는 항목을
// 트리로 옮기다 "not uptodate. Cannot merge." 로 막힌다. 로컬 변경을 먼저 stash 해 두는
// merge(fast-forward 가 아닐 때)·autostash 도 같은 자리에서 멈추므로 머지 충돌처럼 읽힌다.
// git 은 첫 항목 하나만 알려 주므로 전체 목록은 gitIntentToAddPaths 로 다시 읽는다.
function intentToAddFailurePath(message) {
  const text = String(message || '');
  if (!/^Cannot save the current worktree state$/m.test(text)) return null;
  const entry = text.match(/^error: Entry '(.+)' not uptodate\. Cannot merge\.$/m);
  return entry ? entry[1] : null;
}

function truncateGitDetail(text) {
  if (text.length <= MAX_GIT_ERROR_DETAIL) return text;  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
  const half = Math.floor((MAX_GIT_ERROR_DETAIL - 40) / 2);
  return text.substring(0, half) + t('git.outputTruncated') + text.substring(text.length - half);  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
}

function formatGitFailure(result, fallback) {
  const errorText = resultText(result && result.error);
  const errorCodeText = resultText(result && result.error_code);
  const rpcErrorText = resultText(result && result.__rpcError);
  const stderrText = resultText(result && result.stderr);
  const stdoutText = resultText(result && result.stdout);
  const combined = [errorText, errorCodeText, rpcErrorText, stderrText, stdoutText]
    .filter(Boolean)
    .join('\n')
    .replace(/\r\n?/g, '\n')
    .trim();

  let lines = combined.split('\n').map(line => line.trimEnd()).filter(Boolean);
  const nonWarnings = lines.filter(line => !/^warning:/i.test(line) || isLongPathFailure(line));
  if (nonWarnings.length > 0) lines = nonWarnings;
  // Keep actionable errors ahead of long logs so truncation retains the reason.
  // Leave short and wrapped multiline diagnostics in their original order.
  if (lines.join('\n').length > MAX_GIT_ERROR_DETAIL) {
    const isReason = line => isLongPathFailure(line) || /^remote:\s*(?:error:|fatal:)/i.test(line);
    lines = [...lines.filter(isReason), ...lines.filter(line => !isReason(line))];
  }

  const exitCode = result && (result.exit_code !== undefined ? result.exit_code : result.code);
  let detail = lines.join('\n').trim();
  if (!detail && exitCode !== undefined && exitCode !== null) detail = t('git.gitExitedWithCode') + exitCode + '.';
  if (!detail) detail = t('git.gitDidNotReturnErrorMessage');
  detail = truncateGitDetail(detail);

  let message = fallback + ':\n' + detail;
  if ((result && result.timed_out) || /timed?\s*out|timeout/i.test(combined)) {
    const reported = combined.match(/(?:after|exceeded)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|seconds?|s)\b/i);
    const seconds = reported ? Number(reported[1]) / (/^m/i.test(reported[2]) ? 1000 : 1)
      : result && result.timed_out && result.timeout_ms > 0 ? result.timeout_ms / 1000 : null;
    message += seconds !== null
      ? t('git.commandTimedOut', { seconds })
      : t('git.commandTimedOutUnknown');
  } else if (/index\.lock|another git process seems to be running/i.test(combined)) {
    message += t('git.anotherGitProcessMayStillUsing')
      + t('git.useUnlockButtonOnlyAfterConfirming');
  }
  return message;
}

// All writes use event-driven execution without a wall-clock deadline.
async function gitMutationResult(args, cwd) {
  try {
    return await gitProcess.run({ program: 'git', args, cwd });
  } catch (e) {
    return { ok: false, error: e, stderr: e && e.stderr, stdout: e && e.stdout };
  }
}

async function gitMutation(args, cwd, fallback) {
  const result = await gitMutationResult(args, cwd);
  const skippedLongPath = isLongPathFailure(resultText(result && result.stderr));
  return gitProcessSucceeded(result) && !skippedLongPath ? null : formatGitFailure(result, fallback);
}

function unquoteGitPath(p) {
  if (p.length >= 2 && p[0] === '"' && p[p.length - 1] === '"') {
    const inner = p.slice(1, -1);
    const bytes = [];
    let i = 0;
    while (i < inner.length) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= '0' && next <= '7') {
          let oct = next;
          let j = i + 2;
          while (j < inner.length && j < i + 4 && inner[j] >= '0' && inner[j] <= '7') {
            oct += inner[j];
            j++;
          }
          bytes.push(parseInt(oct, 8));
          i = j;
        } else {
          // Flush pending bytes as UTF-8 before handling escape
          if (bytes.length > 0) {
            // Will be flushed at the end
          }
          switch (next) {
            case 'n': bytes.push(0x0A); break;
            case 't': bytes.push(0x09); break;
            case 'a': bytes.push(0x07); break;
            case 'b': bytes.push(0x08); break;
            case '\\': bytes.push(0x5C); break;
            case '"': bytes.push(0x22); break;
            default: bytes.push(next.charCodeAt(0)); break;
          }
          i += 2;
        }
      } else {
        bytes.push(inner.charCodeAt(i));
        i++;
      }
    }
    return Buffer.from(bytes).toString('utf8');
  }
  return p;
}

// `.git` 이름만 있는 디렉터리는 저장소가 아니다. 이 플러그인의 공유 캐시처럼 다른
// 프로그램이 `.git/<name>`을 만들어 둔 경우도 있으므로 HEAD까지 있어야 실제 Git
// 디렉터리로 인정한다. linked worktree/submodule의 `.git` 파일도 가리키는 디렉터리의
// HEAD를 같은 방식으로 확인한다.
async function gitDirFromDiskMarker(workTreeDir) {
  const dotGit = nodePath.join(workTreeDir, '.git');
  let marker;
  try {
    marker = await hecaton.fs.stat({ path: dotGit });
  } catch {
    return '';
  }
  if (!marker || !marker.exists) return '';

  let gitDir = '';
  if (marker.is_dir) {
    gitDir = dotGit;
  } else {
    try {
      const res = await hecaton.fs.read_file({ path: dotGit });
      const content = typeof res === 'string' ? res : (res && res.content) ? res.content : '';
      const match = content.match(/^gitdir:\s*(.+)\s*$/i);
      if (!match) return '';
      gitDir = nodePath.resolve(workTreeDir, match[1].trim());
    } catch {
      return '';
    }
  }

  try {
    const head = await hecaton.fs.stat({ path: nodePath.join(gitDir, 'HEAD') });
    return head && head.exists && !head.is_dir ? gitDir : '';
  } catch {
    return '';
  }
}

// git dir 에서 공용 git dir(--git-common-dir)을 디스크만 보고 구한다. linked worktree 의 git dir
// 에는 공용 dir 을 가리키는 `commondir` 파일이 있고(git 이 직접 쓰는 방식), 없으면 git dir 이
// 곧 공용 dir 이다. 창이 뜰 때마다 `rev-parse --git-dir --git-common-dir` 를 띄우지 않기 위한
// 것이다 — 그 명령은 창 열 개가 한꺼번에 뜨는 구간에서 건당 0.5초 안팎이었다(실측).
// 판단할 수 없으면 '' — 호출부가 rev-parse 로 넘어간다.
async function commonDirFromDisk(gitDir) {
  if (!gitDir) return '';
  let res;
  try {
    res = await hecaton.fs.read_file({ path: nodePath.join(gitDir, 'commondir') });
  } catch {
    // 파일이 없을 때 예외를 던지는 호스트 — 있는지부터 확인한다.
    res = null;
  }
  const content = (typeof res === 'string' ? res : (res && res.content) ? res.content : '').trim();
  if (content) {
    const common = nodePath.resolve(gitDir, content);
    try {
      const head = await hecaton.fs.stat({ path: nodePath.join(common, 'HEAD') });
      return head && head.exists && !head.is_dir ? common : '';
    } catch { return ''; }
  }
  // 내용이 비었다: 파일이 없거나(= 공용 dir 자신) 읽기에 실패했다. 둘을 가른다.
  try {
    const marker = await hecaton.fs.stat({ path: nodePath.join(gitDir, 'commondir') });
    if (!marker) return '';
    return marker.exists ? '' : gitDir;
  } catch { return ''; }
}

async function findGitDirFromDisk(cwd) {
  if (!cwd) return '';
  let probe;
  try {
    probe = nodePath.resolve(cwd);
  } catch {
    return '';
  }
  while (probe) {
    const gitDir = await gitDirFromDiskMarker(probe);
    if (gitDir) return gitDir;
    const parent = nodePath.dirname(probe);
    if (!parent || parent === probe) break;
    probe = parent;
  }
  return '';
}

// git이 뱉는 파일 경로(status/diff-files/ls-files)는 항상 저장소 루트 기준인데,
// pathspec은 실행 cwd 기준으로 해석된다. 하위 디렉터리에서 열면 두 기준이 어긋나
// 목록에 보이는 경로를 그대로 넘기는 stage/discard/diff가 전부 빗나간다
// ("error: pathspec 'frontend/package.json' did not match any file(s) known to git").
// 저장소를 열 때 워크트리 루트로 cwd를 맞춰 두 기준을 일치시킨다.
// .git이 디렉터리면 일반 저장소, 파일이면 linked worktree/submodule — 어느 쪽이든
// .git을 품은 디렉터리가 워크트리 루트다. 디스크 탐색을 먼저 하는 이유는 시작 경로에서
// git spawn을 늘리지 않기 위해서고, 못 찾은 경우(GIT_WORK_TREE 등)에만 git에 물어본다.
// 끝까지 확정하지 못하면(bare 저장소, 저장소 아님) 원래 경로를 그대로 둔다.
async function resolveWorkTreeRoot(cwd) {
  if (!cwd) return cwd;
  let dir;
  try {
    dir = nodePath.resolve(cwd);
  } catch {
    return cwd;
  }
  let probe = dir;
  while (probe) {
    if (await gitDirFromDiskMarker(probe)) return probe;
    const parent = nodePath.dirname(probe);
    if (!parent || parent === probe) break;
    probe = parent;
  }
  const top = (await gitExec(['--no-optional-locks', 'rev-parse', '--show-toplevel'], cwd)).trim();
  if (!top) return cwd;
  try {
    return nodePath.resolve(top);
  } catch {
    return top;
  }
}

async function gitIsRepo(cwd) {
  const result = await readGit({ program: 'git', args: ['rev-parse', '--is-inside-work-tree'], cwd, timeout_ms: 5000 });
  if (gitProcessSucceeded(result)) return true;
  // Provide diagnostic detail for troubleshooting
  const detail = {};
  // Dump raw result for diagnosis
  detail.error = 'raw: ' + JSON.stringify(result);  // i18n-ok: 진단 필드 이름(개발자용)
  if (result && result.__rpcError) {
    detail.error = 'RPC error: ' + (result.__rpcError.message || JSON.stringify(result.__rpcError));  // i18n-ok: 진단 필드 이름(개발자용)
  } else if (result) {
    if (result.error) detail.error = result.error;
    if (result.stderr) detail.stderr = result.stderr;
    if (result.exit_code !== undefined) detail.exit_code = result.exit_code;
  } else {
    detail.error = t('git.execProcessReturnedNull');
  }
  if (detail.error && /not found|cannot find|no such file|ENOENT/i.test(detail.error)) {
    detail.notFound = true;
  }
  return detail;
}

async function gitBranch(cwd) {
  try {
    return (await git(['branch', '--show-current'], cwd)).trim() || t('git.headDetached');
  } catch {
    return '???';
  }
}

// git-gui 방식: git status 대신 diff-index + diff-files + ls-files 분리
// - diff-index/diff-files는 index lock 불필요, 빠름
// - ls-files --others는 gui.displayuntracked 설정으로 조건부 실행
// - gui.maxfilesdisplayed로 표시 한도 제한 (untracked 우선 제외)

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf899d15363bf59a8';

function parseDiffOutput(raw) {
  const files = [];
  if (!raw) return files;
  const parts = raw.split('\0');
  let i = 0;
  while (i < parts.length) {
    const meta = parts[i];
    if (!meta || meta[0] !== ':') { i++; continue; }
    // :old_mode new_mode old_hash new_hash status
    const fields = meta.substring(1).split(/\s+/);
    const statusField = fields[4] || '';
    const status = statusField[0] || '?';
    i++;
    const file = parts[i] || '';
    i++;
    if (status === 'R' || status === 'C') {
      const newFile = parts[i] || '';
      i++;
      files.push({ status, file: newFile });
    } else {
      files.push({ status, file });
    }
  }
  return files;
}

function parseLsFilesOutput(raw) {
  if (!raw) return [];
  return raw.split('\0').filter(p => p).map(file => {
    // 디렉토리 끝의 / 제거
    if (file.endsWith('/')) file = file.slice(0, -1);
    return { file };
  });
}

function parseStatusBranchHeader(header) {
  const text = (header || '').trim();
  if (!text) return '';
  const noCommits = text.match(/^No commits yet on (.+)$/);
  if (noCommits) return noCommits[1].trim();
  if (text.startsWith('HEAD ')) return '';
  return text.split('...')[0].replace(/\s+\[.*\]$/, '').trim();
}

function parseStatusPorcelain(raw, includeIgnored) {
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const ignored = [];
  let branch = '';
  if (!raw) return { staged, unstaged, untracked, ignored, branch };

  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    if (rec.startsWith('## ')) {
      branch = parseStatusBranchHeader(rec.substring(3));
      continue;
    }

    const x = rec[0];
    const y = rec[1];
    const file = rec.substring(3);
    if (!file) continue;

    if (x === '?' && y === '?') {
      untracked.push({ file });
      continue;
    }
    if (x === '!' && y === '!') {
      if (includeIgnored) ignored.push({ file });
      continue;
    }

    // In -z porcelain v1, rename/copy records are "XY new\0old\0".
    if ((x === 'R' || x === 'C') && i + 1 < parts.length) i++;

    const unmerged = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    if (unmerged) {
      unstaged.push({ status: 'U', file });
      continue;
    }

    if (x && x !== ' ') staged.push({ status: x, file });
    if (y && y !== ' ') unstaged.push({ status: y, file });
  }

  return { staged, unstaged, untracked, ignored, branch };
}

async function gitStatusPorcelain(cwd, opts = {}) {
  const showUntracked = opts.displayUntracked !== false;
  const includeIgnored = opts.includeIgnored === true;
  const maxFiles = opts.maxFilesDisplayed || 0;
  const statusTimeout = opts.timeout || 15000;
  const args = [
    '--no-optional-locks',
    'status',
    '--porcelain=v1',
    '-z',
    showUntracked ? '--untracked-files=normal' : '--untracked-files=no',
  ];
  if (opts.includeBranch === true) args.push('--branch');
  if (showUntracked && includeIgnored) args.push('--ignored');

  const result = await readGit({ program: 'git', args, cwd, timeout_ms: statusTimeout });
  if (!gitProcessSucceeded(result)) {
    if (opts.nullOnError) return null;
    return { staged: [], unstaged: [], untracked: [], ignored: [], branch: '' };
  }
  return statusSnapshotFromOutput(result.stdout, { includeIgnored, maxFilesDisplayed: maxFiles, displayUntracked: showUntracked });
}

// status 출력(--porcelain=v1 -z)을 목록 스냅샷으로 바꾼다. 직접 조회한 결과와 감시 폴링이
// 이미 읽어 둔 출력이 같은 규칙(표시 상한, untrackedComplete)을 거치도록 한 곳에 둔다.
function statusSnapshotFromOutput(stdout, opts = {}) {
  const showUntracked = opts.displayUntracked !== false;
  const maxFiles = opts.maxFilesDisplayed || 0;
  const snapshot = parseStatusPorcelain((stdout || '').replace(/\r\n/g, '\n'), opts.includeIgnored === true);
  let truncated = false;
  if (maxFiles > 0) {
    const trackedCount = snapshot.staged.length + snapshot.unstaged.length;
    const untrackedLimit = Math.max(0, maxFiles - trackedCount);
    if (snapshot.untracked.length > untrackedLimit) {
      snapshot.untracked = snapshot.untracked.slice(0, untrackedLimit);
      truncated = true;
    }
  }
  // 목록이 저장소의 "전부"인지 — Stage All 이 경로를 지정해도 되는지 판단한다.
  snapshot.untrackedComplete = showUntracked && !truncated;
  return snapshot;
}

// 정해진 파일들의 상태만 읽는다. 스테이징·언스테이지 직후의 갱신용이다 — 바뀐 것은 방금
// 건드린 경로뿐이라 저장소 전체를 다시 훑을 이유가 없다. 무시 패턴 5,447개 워크트리에서
// 전체 status 3.1초, 같은 82개 파일만 44ms(실측).
// 폴더 항목(dir/)은 받지 않는다: 폴더를 넘기면 git 이 그 안을 무시 패턴과 대조해 전체
// 조회만큼 걸린다(같은 워크트리 폴더 24개 3.9초). 명령줄 한 번에 다 실리지 않으면 스테이징
// (gitAddExplicitFiles)과 같은 예산으로 나눠 읽는다 — 82개가 두 번에 나뉘었다. 그래도 너무
// 많으면 null(전체 조회가 낫다).
const STATUS_PATH_MAX_BATCHES = 8;

function statusPathBatches(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return null;
  const batches = [];
  let current = [], size = 256;
  for (const file of paths) {
    if (typeof file !== 'string' || !file || file.endsWith('/')) return null;
    const cost = file.length * 4 + 3;
    if (current.length > 0 && size + cost > PATHSPEC_ARG_BUDGET) { batches.push(current); current = []; size = 256; }
    current.push(file);
    size += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches.length <= STATUS_PATH_MAX_BATCHES ? batches : null;
}

function statusPathsFit(paths) {
  return statusPathBatches(paths) !== null;
}

async function gitStatusPaths(cwd, paths, opts = {}) {
  const batches = statusPathBatches(paths);
  if (!batches) return null;
  const merged = { staged: [], unstaged: [], untracked: [], ignored: [], branch: '' };
  for (const batch of batches) {
    const result = await readGit({
      program: 'git',
      args: ['--no-optional-locks', '--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--', ...batch],
      cwd,
      timeout_ms: opts.timeout || 15000,
    });
    if (!gitProcessSucceeded(result)) return null;
    const part = parseStatusPorcelain((result.stdout || '').replace(/\r\n/g, '\n'), false);
    merged.staged.push(...part.staged);
    merged.unstaged.push(...part.unstaged);
    merged.untracked.push(...part.untracked);
  }
  return merged;
}

async function gitStatusSplit(cwd, opts = {}) {
  const showUntracked = opts.displayUntracked !== false;
  const includeIgnored = opts.includeIgnored === true;
  const maxFiles = opts.maxFilesDisplayed || 0;
  const statusTimeout = opts.timeout || 15000;

  // HEAD 존재 여부 확인 → diff-index 대상 결정
  const headRef = await gitExec(['--no-optional-locks', 'rev-parse', '--verify', 'HEAD'], cwd);
  const diffTarget = headRef.trim() || EMPTY_TREE;

  // 1단계: 빠른 명령 병렬 실행
  const promises = [
    gitExecChecked(['--no-optional-locks', 'diff-index', '--cached', '-z', diffTarget], cwd, statusTimeout),
    gitExecChecked(['--no-optional-locks', 'diff-files', '-z'], cwd, statusTimeout),
  ];
  // untracked/ignored는 조건부
  if (showUntracked) {
    promises.push(gitExecChecked(['--no-optional-locks', 'ls-files', '--others', '--directory', '--no-empty-directory', '-z', '--exclude-standard'], cwd, statusTimeout));
    if (includeIgnored) {
      promises.push(gitExecChecked(['--no-optional-locks', 'ls-files', '--others', '--ignored', '--directory', '--no-empty-directory', '-z', '--exclude-standard'], cwd, statusTimeout));
    }
  }

  const checked = await Promise.all(promises);
  // 실패·시간 초과한 명령의 빈 출력을 "변경 없음"으로 읽지 않는다.
  if (opts.nullOnError && checked.some(r => !r.ok)) return null;
  const results = checked.map(r => r.text);
  const staged = parseDiffOutput(results[0]);
  const unstaged = parseDiffOutput(results[1]);
  let untracked = showUntracked ? parseLsFilesOutput(results[2]) : [];
  let ignored = showUntracked && includeIgnored ? parseLsFilesOutput(results[3]) : [];

  // maxFilesDisplayed 적용 — git-gui처럼 untracked 파일부터 제한
  let truncated = false;
  if (maxFiles > 0) {
    const trackedCount = staged.length + unstaged.length;
    const untrackedLimit = Math.max(0, maxFiles - trackedCount);
    if (untracked.length > untrackedLimit) {
      untracked = untracked.slice(0, untrackedLimit);
      truncated = true;
    }
  }

  return { staged, unstaged, untracked, ignored, untrackedComplete: showUntracked && !truncated };
}

// 하위 호환: 기존 gitStatus도 유지 (git-gui 방식으로 내부 변경)
async function gitStatus(cwd) {
  return gitStatusSplit(cwd);
}

async function gitDiff(cwd, file, isStaged) {
  try {
    const args = ['diff'];
    if (isStaged) args.push('--cached');
    args.push('--', file);
    return await git(args, cwd);
  } catch {
    return '';
  }
}

async function gitDiffUntracked(cwd, file) {
  try {
    return await git(['diff', '--no-index', '--', '/dev/null', file], cwd);
  } catch {
    return '';
  }
}

async function gitStage(cwd, file) {
  return await gitIndexPaths(cwd, [file], true, t('git.couldNotStage') + file);
}

// unstage는 커밋 하나 없는 저장소(unborn HEAD)에서도 동작해야 한다.
// 'restore --staged'나 'reset HEAD'는 HEAD를 해석하지 못해 fatal로 죽으므로,
// HEAD를 생략한 'reset'을 쓴다. HEAD가 있으면 'reset HEAD'와 동작이 같고,
// 없으면 인덱스에서 항목을 지워 untracked로 되돌린다. 워킹트리는 어느 쪽이든 그대로다.
async function gitUnstage(cwd, file) {
  return await gitIndexPaths(cwd, [file], false, t('git.couldNotUnstage') + file);
}

// paths 는 상태 목록에 보이는 변경 전부(추적 파일 변경 + 추적하지 않는 항목)다. 경로 없이
// `add -A` 를 부르면 git 이 워크트리 전체를 끝까지 훑는다. 무시 패턴에 예외(!)가 많고
// 무시된 파일이 많은 워크트리(5,447개 예외 패턴, 무시 파일 약 12만 개)에서는 그 탐색만
// 21.8초였고, 같은 변경 82개 경로로 제한하면 40ms 였다(실측). 목록이 전부라고 확신할 수
// 없으면(추적하지 않는 파일을 숨기거나 목록 상한에서 잘린 경우) paths 를 주지 않고 예전처럼
// git 이 직접 찾게 한다.
async function gitStageAll(cwd, paths) {
  if (Array.isArray(paths) && paths.length > 0) {
    return await gitIndexPaths(cwd, paths, 'all', t('git.couldNotStageAllFiles'));
  }
  // Never force ignored files into the index. `-f -A` can unexpectedly walk
  // large ignored trees such as node_modules/.venv and make Stage All needlessly slow.
  return await gitMutation(['add', '-A'], cwd, t('git.couldNotStageAllFiles'));
}

async function gitUnstageAll(cwd) {
  return await gitMutation(['reset', '--quiet', '--no-refresh'], cwd, t('git.couldNotUnstageAllFiles'));
}

async function gitCommit(cwd, message) {
  return gitMutation(['commit', '-m', message], cwd, t('git.commitFailed'));
}

// git rev-parse --git-dir 절대경로 해석 (worktree 포함)
async function resolveGitDirAbs(cwd) {
  try {
    const gitDir = (await git(['rev-parse', '--git-dir'], cwd)).trim();
    if (!gitDir) return '';
    const sep = (typeof process !== 'undefined' && process.platform === 'win32') ? '\\' : '/';
    const isAbsolute = gitDir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(gitDir);
    return isAbsolute ? gitDir : (cwd + sep + gitDir);
  } catch {
    return '';
  }
}

async function gitStashRefs(cwd) {
  try {
    const raw = (await git(['stash', 'list', '--format=%H\t%h\t%gd'], cwd)).trim();
    if (!raw) return [];
    return raw.split('\n').map(line => {
      const parts = line.split('\t');
      return { hash: parts[0], shortHash: parts[1], ref: parts[2] };
    });
  } catch {
    return [];
  }
}

async function gitShowRef(cwd, ref) {
  try {
    return await git(['show', ref], cwd);
  } catch {
    return '';
  }
}

async function gitStashDiff(cwd, ref) {
  try {
    return await git(['stash', 'show', '-p', ref], cwd);
  } catch {
    return '';
  }
}

async function gitOperationState(cwd) {
  try {
    const gitDir = await resolveGitDirAbs(cwd);
    if (!gitDir) return null;
    // Use path separators that work cross-platform
    const sep = (typeof process !== 'undefined' && process.platform === 'win32') ? '\\' : '/';
    const base = gitDir;
    // Check rebase-merge via fs_stat
    const rebaseMerge = base + sep + 'rebase-merge';
    const rmStat = await hecaton.fs.stat({ path: rebaseMerge });
    if (rmStat && rmStat.exists && rmStat.is_dir) {
      return { type: 'rebase-merge', ...await readRebaseProgress(rebaseMerge) };
    }
    // Check rebase-apply
    const rebaseApply = base + sep + 'rebase-apply';
    const raStat = await hecaton.fs.stat({ path: rebaseApply });
    if (raStat && raStat.exists && raStat.is_dir) {
      return { type: 'rebase-apply', ...await readRebaseProgress(rebaseApply, true) };
    }
    // Check merge
    const mergeHead = base + sep + 'MERGE_HEAD';
    const mhStat = await hecaton.fs.stat({ path: mergeHead });
    if (mhStat && mhStat.exists) return { type: 'merge' };
    // Check cherry-pick
    const cherryHead = base + sep + 'CHERRY_PICK_HEAD';
    const chStat = await hecaton.fs.stat({ path: cherryHead });
    if (chStat && chStat.exists) return { type: 'cherry-pick' };
    // Check revert
    const revertHead = base + sep + 'REVERT_HEAD';
    const rvStat = await hecaton.fs.stat({ path: revertHead });
    if (rvStat && rvStat.exists) return { type: 'revert' };
  } catch { /* not in operation */ }
  return null;
}
const gitRebaseState = gitOperationState; // backward compat

async function gitRunOrError(args, cwd, errorMsg) {
  return gitMutation(args, cwd, errorMsg);
}

async function gitCheckoutOurs(cwd, file) { return await gitRunOrError(['checkout', '--ours', '--', file], cwd, t('git.checkoutOursFailed')); }
async function gitCheckoutTheirs(cwd, file) { return await gitRunOrError(['checkout', '--theirs', '--', file], cwd, t('git.checkoutTheirsFailed')); }

async function gitRebase(cwd, ref) { return await gitRunOrError(['rebase', ref], cwd, t('git.rebaseFailed')); }
async function gitRebaseContinue(cwd) { return await gitRunOrError(['-c', 'core.editor=true', 'rebase', '--continue'], cwd, t('git.rebaseContinueFailed')); }
async function gitRebaseAbort(cwd) { return await gitRunOrError(['rebase', '--abort'], cwd, t('git.rebaseAbortFailed')); }
async function gitRebaseSkip(cwd) { return await gitRunOrError(['-c', 'core.editor=true', 'rebase', '--skip'], cwd, t('git.rebaseSkipFailed')); }
async function gitMergeContinue(cwd) { return await gitRunOrError(['commit', '--no-edit'], cwd, t('git.mergeCommitFailed')); }
async function gitMergeAbort(cwd) { return await gitRunOrError(['merge', '--abort'], cwd, t('git.mergeAbortFailed')); }
async function gitCherryPickContinue(cwd) { return await gitRunOrError(['-c', 'core.editor=true', 'cherry-pick', '--continue'], cwd, t('git.cherryPickContinueFailed')); }
async function gitCherryPickAbort(cwd) { return await gitRunOrError(['cherry-pick', '--abort'], cwd, t('git.cherryPickAbortFailed')); }
async function gitCherryPickSkip(cwd) { return await gitRunOrError(['-c', 'core.editor=true', 'cherry-pick', '--skip'], cwd, t('git.cherryPickSkipFailed')); }
async function gitRevertContinue(cwd) { return await gitRunOrError(['-c', 'core.editor=true', 'revert', '--continue'], cwd, t('git.revertContinueFailed')); }
async function gitRevertAbort(cwd) { return await gitRunOrError(['revert', '--abort'], cwd, t('git.revertAbortFailed')); }
async function gitRevertSkip(cwd) { return await gitRunOrError(['-c', 'core.editor=true', 'revert', '--skip'], cwd, t('git.revertSkipFailed')); }

async function gitLogCommits(cwd, extraRefs, maxCount) {
  try {
    const args = ['log', '--all', '--topo-order', '--format=%x01%H%x00%P%x00%D%x00%an%x00%aI%x00%cn%x00%cI%x00%B'];
    if (extraRefs && extraRefs.length > 0) args.push(...extraRefs);
    if (maxCount) args.push('-' + maxCount);
    const raw = (await git(args, cwd, 30000)).replace(/\r/g, '').trim();
    if (!raw) return [];
    return raw.split('\x01').filter(r => r.trim()).map(record => {
      const trimmed = record.trim();
      const parts = [];
      let pos = 0;
      for (let i = 0; i < 7; i++) {
        const next = trimmed.indexOf('\x00', pos);
        if (next === -1) break;
        parts.push(trimmed.substring(pos, next));
        pos = next + 1;
      }
      parts.push(trimmed.substring(pos));
      const fullBody = (parts[7] || '').trim();
      const firstLine = fullBody.split('\n')[0];
      return {
        hash: parts[0] || '',
        parents: parts[1] ? parts[1].split(' ') : [],
        refs: parts[2] || '',
        authorName: parts[3] || '',
        authorDate: parts[4] || '',
        committerName: parts[5] || '',
        committerDate: parts[6] || '',
        subject: firstLine.replace(/[\r\n]/g, ''),
        body: fullBody,
      };
    });
  } catch {
    return [];
  }
}

// Split an upstream ref such as "origin/hecaton/render" into its remote and
// branch parts. Remote names never contain '/' but branch names do, so match
// against the known remotes first and fall back to the leading segment.
function splitUpstreamRef(upstream, remotes) {
  if (!upstream) return { remote: '', branch: '' };
  for (const r of (remotes || [])) {
    if (r && upstream.startsWith(r + '/')) return { remote: r, branch: upstream.substring(r.length + 1) };
  }
  const idx = upstream.indexOf('/');
  if (idx < 0) return { remote: '', branch: upstream };
  return { remote: upstream.substring(0, idx), branch: upstream.substring(idx + 1) };
}

// upstream 대비 밀림/뒤처짐은 track(개수)과 trackshort(방향)를 함께 읽는다.
// track 문자열("[ahead 2, behind 1]")은 로케일에 따라 번역될 수 있어 숫자만 뽑고,
// 어느 쪽이 ahead인지는 번역되지 않는 trackshort(>, <, <>, =)로 판별한다.
function parseUpstreamTrack(track, trackShort) {
  const info = { ahead: 0, behind: 0, gone: false };
  if (!track && !trackShort) return info;
  if (/\bgone\b/.test(track)) { info.gone = true; return info; }
  const nums = (track.match(/\d+/g) || []).map(Number);
  if (trackShort === '>') info.ahead = nums[0] || 0;
  else if (trackShort === '<') info.behind = nums[0] || 0;
  else if (trackShort === '<>') { info.ahead = nums[0] || 0; info.behind = nums[1] || 0; }
  return info;
}

async function gitBranches(cwd) {
  try {
    const raw = (await git(['branch', '--format=%(refname:short)\t%(HEAD)\t%(upstream:short)\t%(upstream:track)\t%(upstream:trackshort)'], cwd)).trim();
    if (!raw) return [];
    return raw.split('\n').map(line => {
      const parts = line.split('\t');
      const track = parseUpstreamTrack(parts[3] || '', parts[4] || '');
      return {
        name: parts[0],
        isCurrent: parts[1] === '*',
        upstream: parts[2] || '',
        ahead: track.ahead,
        behind: track.behind,
        upstreamGone: track.gone,
      };
    });
  } catch {
    return [];
  }
}

function normalizePathForCompare(path) {
  if (!path) return '';
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

// `worktree list --porcelain` 원문. 어느 워크트리에서 돌려도 같은 출력이라(현재 워크트리 표시가
// 없다) 저장소 단위로 공유할 수 있다 — 현재 워크트리 판정은 parseWorktreeList 가 cwd 로 한다.
// 실패하면 '' 다(정상 저장소는 최소 메인 워크트리 한 블록을 낸다).
async function gitWorktreeListRaw(cwd) {
  try {
    return (await git(['worktree', 'list', '--porcelain'], cwd)).replace(/\r/g, '').trim();
  } catch {
    return '';
  }
}

async function gitWorktrees(cwd) {
  return parseWorktreeList(await gitWorktreeListRaw(cwd), cwd);
}

function parseWorktreeList(text, cwd) {
  try {
    const raw = String(text || '').replace(/\r/g, '').trim();
    if (!raw) return [];
    const blocks = raw.split(/\n\s*\n/).filter(Boolean);
    const items = blocks.map((block, idx) => {
      const item = {
        path: '',
        head: '',
        branch: '',
        isCurrent: false,
        isMain: idx === 0,   // porcelain 출력의 첫 블록은 항상 메인 워크트리
        isDetached: false,
        isBare: false,
        isLocked: false,
        isPrunable: false,
      };
      for (const line of block.split('\n')) {
        if (line.startsWith('worktree ')) item.path = line.substring(9).trim();
        else if (line.startsWith('HEAD ')) item.head = line.substring(5).trim();
        else if (line.startsWith('branch ')) item.branch = line.substring(7).trim().replace(/^refs\/heads\//, '');
        else if (line === 'detached') item.isDetached = true;
        else if (line === 'bare') item.isBare = true;
        else if (line.startsWith('locked')) item.isLocked = true;
        else if (line.startsWith('prunable')) item.isPrunable = true;
      }
      return item;
    });
    return markCurrentWorktree(items, cwd);
  } catch {
    return [];
  }
}

// 목록에서 cwd 가 속한 워크트리에 isCurrent 를 붙인다(나머지는 false 로 되돌린다). 워크트리
// 목록 자체는 저장소 전체에 공통이고 "현재"만 창마다 다르다 — 저장소 단위로 공유한 목록을
// 각 창이 자기 것으로 바꿀 때도 쓴다.
function markCurrentWorktree(items, cwd) {
  const currentPath = normalizePathForCompare(cwd);
  // cwd가 워크트리 하위 디렉터리일 수 있으므로 가장 긴 경로 접두사를 현재 워크트리로 본다.
  let bestIdx = -1, bestLen = -1;
  for (let i = 0; i < items.length; i++) {
    items[i].isCurrent = false;
    const p = normalizePathForCompare(items[i].path);
    if (!p) continue;
    if ((currentPath === p || currentPath.startsWith(p + '/')) && p.length > bestLen) {
      bestLen = p.length;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0) items[bestIdx].isCurrent = true;
  return items;
}

async function gitReflogRecoveries(cwd, maxEntries, maxCandidates, maxDepth) {
  try {
    const entryLimit = maxEntries || 200;
    const candidateLimit = maxCandidates || 64;
    const depthLimit = maxDepth || 256;
    const raw = (await git([
      '--no-optional-locks',
      'reflog',
      '--all',
      '-n',
      String(entryLimit),
      '--format=%H%x00%gd%x00%gs',
    ], cwd, 30000)).replace(/\r/g, '').trim();
    if (!raw) return { hashes: [], refsByHash: {} };

    const refsByHash = {};
    const candidates = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const parts = line.split('\x00');
      const hash = (parts[0] || '').trim();
      if (!/^[0-9a-f]{40}$/i.test(hash)) continue;
      if (!refsByHash[hash]) {
        refsByHash[hash] = {
          selector: (parts[1] || '').trim(),
          subject: (parts[2] || '').trim(),
        };
        candidates.push(hash);
        if (candidates.length >= candidateLimit) break;
      }
    }
    if (candidates.length === 0) return { hashes: [], refsByHash: {} };

    const lostRaw = (await git([
      '--no-optional-locks',
      'rev-list',
      '--date-order',
      '--max-count',
      String(depthLimit),
      ...candidates,
      '--not',
      '--all',
    ], cwd, 30000)).replace(/\r/g, '').trim();
    if (!lostRaw) return { hashes: [], refsByHash: {} };

    const hashes = [];
    const seen = new Set();
    for (const hash of lostRaw.split('\n')) {
      if (hash && !seen.has(hash)) {
        seen.add(hash);
        hashes.push(hash);
      }
    }
    const filteredRefs = {};
    for (const hash of hashes) {
      if (refsByHash[hash]) filteredRefs[hash] = refsByHash[hash];
    }
    return { hashes, refsByHash: filteredRefs };
  } catch {
    return { hashes: [], refsByHash: {} };
  }
}

async function gitRemotes(cwd) {
  try {
    const raw = (await git(['remote'], cwd)).trim();
    if (!raw) return [];
    return raw.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

async function gitRemoteBranches(cwd) {
  try {
    const raw = (await git(['branch', '-r', '--format=%(refname:short)'], cwd)).trim();
    if (!raw) return [];
    return raw.split('\n').filter(b => !b.includes('/HEAD'));
  } catch {
    return [];
  }
}

async function gitCherryPick(cwd, ref) { return await gitRunOrError(['cherry-pick', ref], cwd, t('git.cherryPickFailed')); }
async function gitCherryPickNoCommit(cwd, ref) { return await gitRunOrError(['cherry-pick', '--no-commit', ref], cwd, t('git.cherryPickFailed')); }
async function gitRevert(cwd, ref) { return await gitRunOrError(['revert', '--no-edit', ref], cwd, t('git.revertFailed')); }
async function gitCheckoutRef(cwd, ref) { return await gitRunOrError(['checkout', ref], cwd, t('git.checkoutFailed')); }

async function gitCreateBranch(cwd, name, startPoint) {
  const args = ['checkout', '-b', name];
  if (startPoint) args.push(startPoint);
  return await gitRunOrError(args, cwd, t('git.createBranchFailed'));
}

async function gitCreateTag(cwd, name, ref) {
  try {
    const args = ['tag', name];
    if (ref) args.push(ref);
    return await gitMutation(args, cwd, t('git.createTagFailed'));
  } catch (e) {
    return e.stderr || e.message || t('git.createTagFailed');
  }
}

async function gitReset(cwd, ref) { return await gitRunOrError(['reset', '--hard', ref], cwd, t('git.resetFailed')); }
async function gitMerge(cwd, ref) { return await gitRunOrError(['merge', ref], cwd, t('git.mergeFailed')); }

async function gitAheadBehind(cwd) {
  try {
    const output = await git(['rev-list', '--left-right', '--count', '@{u}...HEAD'], cwd);
    const parts = output.trim().split(/\s+/);
    return { behind: parseInt(parts[0]) || 0, ahead: parseInt(parts[1]) || 0 };
  } catch {
    return { ahead: 0, behind: 0 };
  }
}

async function gitFetch(cwd) { return await gitRunOrError(['fetch', '--all', '--prune'], cwd, t('git.fetchFailed')); }
async function gitPull(cwd) { return await gitRunOrError(['pull'], cwd, t('git.pullFailed')); }
async function gitPush(cwd) { return await gitRunOrError(['push'], cwd, t('git.pushFailed')); }

// Async helpers — in Deno runner, exec_process is synchronous RPC,
// but we wrap in Promise to keep the same API for spinner-compatible callers.
async function gitAsyncWrap(args, cwd) {
  // Callers expect an error string. RPC exceptions must also reach their UI.
  return gitMutation(args, cwd, t('menu.operationFailed'));
}

async function gitCheckRebaseConflicts(cwd, targetRef) {
  // Use merge-tree to predict conflicts without actually rebasing
  // merge-tree --write-tree HEAD targetRef returns exit code 1 if there are conflicts
  const r = await gitMutationResult(['merge-tree', '--write-tree', 'HEAD', targetRef], cwd);
  if (!r || !r.ok) return { willConflict: false };
  if (r.exit_code === 0) return { willConflict: false };
  // Parse conflict info from stdout
  const stdout = (r.stdout || '').replace(/\r\n/g, '\n');
  const conflictFiles = [];
  const lines = stdout.split('\n');
  for (const line of lines) {
    const m = line.match(/^CONFLICT \([^)]+\): .* in (.+)$/);
    if (m) conflictFiles.push(m[1]);
    else if (line.startsWith('CONFLICT')) conflictFiles.push(line);
  }
  return { willConflict: true, files: conflictFiles };
}

// 원격이 여러 개면 --all은 하나씩 순서대로 돈다. 원격마다 연결 수립 비용이 그대로
// 붙으므로 병렬로 돌린다. git 2.36+ 에서 원격 fetch에 적용되고, 그 이전 버전은
// 옵션을 조용히 무시하거나 서브모듈에만 적용해 동작이 달라지지 않는다.
const FETCH_JOBS = 4;
// A second request waits briefly, then reports busy if the first is still
// running. It must not assume that a long transfer is stale and duplicate it.
const NETWORK_OP_WAIT_MS = 120000;
// fetch는 저장소 전체에 대한 작업이라 다른 인스턴스가 방금 끝냈으면 다시 돌릴 이유가
// 없다. 사용자가 버튼을 누른 직후 원격이 또 바뀌었을 가능성은 이 창 안에서는 무시한다.
const FETCH_REUSE_WINDOW_MS = 3000;

// 같은 저장소를 보는 인스턴스들이 네트워크 작업을 동시에 걸지 않도록 조율한다.
// 진행 중인 작업이 있으면 끝날 때까지 기다린다. 성공한 fetch만 재사용하고,
// push/pull은 기다린 뒤 자신의 명령을 실행해야 실제 결과를 알 수 있다.
async function runNetworkOp(op, reuseWindowMs, run) {
  let decision = 'run';
  try {
    decision = await coordinate.beginNetworkOp(op, reuseWindowMs);
  } catch { decision = 'run'; }

  if (decision === 'reuse') {
    await coordinate.endNetworkOp(op, true).catch(() => null);
    return null;
  }
  if (decision === 'inflight') {
    await coordinate.waitForNetworkOp(NETWORK_OP_WAIT_MS).catch(() => false);
    // Finishing someone else's operation does not mean OUR push succeeded.
    // Reuse only a successful fetch of the same kind; otherwise run our command.
    try { decision = await coordinate.beginNetworkOp(op, reuseWindowMs); }
    catch { decision = 'inflight'; }
    if (decision === 'reuse') {
      await coordinate.endNetworkOp(op, true).catch(() => null);
      return null;
    }
    if (decision === 'inflight') {
      await coordinate.endNetworkOp(op, false).catch(() => null);
      return t('git.networkOperationStillRunning');
    }
  }

  const stopHeartbeat = coordinate.keepNetworkOpAlive();
  let err = null;
  let threw = false;
  try {
    err = await run();
  } catch (e) {
    threw = true;
    err = formatGitFailure({ error: e, stderr: e && e.stderr, stdout: e && e.stdout }, t('menu.operationFailed'));
  } finally {
    await stopHeartbeat();
    await coordinate.endNetworkOp(op, !threw && !err).catch(() => null);
  }
  return err;
}

// 작업 이름은 fetch 의 범위마다 다르다 — 재사용 판정(coordinate.beginNetworkOp)이 이름이 같은
// 성공 기록만 받아 주기 때문이다. 예전에는 셋 다 'fetch' 여서, 다른 창이 리모트 하나나 브랜치
// 하나만 받은 직후(그 작업을 기다린 직후라면 거의 항상)의 전체 fetch 가 "방금 끝난 fetch" 로
// 판정되어 실행되지 않았다.
const FETCH_ALL_OP = 'fetch-all';
const FETCH_REMOTE_OP = 'fetch-remote';
const FETCH_REF_OP = 'fetch-ref';

async function gitFetchAsync(cwd) {
  return await runNetworkOp(FETCH_ALL_OP, FETCH_REUSE_WINDOW_MS,
    () => gitAsyncWrap(['fetch', '--all', '--prune', '--jobs=' + FETCH_JOBS], cwd));
}
// pull/push는 워크트리와 브랜치에 따라 결과가 달라 남의 실행 결과를 대신 쓸 수 없다.
// 겹쳤을 때 기다리기만 하고, reuse 창은 0으로 둔다.
async function gitPullAsync(cwd) {
  return await runNetworkOp('pull', 0, () => gitAsyncWrap(['pull'], cwd));
}
async function gitPushAsync(cwd) {
  return await runNetworkOp('push', 0, () => gitAsyncWrap(['push'], cwd));
}
async function gitRebaseAsync(cwd, ref) { return await gitAsyncWrap(['rebase', ref], cwd); }
// ref 가 이미 HEAD 의 조상이면 옮길 커밋이 없어 rebase 는 아무 일도 하지 않는다.
// 이때 git 은 "Current branch X is up to date." 를 stdout 에 찍고 exit 0 으로 끝내므로
// 호출부에서 성공과 구분되지 않는다. 실행 전에 미리 판별해 안내에 쓴다.
async function gitIsRebaseNoop(cwd, ref) {
  const r = await gitResult(['merge-base', '--is-ancestor', ref, 'HEAD'], cwd, 10000);
  return !!(r && r.ok && r.exit_code === 0);
}
async function gitRebaseContinueAsync(cwd) { return await gitAsyncWrap(['-c', 'core.editor=true', 'rebase', '--continue'], cwd); }
async function gitRebaseAbortAsync(cwd) { return await gitAsyncWrap(['rebase', '--abort'], cwd); }
async function gitRebaseSkipAsync(cwd) { return await gitAsyncWrap(['-c', 'core.editor=true', 'rebase', '--skip'], cwd); }
async function gitMergeAsync(cwd, ref) { return await gitAsyncWrap(['merge', ref], cwd); }
async function gitResetAsync(cwd, ref) { return await gitAsyncWrap(['reset', '--hard', ref], cwd); }
async function gitCheckoutRefAsync(cwd, ref) { return await gitAsyncWrap(['checkout', ref], cwd); }
async function gitCherryPickAsync(cwd, ref) { return await gitAsyncWrap(['cherry-pick', ref], cwd); }
async function gitCherryPickNoCommitAsync(cwd, ref) { return await gitAsyncWrap(['cherry-pick', '--no-commit', ref], cwd); }
async function gitRevertAsync(cwd, ref) { return await gitAsyncWrap(['revert', '--no-edit', ref], cwd); }
// includeUntracked: 새(추적 안 된) 파일까지 넣는다. 사용자가 누른 스태시는 켜고, 작업 앞뒤로 잠깐 치워 두는
// 자동 스태시(브랜치 생성·rebase)는 끈다 — 새 파일은 그 작업들을 막지 않으니 건드릴 이유가 없다.
async function gitStashSaveAsync(cwd, includeUntracked) { return await gitAsyncWrap(includeUntracked ? ['stash', 'push', '-u'] : ['stash', 'push'], cwd); }
async function gitCommitAsync(cwd, message) { return await gitAsyncWrap(['commit', '-m', message], cwd); }
// 일반 amend: staged 변경을 포함해 마지막 커밋을 재작성
async function gitCommitAmendAsync(cwd, message) { return await gitAsyncWrap(['commit', '--amend', '-m', message], cwd); }
// 메시지만 amend: staged 변경은 그대로 두고 메시지만 교체 (--amend --only, pathspec 없음)
async function gitCommitAmendMessageOnlyAsync(cwd, message) { return await gitAsyncWrap(['commit', '--amend', '--only', '-m', message], cwd); }
async function gitResetModeAsync(cwd, ref, mode) {
  const m = mode === 'soft' || mode === 'mixed' || mode === 'hard' ? mode : 'mixed';
  return await gitAsyncWrap(['reset', '--' + m, ref], cwd);
}

// ── Hunk 단위 스테이징 ──
// 단일 파일 diff 출력(rawLines)을 파일 헤더 + hunk 목록으로 분해
function parseDiffHunks(rawLines) {
  const headerLines = [];
  const hunks = [];
  let current = null;
  let inHeader = false;
  for (let i = 0; i < rawLines.length; i++) {
    const line = (rawLines[i] || '').replace(/[\r\n]/g, '');
    if (i === rawLines.length - 1 && line === '') continue;
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      current = null;
      headerLines.length = 0;
      headerLines.push(line);
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHeader = false;
      current = { header: line, lines: [] };
      hunks.push(current);
      continue;
    }
    if (inHeader) { headerLines.push(line); continue; }
    if (current) current.lines.push(line);
  }
  return { headerLines, hunks };
}

// hunkIdx번째 hunk만 담은 독립 패치 텍스트 생성
function buildHunkPatchText(rawLines, hunkIdx) {
  const { headerLines, hunks } = parseDiffHunks(rawLines);
  const hunk = hunks[hunkIdx];
  if (!hunk || headerLines.length === 0) return '';
  let patch = headerLines.join('\n') + '\n' + hunk.header + '\n';
  if (hunk.lines.length > 0) patch += hunk.lines.join('\n') + '\n';
  return patch;
}

// 패치 텍스트를 임시 파일로 저장 후 git apply (stdin 미지원 호스트 대응)
async function gitApplyPatchText(cwd, patchText, opts = {}) {
  try {
    const gitDirAbs = await resolveGitDirAbs(cwd);
    if (!gitDirAbs) return t('git.failedResolveGitDirectory');
    const sep = (typeof process !== 'undefined' && process.platform === 'win32') ? '\\' : '/';
    const patchPath = gitDirAbs + sep + 'hecaton-hunk.patch';
    await hecaton.fs.write_file({ path: patchPath, content: patchText });
    const args = ['apply', '--whitespace=nowarn'];
    if (opts.cached) args.push('--cached');
    if (opts.reverse) args.push('-R');
    args.push(patchPath);
    return await gitRunOrError(args, cwd, t('git.applyPatchFailed'));
  } catch (e) {
    return (e && e.message) || t('git.applyPatchFailed');
  }
}

// ── 인터랙티브 리베이스 (todo 자동 생성) ──
// git이 editor를 shell로 실행할 때 'cp "<src>" <대상파일>' 형태가 되도록 복사 명령 구성
function buildCopyEditorCommand(srcPath) {
  if (typeof process !== 'undefined' && process.platform === 'win32') {
    return 'cmd /c copy /y "' + srcPath + '"';  // i18n-ok: 셸 명령
  }
  return 'cp "' + srcPath.replace(/(["\\$`])/g, '\\$1') + '"';  // i18n-ok: 셸 명령
}

// baseRef..HEAD 커밋을 오래된 순으로 나열 (baseRef가 null이면 루트부터 전체)
async function listRebaseCommits(cwd, baseRef) {
  const args = ['rev-list', '--reverse'];
  if (baseRef) args.push(baseRef + '..HEAD'); else args.push('HEAD');  // i18n-ok: git revision 문법
  const raw = (await gitExec(args, cwd, 15000)).trim();
  return raw ? raw.split('\n').map(s => s.trim()).filter(Boolean) : [];
}

// 준비된 todo 내용으로 rebase -i 실행. sequence.editor를 복사 명령으로 바꿔치기해
// 에디터 상호작용 없이 진행한다. core.editor=true로 기본 메시지를 그대로 수용
// (squash의 결합 메시지 등). 참고: reword는 일부 git 버전에서 비대화형 실행 시
// 에디터를 호출하지 않으므로 edit + amend + continue 방식을 사용해야 한다.
async function gitRunRebaseTodo(cwd, baseRef, todoContent) {
  const gitDirAbs = await resolveGitDirAbs(cwd);
  if (!gitDirAbs) return t('git.failedResolveGitDirectory');
  const sep = (typeof process !== 'undefined' && process.platform === 'win32') ? '\\' : '/';
  const todoPath = gitDirAbs + sep + 'hecaton-rebase-todo.txt';
  try {
    await hecaton.fs.write_file({ path: todoPath, content: todoContent });
  } catch (e) {
    return (e && e.message) || t('git.failedWriteRebaseTodo');
  }
  const args = [
    '-c', 'sequence.editor=' + buildCopyEditorCommand(todoPath),  // i18n-ok: git config 인자
    '-c', 'core.editor=true',
    'rebase', '-i',
  ];
  if (baseRef) args.push(baseRef); else args.push('--root');
  return await gitAsyncWrap(args, cwd);
}

// 커밋 메시지 변경. HEAD면 amend --only.
// 과거 커밋이면 edit로 해당 커밋에서 멈춘 뒤 amend --only → continue.
// (reword todo는 비대화형 환경에서 에디터가 호출되지 않아 사용 불가)
async function gitRewordCommitAsync(cwd, ref, message) {
  const full = (await gitExec(['rev-parse', ref], cwd)).trim();
  if (!full) return t('git.cannotResolveCommit') + ref;
  const head = (await gitExec(['rev-parse', 'HEAD'], cwd)).trim();
  if (head && head === full) {
    return await gitCommitAmendMessageOnlyAsync(cwd, message);
  }
  const parent = (await gitExec(['rev-parse', '--verify', '--quiet', full + '^'], cwd)).trim();
  const base = parent ? full + '^' : null;
  const commits = await listRebaseCommits(cwd, base);
  if (!commits.includes(full)) return t('git.commitNotAncestorHead');
  const todo = commits.map(h => (h === full ? 'edit ' : 'pick ') + h).join('\n') + '\n';
  const startErr = await gitRunRebaseTodo(cwd, base, todo);
  if (startErr) return startErr;
  const amendErr = await gitCommitAmendMessageOnlyAsync(cwd, message);
  if (amendErr) {
    await gitAsyncWrap(['rebase', '--abort'], cwd);
    return amendErr;
  }
  return await gitAsyncWrap(['-c', 'core.editor=true', 'rebase', '--continue'], cwd);
}

// 커밋을 부모로 합치기. discardMessage=true면 fixup(메시지 버림), 아니면 squash(메시지 결합).
async function gitSquashIntoParentAsync(cwd, ref, discardMessage) {
  const full = (await gitExec(['rev-parse', ref], cwd)).trim();
  if (!full) return t('git.cannotResolveCommit') + ref;
  const parent = (await gitExec(['rev-parse', '--verify', '--quiet', full + '^'], cwd)).trim();
  if (!parent) return t('git.commitHasNoParentSquashInto');
  const grandparent = (await gitExec(['rev-parse', '--verify', '--quiet', parent + '^'], cwd)).trim();
  const base = grandparent ? full + '^^' : null;
  const commits = await listRebaseCommits(cwd, base);
  if (!commits.includes(full)) return t('git.commitNotAncestorHead');
  const todo = commits.map(h => (h === full ? (discardMessage ? 'fixup ' : 'squash ') : 'pick ') + h).join('\n') + '\n';
  return await gitRunRebaseTodo(cwd, base, todo);
}

// 커밋을 히스토리에서 제거
async function gitDropCommitAsync(cwd, ref) {
  const full = (await gitExec(['rev-parse', ref], cwd)).trim();
  if (!full) return t('git.cannotResolveCommit') + ref;
  const parent = (await gitExec(['rev-parse', '--verify', '--quiet', full + '^'], cwd)).trim();
  const base = parent ? full + '^' : null;
  const commits = await listRebaseCommits(cwd, base);
  if (!commits.includes(full)) return t('git.commitNotAncestorHead');
  const remaining = commits.filter(h => h !== full);
  const todo = remaining.length > 0 ? remaining.map(h => 'pick ' + h).join('\n') + '\n' : 'noop\n';
  return await gitRunRebaseTodo(cwd, base, todo);
}

// 해당 커밋에서 리베이스를 멈춰 내용 수정(amend) 가능 상태로 만든다
async function gitEditCommitAsync(cwd, ref) {
  const full = (await gitExec(['rev-parse', ref], cwd)).trim();
  if (!full) return t('git.cannotResolveCommit') + ref;
  const parent = (await gitExec(['rev-parse', '--verify', '--quiet', full + '^'], cwd)).trim();
  const base = parent ? full + '^' : null;
  const commits = await listRebaseCommits(cwd, base);
  if (!commits.includes(full)) return t('git.commitNotAncestorHead');
  const todo = commits.map(h => (h === full ? 'edit ' : 'pick ') + h).join('\n') + '\n';
  return await gitRunRebaseTodo(cwd, base, todo);
}
async function gitStashPopAsync(cwd) { return await gitAsyncWrap(['stash', 'pop'], cwd); }
async function gitStageAsync(cwd, file) {
  return await gitStage(cwd, file);
}
async function gitUnstageAsync(cwd, file) {
  return await gitUnstage(cwd, file);
}

// Small selections avoid filesystem RPCs. Large selections go through one NUL
// delimited pathspec file, so argv size is bounded and Git takes the index lock
// only once. Batching add/reset would repeatedly read/write the growing index
// and could leave a partially processed selection after a later batch fails.
// mode: true = 고른 파일 담기(add -f, 명시적으로 고른 ignored 도 담는다), false = 내리기,
// 'all' = Stage All(add -A, ignored 는 담지 않는다 — 폴더 항목 안의 무시 파일까지 끌려 들어가면 안 된다).
async function gitIndexPaths(cwd, files, mode, fallback) {
  const paths = [...new Set(files)];
  if (paths.length === 0) return null;
  const command = mode === 'all' ? ['add', '-A'] : mode ? ['add', '-f'] : ['reset', '--quiet', '--no-refresh'];
  const args = ['--literal-pathspecs', ...command];
  // Upper bound for UTF-8 bytes / Windows quoting, with room for the executable.
  const argSize = paths.reduce((size, file) => size + file.length * 4 + 3, 256);
  if (paths.length < PATHSPEC_FILE_THRESHOLD && argSize < PATHSPEC_ARG_BUDGET) {
    return gitMutation([...args, '--', ...paths], cwd, fallback);
  }

  let pathspecPath;
  try {
    const directory = await gitExecChecked(['rev-parse', '--absolute-git-dir'], cwd);
    if (!directory.ok || !directory.text.trim()) {
      return fallback + ':\n' + t('git.failedResolveGitDirectory');
    }
    // Worktree-specific git dir, outside the working tree. Separate invocations
    // and plugin instances must never overwrite one another's selection.
    const id = Date.now().toString(36) + '-' + (++pathspecSequence) + '-' + Math.random().toString(36).slice(2);
    pathspecPath = nodePath.join(directory.text.trim(), 'hecaton-pathspec-' + id);
    const written = await hecaton.fs.write_file({ path: pathspecPath, content: paths.join('\0') + '\0' });
    if (!written || written.ok === false || written.__rpcError) {
      return formatGitFailure(written, fallback + ': ' + t('git.failedWritePathspec'));
    }
    return await gitMutation(
      [...args, '--pathspec-from-file=' + pathspecPath, '--pathspec-file-nul'],
      cwd, fallback
    );
  } catch (error) {
    return formatGitFailure({ error }, fallback);
  } finally {
    // Cleanup failure must not turn a completed index update into a failed one.
    // Only our unique temporary file is removed; never touch index.lock here.
    if (pathspecPath) {
      try { await hecaton.fs.delete({ path: pathspecPath }); } catch { /* best effort */ }
    }
  }
}

// 이미 무시 판정이 끝난 추적하지 않는 파일을 담는다. git add 와 달리 경로마다 무시 패턴을
// 다시 대조하지 않고, 그 사이 지워진 파일은 조용히 건너뛴다(--remove). git add 는 없어진
// 경로 하나에 "pathspec did not match" 로 전체가 실패한다. 표준 입력을 넘길 수 없어
// 명령줄 묶음으로 나누고, 묶음이 너무 많으면 add -A 의 경로 파일로 넘긴다.
const UPDATE_INDEX_MAX_BATCHES = 8;
async function gitAddExplicitFiles(cwd, files, fallback) {
  const paths = [...new Set(files)].filter(file => file && !file.endsWith('/'));
  if (paths.length === 0) return null;
  const batches = [];
  let current = [], size = 256;
  for (const file of paths) {
    const cost = file.length * 4 + 3;
    if (current.length > 0 && size + cost > PATHSPEC_ARG_BUDGET) { batches.push(current); current = []; size = 256; }
    current.push(file);
    size += cost;
  }
  if (current.length > 0) batches.push(current);
  if (batches.length > UPDATE_INDEX_MAX_BATCHES) return gitIndexPaths(cwd, paths, 'all', fallback);
  for (const batch of batches) {
    const err = await gitMutation(['update-index', '--add', '--remove', '--', ...batch], cwd, fallback);
    if (err) return err;
  }
  return null;
}

// 상태 목록의 종류별로 담는다.
//   tracked        — 추적 파일의 변경(수정·삭제·충돌): add -A, 인덱스에 있는 경로라 탐색이 없다
//   untrackedFiles — 무시 판정이 끝난 추적하지 않는 파일: update-index
//   untrackedDirs  — 안의 파일을 아직 모르는 폴더 항목: add -A(-f 없이 — 안의 무시 파일은 담지 않는다)
//   ignored        — 무시 목록에서 명시적으로 고른 항목만 add -f
async function gitStageEntries(cwd, groups, fallback) {
  const steps = [
    [groups.tracked, paths => gitIndexPaths(cwd, paths, 'all', fallback)],
    [groups.untrackedFiles, paths => gitAddExplicitFiles(cwd, paths, fallback)],
    [groups.untrackedDirs, paths => gitIndexPaths(cwd, paths, 'all', fallback)],
    [groups.ignored, paths => gitIndexPaths(cwd, paths, true, fallback)],
  ];
  for (const [paths, run] of steps) {
    if (!Array.isArray(paths) || paths.length === 0) continue;
    const err = await run(paths);
    if (err) return err;
  }
  return null;
}

async function gitStageMultiple(cwd, files) {
  if (files.length === 0) return null;
  if (files.length === 1) return gitStage(cwd, files[0]);
  return await gitIndexPaths(
    cwd, files, true,
    t('git.couldNotStagePrefix') + files.length + t('git.selectedFilesSuffix')
  );
}
async function gitUnstageMultiple(cwd, files) {
  if (files.length === 0) return null;
  if (files.length === 1) return gitUnstage(cwd, files[0]);
  return await gitIndexPaths(
    cwd, files, false,
    t('git.couldNotUnstagePrefix') + files.length + t('git.selectedFilesSuffix')
  );
}

// git config --get-regexp 에 넘길 값 이스케이프 — 브랜치 이름의 '.' '+' 등이
// 메타문자로 해석되지 않게 한다 (v1.0, feat+x 같은 이름).
function escapeConfigRegex(value) {
  return String(value).replace(/[.^$*+?()[\]{}|\\]/g, '\\$&');
}

async function branchRefExists(cwd, name) {
  const r = await gitResult(['show-ref', '--verify', '--quiet', 'refs/heads/' + name], cwd, 5000);
  return !!(r && r.ok && r.exit_code === 0);
}

// branch.<name>.* 키가 남아 있는지. --rename-section 은 대상 섹션이 없으면 fatal 을
// 내는데 그 메시지는 로케일에 따라 번역되므로, 문자열 대신 존재 여부로 판단한다.
async function hasBranchConfigSection(cwd, name) {
  const r = await gitResult(
    ['config', '--local', '--get-regexp', '^branch\\.' + escapeConfigRegex(name) + '\\.'],
    cwd, 5000,
  );
  return !!(r && r.ok && r.exit_code === 0 && (r.stdout || '').trim());
}

// `git branch -m` 은 (1) ref 이름 변경 → (2) reflog 이동 → (3) config 의 branch.<old>.*
// 섹션 이름 변경 순으로 진행하고, .git/config.lock 은 (3)에서만 잡는다. 다른 클라이언트가
// config 를 쓰는 중이거나 죽은 프로세스가 남긴 stale lock 이 있으면 (1)(2)가 이미 끝난 뒤라
// git 은 fatal 을 내면서도 리네임 자체는 완료해 놓는다:
//   error: could not lock config file .git/config
//   fatal: branch is renamed, but update of config-file failed
// 옮길 섹션이 하나도 없는 브랜치(upstream 미설정)도 lock 부터 잡으므로 똑같이 실패하고,
// worktree 는 config 를 메인 리포와 공유하므로 같은 lock 을 탄다.
// 이걸 그대로 올리면 "에러가 떴는데 이름은 바뀌어 있다"가 되므로, ref 가 실제로 옮겨졌는지
// 확인하고 남은 config 섹션을 직접 옮겨 마무리한다.
// 반환: { renamed, error } — renamed 는 ref 가 새 이름으로 옮겨졌는지.
async function gitRenameBranch(cwd, oldName, newName) {
  const err = await gitRunOrError(['branch', '-m', oldName, newName], cwd, t('git.renameBranchFailed'));
  if (!err) return { renamed: true, error: null };
  // ref 가 그대로면 이름 충돌·없는 브랜치 같은 평범한 실패다.
  if (!(await branchRefExists(cwd, newName)) || await branchRefExists(cwd, oldName)) {
    return { renamed: false, error: err };
  }
  // 옮길 설정이 애초에 없으면 config 갱신 실패로 잃은 것이 없다 — 성공으로 끝낸다.
  if (!(await hasBranchConfigSection(cwd, oldName))) return { renamed: true, error: null };
  const moveErr = await gitRunOrError(
    ['config', '--local', '--rename-section', 'branch.' + oldName, 'branch.' + newName],
    cwd, t('git.couldNotMoveBranchConfig'),
  );
  if (!moveErr) return { renamed: true, error: null };
  return {
    renamed: true,
    error: t('git.branchRenamedConfigNotUpdated', { newName, oldName, error: moveErr }),
  };
}
async function gitDeleteBranch(cwd, name, force) { return await gitRunOrError(['branch', force ? '-D' : '-d', name], cwd, t('git.deleteBranchFailed')); }
async function gitSetUpstream(cwd, branch, upstream) { return await gitRunOrError(['branch', '--set-upstream-to=' + upstream, branch], cwd, t('git.setUpstreamFailed')); }
async function gitUnsetUpstream(cwd, branch) { return await gitRunOrError(['branch', '--unset-upstream', branch], cwd, t('git.unsetUpstreamFailed')); }

async function gitGetRemoteUrl(cwd, remote) {
  try {
    return (await git(['remote', 'get-url', remote], cwd)).trim();
  } catch {
    return '';
  }
}

async function gitMergeFastForwardAsync(cwd, ref) { return await gitAsyncWrap(['merge', '--ff-only', ref], cwd); }
async function gitPushToRemoteAsync(cwd, remote, branch) {
  return await runNetworkOp('push', 0, () => gitAsyncWrap(['push', '-u', remote, branch], cwd));
}
// Push HEAD onto a differently named remote branch. Needed when a local branch
// was renamed: its upstream still points at the old name and plain `git push`
// refuses that under push.default=simple.
async function gitPushHeadToBranchAsync(cwd, remote, remoteBranch) {
  return await runNetworkOp('push', 0, () => gitAsyncWrap(['push', remote, 'HEAD:refs/heads/' + remoteBranch], cwd));
}
async function gitPullFromRemoteAsync(cwd, remote, branch) {
  return await runNetworkOp('pull', 0, () => gitAsyncWrap(['pull', remote, branch], cwd));
}
// 체크아웃하지 않은 로컬 브랜치를 upstream까지 끌어올린다. `git pull`/`git merge`는 무엇을
// 인자로 주든 결과가 HEAD에 들어가므로 다른 브랜치를 갱신할 수 없다 — refspec fetch만이
// 작업 트리를 건드리지 않고 그 브랜치의 ref를 옮긴다.
// fast-forward가 아니면 git이 (non-fast-forward)로 거절하고, 다른 워크트리가 체크아웃 중이면
// refusing to fetch into branch로 거절한다. 둘 다 그대로 사용자에게 보여주면 된다.
async function gitFetchIntoBranchAsync(cwd, remote, remoteBranch, localBranch) {
  // 특정 ref만 끌어오는 fetch라 남의 fetch 결과로 대체할 수 없다 — reuse 창은 0.
  return await runNetworkOp(FETCH_REF_OP, 0, () => gitAsyncWrap(['fetch', remote, remoteBranch + ':' + localBranch], cwd));
}
// 리모트 하나만 페치한다 — 현재 브랜치를 upstream 최신으로 패스트포워드하기 전에 쓴다.
// 다른 리모트까지 --all 로 받을 이유가 없고, 그 리모트의 결과를 재사용할 수도 없다(reuse 0).
async function gitFetchRemoteAsync(cwd, remote) {
  return await runNetworkOp(FETCH_REMOTE_OP, 0, () => gitAsyncWrap(['fetch', remote], cwd));
}
// 현재 브랜치의 "페치 후 패스트포워드"를 git 한 번으로 한다. 예전에는 fetch <remote> →
// rev-parse → merge --ff-only 로 프로세스를 셋 띄웠는데, 프로세스 하나를 띄우는 데만 1.5초가
// 드는 환경에서는 그 차이가 그대로 대기 시간이다. 리모트 전체가 아니라 그 브랜치만 받는다.
// --no-rebase 는 pull.rebase 설정이 있어도 병합(ff-only) 쪽으로 가게 하려는 것이다.
async function gitPullFastForwardAsync(cwd, remote, branch) {
  return await runNetworkOp('pull', 0, () => gitAsyncWrap(['pull', '--no-rebase', '--ff-only', remote, branch], cwd));
}
async function gitPullRebaseAsync(cwd, remote, branch) {
  return await runNetworkOp('pull', 0, () => gitAsyncWrap(['pull', '--rebase', remote, branch], cwd));
}
async function gitForcePushAsync(cwd, remote, branch) {
  return await runNetworkOp('push', 0, () => gitAsyncWrap(['push', '--force-with-lease', remote, branch], cwd));
}
async function gitPushDeleteBranchAsync(cwd, remote, branch) {
  return await runNetworkOp('push', 0, () => gitAsyncWrap(['push', remote, '--delete', branch], cwd));
}
async function gitPushBranchToRemoteAsync(cwd, remote, localBranch, remoteBranch) {
  return await runNetworkOp('push', 0, () => gitAsyncWrap(
    ['push', '-u', remote, 'refs/heads/' + localBranch + ':refs/heads/' + remoteBranch], cwd));
}
async function gitPushTagsAsync(cwd, remote) {
  return await runNetworkOp('push', 0, () => gitAsyncWrap(['push', remote, '--tags'], cwd));
}
async function gitPushTagAsync(cwd, remote, tag) {
  return await runNetworkOp('push', 0, () => gitAsyncWrap(['push', remote, 'refs/tags/' + tag], cwd));
}
async function gitPushDeleteTagAsync(cwd, remote, tag) {
  return await runNetworkOp('push', 0, () => gitAsyncWrap(['push', remote, '--delete', 'refs/tags/' + tag], cwd));
}

async function gitRemoteRemove(cwd, name) { return await gitRunOrError(['remote', 'remove', name], cwd, t('git.remoteRemoveFailed')); }
async function gitRemoteRename(cwd, oldName, newName) { return await gitRunOrError(['remote', 'rename', oldName, newName], cwd, t('git.remoteRenameFailed')); }
async function gitRemoteSetUrl(cwd, name, url) { return await gitRunOrError(['remote', 'set-url', name, url], cwd, t('git.remoteSetUrlFailed')); }
async function gitRemotePruneAsync(cwd, name) { return await gitAsyncWrap(['remote', 'prune', name], cwd); }

// ── Worktree 관리 ──
async function gitWorktreeAdd(cwd, path, branch, createBranch) {
  const args = ['worktree', 'add'];
  if (createBranch) args.push('-b', branch, path);
  else args.push(path, branch);
  return await gitRunOrError(args, cwd, t('git.worktreeAddFailed'));
}
async function gitWorktreeRemove(cwd, path, force) {
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(path);
  return await gitRunOrError(args, cwd, t('git.worktreeRemoveFailed'));
}
async function gitWorktreePruneAsync(cwd) { return await gitAsyncWrap(['worktree', 'prune'], cwd); }
async function gitBranchExists(cwd, name) {
  const r = await gitResult(['rev-parse', '--verify', '--quiet', 'refs/heads/' + name], cwd, 5000);
  return !!(r && r.ok && r.exit_code === 0);
}

// ── 삭제가 막힌 파일 복구 ──────────────────────────────────────────────
// git은 파일을 새로 쓰기 전에 반드시 기존 파일을 unlink 한다. Windows에서 다른
// 프로세스가 그 파일을 FILE_SHARE_DELETE 없이 열어 두면 읽기·쓰기는 되는데 삭제만
// 거부되고, discard가 그 파일 하나에서 통째로 멈춘다. 호스트가 연 핸들이 자식
// 프로세스로 상속돼 남은 경우처럼 사용자가 닫을 창조차 없는 상황도 있다.
//
// 삭제가 막혀도 덮어쓰기는 허용되므로, 파일을 지우지 않고 내용만 제자리에 채우면
// 결과는 체크아웃과 같다. 그 내용은 checkout-index --temp로 뽑는다 — 체크아웃이
// 실제로 쓸 바이트를 임시 파일에 그대로 만들어 주므로 EOL 변환과 smudge 필터가
// 이미 반영돼 있고, 바이너리나 UTF-8이 아닌 파일도 RPC 문자열을 거치지 않아
// 손상되지 않는다.
//
// checkout/restore/reset: error: unable to unlink old '<path>': Invalid argument
// clean:                  warning: failed to remove <path>: Invalid argument
const UNLINK_BLOCKED_RE = /unable to unlink (?:old )?'([^']*)'/i;
const REMOVE_BLOCKED_RE = /failed to remove ([^\n]*): (?:Invalid argument|Permission denied|Device or resource busy|Directory not empty)/i;
const lockedFileHint = () =>
  t('git.anotherProcessHoldingFileOpenSo')
  + t('git.closeWhateverHasItOpenTry')
  + t('git.canKeepLockEvenAfterWindow');

// 잠금과 증상이 같은 별개의 원인: Win32가 파일로 가리킬 수 없는 이름. nul, con,
// aux, com1 … 은 경로 어디에 있든 장치로 해석되고, 이름 끝의 점·공백은 조용히
// 잘려 나간다. MSYS나 WSL처럼 NT 네이티브 경로를 쓰는 도구는 그런 이름을 만들 수
// 있으므로(쉘에서 `> nul` 한 번이면 생긴다) 워크트리에 남을 수 있는데, git은 Win32
// 경로로 지우려 하므로 Permission denied 로 막히고 discard가 그 파일에서 멈춘다.
// 프로세스를 닫으라는 안내는 이 경우엔 틀린 진단이라 원인별로 갈라 준다.
const WIN32_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const reservedNameHint = () =>
  t('git.windowsKeepsThisNameDeviceNul')
  + t('git.dotSpaceSoNoWin32Path')
  + t('git.reachesItThroughMsysRunRm');

function isUnlinkBlockedError(message) { return !!message && UNLINK_BLOCKED_RE.test(message); }
function isFileLockedError(message) {
  return !!message && (UNLINK_BLOCKED_RE.test(message) || REMOVE_BLOCKED_RE.test(message));
}

// Win32가 이름만으로 열지 못하는 경로인지. 장치 이름은 확장자가 붙어도 장치다.
function isUnnameablePath(file) {
  if (!file) return false;
  const base = String(file).replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
  return WIN32_DEVICE_NAME_RE.test(base) || /[. ]$/.test(base);
}

function lockedFileHintFor(message) {
  const blocked = unlinkBlockedPaths(message).concat(removeBlockedPaths(message));
  return blocked.some(isUnnameablePath) ? reservedNameHint() : lockedFileHint();
}

function withLockedFileHint(message) {
  return isFileLockedError(message) ? message + '\n\n' + lockedFileHintFor(message) : message;
}

// 한 번의 실패 메시지에 여러 경로가 실릴 수 있다(reset --hard). 중복 없이 모은다.
function unlinkBlockedPaths(message) {
  const paths = [];
  if (!message) return paths;
  const re = new RegExp(UNLINK_BLOCKED_RE.source, 'gi');
  let m;
  while ((m = re.exec(message)) !== null) {
    if (m[1] && paths.indexOf(m[1]) === -1) paths.push(m[1]);
  }
  return paths;
}

// clean 은 지우지 못한 경로마다 warning 한 줄을 남기고 나머지는 계속 지운다.
// core.quotePath=false 로 돌려야 비ASCII 경로가 8진 이스케이프 없이 실리는데,
// 제어문자가 든 이름은 그 설정과 무관하게 인용되므로 되돌려 놓는다.
function removeBlockedPaths(message) {
  const paths = [];
  if (!message) return paths;
  const re = new RegExp(REMOVE_BLOCKED_RE.source, 'gi');
  let m;
  while ((m = re.exec(message)) !== null) {
    const found = m[1] && unquoteGitPath(m[1]);
    if (found && paths.indexOf(found) === -1) paths.push(found);
  }
  return paths;
}

// Git for Windows가 함께 설치하는 MSYS rm 은 NT 네이티브 경로로 파일을 열기 때문에
// 장치 이름 해석을 거치지 않는다 — Win32로는 가리킬 수 없는 이름도 그대로 지운다.
// git 의 ! 별칭이 그 sh 를 띄워 주므로 새 실행 권한 없이 이미 허용된 git 만으로 부를
// 수 있다. 별칭 본문에 $@ 가 없으면 git 이 sh -c '<cmd> "$@"' 로 감싸 인자를 넘기므로
// 경로가 셸에 다시 해석되지 않는다. 경로 파싱이 어긋나도 디렉터리까지 날아가지
// 않도록 -r 은 쓰지 않는다.
async function forceRemoveUnnameable(cwd, files) {
  const targets = (files || []).filter(isUnnameablePath);
  if (targets.length === 0) return false;
  const r = await gitMutationResult(['-c', 'alias.hecaton-force-remove=!rm -f --', 'hecaton-force-remove', ...targets], cwd);
  return !!(r && r.ok && r.exit_code === 0);
}

// clean 이 이름 때문에 막혔을 때만 MSYS rm 으로 그 경로를 치우고 clean 을 다시 돌린다.
// 이미 지워졌으면 재실행은 아무 일도 하지 않고 나머지 결과를 그대로 확정한다.
async function cleanWithUnnameableFallback(cwd, originalError, retry) {
  if (!(await forceRemoveUnnameable(cwd, removeBlockedPaths(originalError)))) {
    return withLockedFileHint(originalError);
  }
  return withLockedFileHint(await retry());
}

// 파일을 지우지 않고 내용만 제자리에 되돌린다. source가 'head'면 인덱스를 먼저
// HEAD로 되돌린 뒤 그 내용을 쓴다 — 인덱스 갱신은 워크트리 파일을 건드리지 않으므로
// 잠긴 파일에서도 항상 성공한다. 성공하면 null, 실패하면 사유 문자열.
async function restoreFileInPlace(cwd, file, source) {
  if (source === 'head') {
    const indexErr = await gitRunOrError(['restore', '--staged', '--source=HEAD', '--', file], cwd, t('git.indexResetFailed'));
    if (indexErr) return indexErr;
  }

  const listed = await gitMutationResult(['checkout-index', '--temp', '--', file], cwd);
  if (!listed || !listed.ok || listed.exit_code !== 0) return t('git.indexedContentCouldNotExtracted');
  // 출력은 "<임시파일 이름>\t<경로>" 한 줄. 임시 파일은 실행 디렉터리(=워크트리 루트)에 생긴다.
  const line = (listed.stdout || '').replace(/\r\n/g, '\n').split('\n').filter(Boolean)[0] || '';
  const tab = line.indexOf('\t');
  if (tab <= 0) return t('git.indexedContentCouldNotExtracted');

  const tempAbs = nodePath.join(cwd, line.substring(0, tab));
  let reason = null;
  try {
    // 복사는 대상 파일을 truncate 해서 덮어쓴다 — unlink가 없으니 잠겨 있어도 통과한다.
    const copied = await hecaton.fs.copy({ from_path: tempAbs, to_path: nodePath.join(cwd, file), overwrite: true });
    if (!copied || copied.ok === false) reason = (copied && copied.error) || t('git.placeOverwriteWasRejected');
  } catch (e) {
    reason = (e && e.message) || t('git.placeOverwriteFailed');
  }
  try { await hecaton.fs.delete({ path: tempAbs }); } catch { /* 임시 파일이 남아도 동작에는 지장이 없다 */ }
  if (reason) return reason;

  // 정말 되돌아갔는지는 git에게 확인받는다. 여기서 걸리면 파일만 건드리고 끝난 것이다.
  const verify = await gitResult(['diff', '--quiet', '--', file], cwd, 10000);
  if (!verify || !verify.ok || verify.exit_code !== 0) return t('git.fileStillDiffersAfterPlaceRestore');
  return null;
}

// restore/checkout이 unlink에서 막혔을 때만 제자리 복원으로 갈아탄다. 그 외의
// 실패(pathspec 오류 등)는 원래 메시지를 그대로 돌려준다.
async function discardWithInPlaceFallback(cwd, file, source, originalError) {
  if (!isUnlinkBlockedError(originalError)) return withLockedFileHint(originalError);
  const reason = await restoreFileInPlace(cwd, file, source);
  if (!reason) return null;
  return originalError + '\n\n' + lockedFileHint()
    + t('git.restoringContentPlaceAlsoFailed') + reason + '.';
}

// 미추적 파일/디렉터리 일괄 삭제 (.gitignore 대상 제외)
async function gitCleanUntrackedAsync(cwd) {
  const run = () => gitAsyncWrap(['-c', 'core.quotePath=false', 'clean', '-fd'], cwd);
  const err = await run();
  return err ? await cleanWithUnnameableFallback(cwd, err, run) : null;
}

// Restore every tracked path to HEAD, then remove untracked files/directories.
// Ignored paths are intentionally preserved. An unborn repository has no HEAD,
// so clear its index first; the following clean then removes those former entries.
async function gitDiscardAllChangesAsync(cwd) {
  const head = await gitResult(['rev-parse', '--verify', 'HEAD'], cwd, 5000);
  const hasHead = !!(head && head.ok && head.exit_code === 0);
  let trackedErr = hasHead
    ? await gitAsyncWrap(['reset', '--hard', '--recurse-submodules', 'HEAD'], cwd)
    : await gitAsyncWrap(['read-tree', '--empty'], cwd);
  // 잠긴 파일 하나 때문에 전체가 멈추지 않게 한다. 막힌 경로만 HEAD 내용으로 제자리
  // 복원해 두면, 다시 실행한 reset은 그 파일이 이미 같으므로 건드리지 않고 나머지를
  // 마저 처리한다.
  if (trackedErr && hasHead && isUnlinkBlockedError(trackedErr)) {
    const blocked = unlinkBlockedPaths(trackedErr);
    let recovered = blocked.length > 0;
    for (const blockedPath of blocked) {
      if (await restoreFileInPlace(cwd, blockedPath, 'head')) { recovered = false; break; }
    }
    if (recovered) trackedErr = await gitAsyncWrap(['reset', '--hard', '--recurse-submodules', 'HEAD'], cwd);
  }
  if (trackedErr) return t('git.failedDiscardTrackedChanges') + withLockedFileHint(trackedErr);

  // A second force is required for untracked directories that are Git repos.
  // Before the first commit there is no committed ignore configuration to
  // restore, so ignored paths must also be removed to guarantee a clean tree.
  const runClean = () => gitAsyncWrap(
    hasHead ? ['-c', 'core.quotePath=false', 'clean', '-ffd'] : ['-c', 'core.quotePath=false', 'clean', '-ffdx'], cwd);
  let cleanErr = await runClean();
  if (cleanErr) cleanErr = await cleanWithUnnameableFallback(cwd, cleanErr, runClean);
  if (cleanErr) return t('git.trackedChangesWereDiscardedButUntracked') + cleanErr;
  if (hasHead) {
    const submoduleCleanErr = await gitAsyncWrap(['submodule', 'foreach', '--recursive', 'git clean -ffd'], cwd);
    if (submoduleCleanErr) return t('git.topLevelChangesWereDiscardedBut') + submoduleCleanErr;
  }
  return null;
}

// ── 저장소 생성 ──
// 새 저장소에 깔아 둘 기본 무시 목록. hecaton 플러그인 작업 폴더에서 init 하는 일이
// 많아, 호스트가 만드는 데이터 폴더와 팔레트 사용 기록을 처음부터 빼 둔다.
const DEFAULT_GITIGNORE = '/.hecaton/.data/*\npalette_usage.json\n';

// 이미 .gitignore 가 있으면(기존 폴더를 저장소로 만드는 경우) 손대지 않는다.
// 쓰기에 실패해도 init 자체는 성공했으므로 오류로 올리지 않는다.
async function writeDefaultGitignore(cwd) {
  const file = nodePath.join(cwd, '.gitignore');
  try {
    const st = await hecaton.fs.stat({ path: file });
    if (st && st.exists) return;
    await hecaton.fs.write_file({ path: file, content: DEFAULT_GITIGNORE });
  } catch { /* best effort */ }
}

async function gitInit(cwd) {
  const err = await gitRunOrError(['init'], cwd, t('git.initFailed'));
  if (err) return err;
  await writeDefaultGitignore(cwd);
  return null;
}
async function gitCloneAsync(parentDir, url, dirName) {
  const args = ['clone', url];
  if (dirName) args.push(dirName);
  return await gitAsyncWrap(args, parentDir);
}

async function gitDeleteTag(cwd, name) { return await gitRunOrError(['tag', '-d', name], cwd, t('git.deleteTagFailed')); }
async function gitCreateTagAnnotated(cwd, name, message, ref) {
  const args = ['tag', '-a', name, '-m', message];
  if (ref) args.push(ref);
  return await gitRunOrError(args, cwd, t('git.createTagFailed'));
}

// 클립보드 등 텍스트 패치를 워크트리에 적용. format-patch(mbox) 형식이면 git am으로
// 커밋까지 복원하고, 일반 diff면 git apply로 워크트리에만 반영한다.
async function gitApplyPatchFromText(cwd, patchText) {
  const isMbox = /^From [0-9a-f]{40} /m.test(patchText);
  const gitDirAbs = await resolveGitDirAbs(cwd);
  if (!gitDirAbs) return t('git.failedResolveGitDirectory');
  const sep = (typeof process !== 'undefined' && process.platform === 'win32') ? '\\' : '/';
  const patchPath = gitDirAbs + sep + 'hecaton-apply.patch';
  try {
    await hecaton.fs.write_file({ path: patchPath, content: patchText.endsWith('\n') ? patchText : patchText + '\n' });
  } catch (e) {
    return (e && e.message) || t('git.failedWritePatchFile');
  }
  if (isMbox) {
    const err = await gitAsyncWrap(['am', '--whitespace=nowarn', patchPath], cwd);
    if (err) {
      await gitAsyncWrap(['am', '--abort'], cwd);
      return err;
    }
    return null;
  }
  return await gitRunOrError(['apply', '--whitespace=nowarn', patchPath], cwd, t('git.applyPatchFailed'));
}

async function gitStashSave(cwd) { return await gitRunOrError(['stash', 'push', '-u'], cwd, t('git.stashFailed')); }
async function gitStashPop(cwd) { return await gitRunOrError(['stash', 'pop'], cwd, t('git.stashPopFailed')); }
async function gitStashApply(cwd, ref) { return await gitRunOrError(['stash', 'apply', ref], cwd, t('git.stashApplyFailed')); }
async function gitStashDrop(cwd, ref) { return await gitRunOrError(['stash', 'drop', ref], cwd, t('git.stashDropFailed')); }

async function gitStashRename(cwd, ref, newMessage) {
  try {
    const hash = (await git(['rev-parse', ref], cwd)).trim();
    const r1 = await gitMutationResult(['stash', 'drop', ref], cwd);
    if (!r1 || !r1.ok) return t('git.stashDropFailed');
    const r2 = await gitMutationResult(['stash', 'store', '-m', newMessage, hash], cwd);
    if (!r2 || !r2.ok) return t('git.stashStoreFailed');
    return null;
  } catch (e) {
    return e.stderr || e.message || t('git.stashRenameFailed');
  }
}

async function gitWriteRebaseMessage(cwd, message, opType) {
  try {
    const gitDir = (await git(['rev-parse', '--git-dir'], cwd)).trim();
    const sep = (typeof process !== 'undefined' && process.platform === 'win32') ? '\\' : '/';
    const isAbsolute = gitDir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(gitDir);
    const base = isAbsolute ? gitDir : (cwd + sep + gitDir);
    const msgPath = opType === 'rebase-merge'
      ? base + sep + 'rebase-merge' + sep + 'message'
      : base + sep + 'rebase-apply' + sep + 'final-commit';
    await hecaton.fs.write_file({ path: msgPath, content: message + '\n' });
    return null;
  } catch (e) {
    return e.message || t('git.failedWriteRebaseMessage');
  }
}

async function gitFormatPatch(cwd, ref) {
  try {
    return await git(['format-patch', '-1', ref, '--stdout'], cwd);
  } catch {
    return '';
  }
}

async function gitCommitInfo(cwd, ref) {
  try {
    return (await git(['log', '-1', '--format=%H%n%s%n%an <%ae>%n%ai', ref], cwd)).trim();
  } catch {
    return '';
  }
}

async function gitCommitMessage(cwd, ref) {
  try {
    return (await git(['log', '-1', '--format=%B', ref], cwd)).replace(/\r\n/g, '\n').trim();
  } catch {
    return '';
  }
}

async function gitRemoteAdd(cwd, name, url) { return await gitRunOrError(['remote', 'add', name, url], cwd, t('git.remoteAddFailed')); }

async function gitDiscardFile(cwd, item) {
  if (!item || !item.file) return t('action.noFileSelected');
  // clean은 파일을 지우는 것 자체가 목적이라 제자리 덮어쓰기로 대신할 수 없다.
  // 이름 때문에 막힌 것이라면 MSYS rm 으로 치우고, 잠긴 것이라면 사유만 덧붙인다.
  if (item.type === 'untracked') {
    const run = () => gitRunOrError(['-c', 'core.quotePath=false', 'clean', '-f', '--', item.file], cwd, t('git.discardFailed'));
    const err = await run();
    return err ? await cleanWithUnnameableFallback(cwd, err, run) : null;
  }
  if (item.type === 'staged') {
    const err = await gitRunOrError(['restore', '--staged', '--worktree', '--source=HEAD', '--', item.file], cwd, t('git.discardFailed'));
    return err ? await discardWithInPlaceFallback(cwd, item.file, 'head', err) : null;
  }
  const err = await gitRunOrError(['restore', '--', item.file], cwd, t('git.discardFailed'));
  return err ? await discardWithInPlaceFallback(cwd, item.file, 'index', err) : null;
}

// 버전관리에서 제외 (TortoiseGit의 Delete / Delete keep local)
// keepLocal=true  → git rm --cached : 추적 중단, 로컬 파일 유지 (이후 untracked가 됨)
// keepLocal=false → git rm          : 추적 중단 + 로컬 파일 삭제
async function gitRemoveFromRepo(cwd, file, keepLocal) {
  if (!file) return t('action.noFileSelected');
  const args = keepLocal
    ? ['rm', '--cached', '-r', '-f', '--', file]
    : ['rm', '-r', '-f', '--', file];
  return await gitRunOrError(args, cwd, keepLocal ? t('git.removeFromRepositoryFailed') : t('git.deleteFailed'));
}

async function gitStashFile(cwd, file) {
  if (!file) return t('action.noFileSelected');
  return await gitRunOrError(['stash', 'push', '-u', '--', file], cwd, t('git.stashFileFailed'));
}

async function gitStashFiles(cwd, files) {
  if (!files || files.length === 0) return t('menu.noFilesSelected');
  return await gitRunOrError(['stash', 'push', '-u', '--', ...files], cwd, t('git.stashFilesFailed'));
}

async function gitIgnorePattern(cwd, pattern) {
  if (!pattern) return t('git.noIgnorePattern');
  try {
    const sep = (typeof process !== 'undefined' && process.platform === 'win32') ? '\\' : '/';
    const ignorePath = cwd + sep + '.gitignore';
    // Patterns are editable gitignore syntax; preserve escapes such as \# and \!.
    const normalized = pattern;
    let lines = [];
    const readRes = await hecaton.fs.read_file({ path: ignorePath });
    if (readRes && readRes.content) {
      lines = readRes.content.replace(/\r\n/g, '\n').split('\n');
    }
    if (lines.some(line => line.trim() === normalized)) return null;
    const content = (lines.length > 0 ? lines.join('\n').replace(/\n*$/, '\n') : '') + normalized + '\n';
    const writeRes = await hecaton.fs.write_file({ path: ignorePath, content });
    if (!writeRes || !writeRes.ok) return t('git.failedWriteGitignore');
    return null;
  } catch (e) {
    return e.message || t('git.ignoreUpdateFailed');
  }
}

async function gitFileHistory(cwd, file) {
  try {
    return (await git(['log', '--follow', '--decorate', '--oneline', '--', file], cwd)).trim();
  } catch {
    return '';
  }
}

async function gitBlameFile(cwd, file) {
  try {
    return (await git(['blame', '--', file], cwd)).trim();
  } catch {
    return '';
  }
}

async function gitGetConfig(cwd, key) { try { return (await git(['config', key], cwd)).trim(); } catch { return ''; } }
async function gitGetConfigLocal(cwd, key) { try { return (await git(['config', '--local', key], cwd)).trim(); } catch { return ''; } }
async function gitGetConfigGlobal(cwd, key) { try { return (await git(['config', '--global', key], cwd)).trim(); } catch { return ''; } }
async function gitSetConfig(cwd, key, value) { return gitMutation(['config', key, value], cwd, t('git.configSetFailed')); }
async function gitEnableLongPaths(cwd) { return gitMutation(['config', '--local', 'core.longpaths', 'true'], cwd, t('git.enableLongPathsFailed')); }
// 인덱스 → 워킹트리 diff 에서 A(새 파일)로 나오는 것은 intent-to-add 항목뿐이다.
// 읽지 못하면 null — 호출자는 오류 메시지에 나온 경로로 대신한다.
async function gitIntentToAddPaths(cwd) {
  const result = await gitExecChecked(['--no-optional-locks', 'diff', '--ita-invisible-in-index',
    '--no-ext-diff', '--name-only', '--diff-filter=A', '-z'], cwd, 5000);
  return result.ok ? result.text.split('\0').filter(Boolean) : null;
}
async function gitUnsetConfigLocal(cwd, key) { return gitMutation(['config', '--local', '--unset', key], cwd, t('git.configUnsetFailed')); }

async function gitFreshLog(cwd, days) {
  try {
    const raw = await git(
      ['log', '--max-count=1000', '--since=' + days + '.days.ago', '--name-status', '--pretty=format:__COMMIT__%h|%an|%aI|%s'],  // i18n-ok: git 인자·포맷 문자열
      cwd
    );
    const items = [];
    const seen = new Set();
    let currentCommit = null;

    for (const line of raw.split('\n')) {
      if (line.startsWith('__COMMIT__')) {
        const parts = line.substring(10).split('|');
        currentCommit = {
          hash: parts[0] || '',
          author: parts[1] || '',
          date: parts[2] || '',
          msg: parts.slice(3).join('|'),
        };
        continue;
      }
      if (!currentCommit || !line.trim()) continue;
      const tabs = line.split('\t');
      if (tabs.length < 2) continue;
      const status = tabs[0].charAt(0);
      let file;
      if (status === 'R' && tabs.length >= 3) {
        file = tabs[2];
      } else {
        file = tabs[1];
      }
      if (seen.has(file)) continue;
      seen.add(file);
      items.push({
        file,
        status,
        author: currentCommit.author,
        date: currentCommit.date,
        commitHash: currentCommit.hash,
        commitMsg: currentCommit.msg,
        isPending: false,
        isDeleted: status === 'D',
      });
    }
    return items;
  } catch {
    return [];
  }
}

async function gitShowCommitFile(cwd, commitHash, file) {
  try {
    return await git(['show', commitHash, '--', file], cwd);
  } catch {
    return '';
  }
}

async function gitFilePatch(cwd, item) {
  if (!item || !item.file) return '';
  try {
    if (item.type === 'staged') {
      return await git(['diff', '--cached', '--', item.file], cwd);
    }
    if (item.type === 'untracked') {
      return await gitDiffUntracked(cwd, item.file);
    }
    return await git(['diff', '--', item.file], cwd);
  } catch {
    return '';
  }
}

function repoFilePath(cwd, file) {
  const sep = cwd.includes('\\') ? '\\' : '/';
  return cwd.replace(/[\\\/]+$/, '') + sep + file.split('/').join(sep);
}

function normalizeLineEndings(text) {
  return (text || '').replace(/\r\n/g, '\n');
}

function splitTextLines(text) {
  const normalized = normalizeLineEndings(text);
  const hasTrailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (hasTrailingNewline) lines.pop();
  return { lines, hasTrailingNewline };
}

function parseConflictMarkerContent(text) {
  const { lines, hasTrailingNewline } = splitTextLines(text);
  const chunks = [];
  let context = [];
  let i = 0;

  function flushContext() {
    if (context.length > 0) {
      chunks.push({ type: 'context', lines: context });
      context = [];
    }
  }

  while (i < lines.length) {
    const line = lines[i];
    if (!line.startsWith('<<<<<<< ')) {
      context.push(line);
      i++;
      continue;
    }

    flushContext();
    i++;
    const ours = [];
    while (i < lines.length && lines[i] !== '=======') {
      ours.push(lines[i]);
      i++;
    }
    if (i >= lines.length) {
      context.push('<<<<<<<');
      context.push(...ours);
      break;
    }

    i++;
    const theirs = [];
    while (i < lines.length && !lines[i].startsWith('>>>>>>> ')) {
      theirs.push(lines[i]);
      i++;
    }
    if (i < lines.length) i++;

    chunks.push({ type: 'conflict', ours, theirs });
  }

  flushContext();
  return { chunks, hasTrailingNewline };
}

async function gitReadConflictFile(cwd, file) {
  if (!cwd || !file) return null;
  const stageRaw = await gitExec(['ls-files', '-u', '--', file], cwd, 10000);
  const stageEntries = [];
  for (const line of normalizeLineEndings(stageRaw).split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^(\d+)\s+([0-9a-f]{40})\s+(\d)\t(.+)$/);
    if (m) stageEntries.push({ mode: m[1], hash: m[2], stage: parseInt(m[3], 10), file: m[4] });
  }

  let worktree = '';
  try {
    const res = await hecaton.fs.read_file({ path: repoFilePath(cwd, file) });
    worktree = typeof res === 'string' ? res : (res && res.content) ? res.content : '';
  } catch {
    worktree = '';
  }

  const [base, ours, theirs] = await Promise.all([
    gitExec(['show', `:1:${file}`], cwd, 10000),
    gitExec(['show', `:2:${file}`], cwd, 10000),
    gitExec(['show', `:3:${file}`], cwd, 10000),
  ]);

  const parsed = parseConflictMarkerContent(worktree);
  const oursStage = stageEntries.find(entry => entry.stage === 2);
  const theirsStage = stageEntries.find(entry => entry.stage === 3);
  const baseStage = stageEntries.find(entry => entry.stage === 1);

  return {
    file,
    base: normalizeLineEndings(base),
    ours: normalizeLineEndings(ours),
    theirs: normalizeLineEndings(theirs),
    worktree: normalizeLineEndings(worktree),
    chunks: parsed.chunks,
    hasTrailingNewline: parsed.hasTrailingNewline,
    stages: {
      base: baseStage || null,
      ours: oursStage || null,
      theirs: theirsStage || null,
    },
  };
}

async function gitWriteConflictResolution(cwd, file, content) {
  try {
    await hecaton.fs.write_file({ path: repoFilePath(cwd, file), content });
    return null;
  } catch (e) {
    return e && e.message ? e.message : t('git.failedWriteConflictResolution');
  }
}

module.exports = {
  git,
  gitExec,
  gitExecChecked,
  gitReadJob,
  gitProcessSucceeded,
  isLongPathFailure, intentToAddFailurePath,
  unquoteGitPath, isUnnameablePath,
  resolveWorkTreeRoot, findGitDirFromDisk, commonDirFromDisk,
  gitIsRepo, gitBranch, gitStatus, gitDiff, gitDiffUntracked,
  gitStage, gitUnstage, gitStageAll, gitUnstageAll, gitStageEntries, gitAddExplicitFiles, gitCommit,
  gitStashRefs, gitShowRef, gitStashDiff, gitLogCommits,
  gitRebaseState, gitOperationState, gitRebase, gitRebaseContinue, gitRebaseAbort, gitRebaseSkip,
  gitCheckoutOurs, gitCheckoutTheirs,
  gitMergeContinue, gitMergeAbort, gitCherryPickContinue, gitCherryPickAbort, gitCherryPickSkip,
  gitRevertContinue, gitRevertAbort, gitRevertSkip, gitWriteRebaseMessage,
  gitBranches, parseUpstreamTrack, gitRemoteBranches, gitRemotes, gitWorktrees, gitWorktreeListRaw, parseWorktreeList, gitReflogRecoveries, gitRemoteAdd,
  gitRenameBranch, gitDeleteBranch, gitSetUpstream, gitUnsetUpstream, gitGetRemoteUrl,
  gitCherryPick, gitCherryPickNoCommit, gitRevert, gitCheckoutRef, gitCreateBranch, gitCreateTag,
  gitReset, gitMerge, gitFormatPatch, gitCommitInfo, gitCommitMessage,
  gitAheadBehind, gitFetch, gitPull, gitPush, gitStashSave, gitStashPop,
  gitStashApply, gitStashDrop, gitStashRename,
  gitDiscardFile, gitRemoveFromRepo, gitStashFile, gitStashFiles, gitIgnorePattern,
  gitFileHistory, gitBlameFile, gitFilePatch,
  gitReadConflictFile, gitWriteConflictResolution,
  gitFreshLog, gitShowCommitFile,
  gitStatusSplit, gitStatusPorcelain, gitStatusPaths, statusPathsFit, parseStatusPorcelain, statusSnapshotFromOutput, markCurrentWorktree, parseDiffOutput, parseLsFilesOutput,
  gitGetConfig, gitGetConfigLocal, gitGetConfigGlobal, gitSetConfig, gitEnableLongPaths, gitIntentToAddPaths, gitUnsetConfigLocal,
  gitFetchAsync, gitPullAsync, gitPushAsync,
  gitCheckRebaseConflicts,
  gitRebaseAsync, gitRebaseContinueAsync, gitRebaseAbortAsync, gitRebaseSkipAsync,
  gitIsRebaseNoop,
  gitMergeAsync, gitResetAsync, gitCheckoutRefAsync, gitCherryPickAsync, gitCherryPickNoCommitAsync, gitRevertAsync,
  gitCommitAsync, gitStashSaveAsync, gitStashPopAsync,
  gitCommitAmendAsync, gitCommitAmendMessageOnlyAsync, gitResetModeAsync,
  parseDiffHunks, buildHunkPatchText, gitApplyPatchText,
  gitRewordCommitAsync, gitSquashIntoParentAsync, gitDropCommitAsync, gitEditCommitAsync,
  gitStageAsync, gitUnstageAsync,
  gitStageMultiple, gitUnstageMultiple,
  gitMergeFastForwardAsync, gitPullFastForwardAsync, gitPushToRemoteAsync, gitPushHeadToBranchAsync, gitPullFromRemoteAsync, gitFetchIntoBranchAsync, gitFetchRemoteAsync,
  gitPullRebaseAsync, gitForcePushAsync, gitPushDeleteBranchAsync, gitPushBranchToRemoteAsync,
  splitUpstreamRef,
  gitPushTagsAsync, gitPushTagAsync, gitPushDeleteTagAsync,
  gitRemoteRemove, gitRemoteRename, gitRemoteSetUrl, gitRemotePruneAsync,
  gitDeleteTag, gitCreateTagAnnotated, gitApplyPatchFromText,
  gitWorktreeAdd, gitWorktreeRemove, gitWorktreePruneAsync, gitBranchExists,
  gitInit, gitCloneAsync, gitCleanUntrackedAsync, gitDiscardAllChangesAsync,
};
