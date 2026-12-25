// Run by test/unit.test.mjs with the choices of scripts/test.mjs.
import { describe, it, test, timed } from '../parts.mjs';

describe('group', () => {
  for (const n of [1, 2, 3, 4, 5]) it(`in a group ${n}`, () => {});
  timed('timed 1', () => {});
  it('skipped here', { skip: 'a reason' }, () => {});
  timed('timed 2', () => {});
});
test('at the top', () => {});
timed('timed 3', () => {});
