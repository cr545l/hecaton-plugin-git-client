require('./helpers/git-mutation-host');
const test = require('node:test');
const assert = require('node:assert/strict');
const nodePath = require('path');

const { gitInit } = require('../git');

// init 성공 뒤 .gitignore 가 없으면 기본 무시 목록을 만든다. 이미 있으면 그대로 둔다.
function mockHost({ initResult, gitignoreExists }) {
  const calls = [], writes = [];
  global.hecaton = {
    process: { exec: async params => { calls.push(params); return initResult; } },
    fs: {
      stat: async () => ({ exists: gitignoreExists }),
      write_file: async params => { writes.push(params); return { ok: true }; },
    },
  };
  return { calls, writes };
}

test('init writes the default .gitignore when none exists', async () => {
  const { calls, writes } = mockHost({
    initResult: { ok: true, exit_code: 0, stdout: '', stderr: '' }, gitignoreExists: false,
  });
  const err = await gitInit('C:\\repo');
  assert.equal(err, null);
  assert.deepEqual(calls[0].args, ['init']);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, nodePath.join('C:\\repo', '.gitignore'));
  assert.equal(writes[0].content, '/.hecaton/.data/*\npalette_usage.json\n');
});

test('init keeps an existing .gitignore', async () => {
  const { writes } = mockHost({
    initResult: { ok: true, exit_code: 0, stdout: '', stderr: '' }, gitignoreExists: true,
  });
  assert.equal(await gitInit('C:\\repo'), null);
  assert.equal(writes.length, 0);
});

test('failed init does not write .gitignore', async () => {
  const { writes } = mockHost({
    initResult: { ok: false, exit_code: 128, stdout: '', stderr: 'fatal: nope' }, gitignoreExists: false,
  });
  assert.ok(await gitInit('C:\\repo'));
  assert.equal(writes.length, 0);
});
