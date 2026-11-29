// 커밋 메시지 입력란의 줄바꿈 배치.
//
// 메시지는 한 문자열(줄 구분은 '\n')이고, 화면에는 입력란 폭에 맞춰 접어서 그린다. 여기서는
// 그 "화면 줄"을 계산한다 — 그리기(render.js)와 커서 이동·클릭(input.js)이 같은 배치를 본다.
// 화면 줄은 { start, end, hard } 이다. start/end 는 메시지 안의 문자 인덱스(end 는 미포함,
// 줄바꿈 문자는 어느 줄에도 들지 않는다), hard 는 그 줄이 논리 줄의 끝(뒤가 '\n' 이거나 메시지 끝)인지다.

const { isWide, visLen } = require('./text');

let _memo = { msg: null, width: 0, rows: null };

function wrap(msg, width) {
  width = Math.max(2, width | 0);
  const rows = [];
  const n = msg.length;  // i18n-ok: 문자 인덱스(커서·substring) — 표시 폭이 아니다
  let i = 0, rowStart = 0, vis = 0, lastBreak = -1;
  while (i < n) {
    const cp = msg.codePointAt(i);
    if (cp === 10) {
      rows.push({ start: rowStart, end: i, hard: true });
      i++; rowStart = i; vis = 0; lastBreak = -1;
      continue;
    }
    const w = isWide(cp) ? 2 : 1;
    if (vis + w > width) {
      // 낱말 사이(공백 뒤)에서 접을 수 있으면 거기서, 없으면 글자 단위로 접는다.
      const at = lastBreak > rowStart && lastBreak < i ? lastBreak : i;
      rows.push({ start: rowStart, end: at, hard: false });
      rowStart = at;
      vis = at === i ? 0 : visLen(msg.substring(at, i));
      lastBreak = -1;
    }
    vis += w;
    i += cp > 0xFFFF ? 2 : 1;
    if (cp === 32) lastBreak = i;
  }
  rows.push({ start: rowStart, end: n, hard: true });
  return rows;
}

// 같은 메시지·폭이면 지난 배치를 그대로 돌려준다 — 한 프레임에 높이 계산·그리기·커서가 모두 부른다.
function rows(msg, width) {
  if (_memo.rows && _memo.msg === msg && _memo.width === width) return _memo.rows;
  _memo = { msg, width, rows: wrap(msg, width) };
  return _memo.rows;
}

// 커서가 놓인 화면 줄. 접힌 자리(앞 줄의 end == 다음 줄의 start)에서는 다음 줄 맨 앞으로 본다.
function rowOf(rowList, cursor) {
  for (let r = 0; r < rowList.length; r++) {
    const row = rowList[r];
    if (cursor >= row.start && (cursor < row.end || (cursor === row.end && row.hard))) return r;
  }
  return rowList.length - 1;
}

// 화면 줄 안에서 표시 칸 col 에 해당하는 문자 인덱스.
function indexAt(msg, row, col) {
  let i = row.start, vis = 0;
  while (i < row.end) {
    const cp = msg.codePointAt(i);
    const w = isWide(cp) ? 2 : 1;
    if (vis + w > col) break;
    vis += w;
    i += cp > 0xFFFF ? 2 : 1;
  }
  // 접힌 줄의 끝은 다음 줄의 시작이다 — 이 줄에 머물도록 마지막 글자 앞에 둔다.
  if (!row.hard && i >= row.end && row.end > row.start) {
    const lastIsPair = row.end - row.start >= 2 && msg.codePointAt(row.end - 2) > 0xFFFF;
    i = row.end - (lastIsPair ? 2 : 1);
  }
  return i;
}

// 위/아래 화살표: 화면 줄 단위로 옮긴다. 더 갈 줄이 없으면 그대로다.
function moveVertical(msg, width, cursor, dir) {
  const list = rows(msg, width);
  const r = rowOf(list, cursor);
  const target = r + dir;
  if (target < 0 || target >= list.length) return cursor;
  const col = visLen(msg.substring(list[r].start, cursor));
  return indexAt(msg, list[target], col);
}

module.exports = { wrap, rows, rowOf, indexAt, moveVertical };
