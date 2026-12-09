import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Logger, redact, redactObject } from '../logger.js';

test('redact masks hex private keys', () => {
  const out = redact('key=0x' + 'ab'.repeat(32));
  assert.ok(!out.includes('ab'.repeat(32)));
  assert.ok(out.includes('***REDACTED***'));
});

test('redact masks JWTs and url credentials', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop';
  assert.ok(!redact(`auth=${jwt}`).includes(jwt));
  const url = 'https://user:hunter2@rpc.example.com/v1';
  const masked = redact(url);
  assert.ok(!masked.includes('hunter2'));
  assert.ok(masked.includes('***REDACTED***@'));
});

test('redactObject masks secret-named fields at any depth', () => {
  const out = redactObject(
    { msg: 'hello' },
    {
      privateKey: '0xdeadbeef',
      password: 'hunter2',
      apiKey: 'abc',
      nested: { secret: 'x', wallet: { private_key: 'y' } },
    },
  );
  const s = JSON.stringify(out);
  assert.ok(!s.includes('deadbeef'));
  assert.ok(!s.includes('hunter2'));
  assert.ok(!s.includes('"x"'));
  assert.ok(!s.includes('"y"'));
  assert.equal(out.msg, 'hello');
});

test('redactObject keeps legitimate token addresses readable', () => {
  const mint = '9n4nbM75f5Ui33ZbPYXn59EwSG7C5eAvm9K9g9WqEY1p';
  const out = redactObject({ msg: 'buying' }, { token: mint, mint });
  assert.equal(out.token, mint);
  assert.equal(out.mint, mint);
});

test('logger writes one redacted line per call', () => {
  const lines: string[] = [];
  const logger = new Logger({ level: 'debug', sink: (l) => lines.push(l), timestamps: false });
  logger.info('trade', { privateKey: '0x' + '11'.repeat(32), amount: '1' });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('11'.repeat(32)));
  assert.ok(lines[0].includes('amount=1'));
});

test('logger honours the level threshold', () => {
  const lines: string[] = [];
  const logger = new Logger({ level: 'warn', sink: (l) => lines.push(l), timestamps: false });
  logger.debug('nope');
  logger.info('nope');
  logger.warn('yes');
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes('yes'));
});

test('logger json output stays valid json', () => {
  const lines: string[] = [];
  const logger = new Logger({ level: 'debug', json: true, sink: (l) => lines.push(l) });
  logger.info('trade', { privateKey: 'secret-value' });
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.msg, 'trade');
  assert.equal(parsed.privateKey, '***REDACTED***');
});
