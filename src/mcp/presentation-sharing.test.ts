import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { blockBytes } from './presentation-sharing.ts';

test('scores complete line blocks including UTF-8 and terminating newlines', () => {
  assert.equal(blockBytes([]), 0);
  assert.equal(blockBytes(['é', 'a']), 5);
});
