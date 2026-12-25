// describe, it and the hooks of node:test, with a choice of tests from the environment.
// scripts/test.mjs sets it; a test file run by hand (node --test test/x.test.mjs) runs everything.
//
//   SEEK2MP4_TEST_SHARD=2/3           every third test of the file, from the second on
//   SEEK2MP4_TEST_TIMING=skip | only  leave out, or run only, the tests written with timed()
//
// timed() is for a test that fails when the machine is busy: one with a time limit, one that needs
// something to happen before something else, or one that looks at every process of the machine.
// Those run last, one at a time.
import { after, before, describe, it as nodeIt, mock } from 'node:test';

const [shard, shards] = (process.env.SEEK2MP4_TEST_SHARD || '1/1').split('/').map(Number);
if (!(shard >= 1 && shard <= shards)) throw new Error(`SEEK2MP4_TEST_SHARD must look like 2/3, got ${process.env.SEEK2MP4_TEST_SHARD}`);
const timing = process.env.SEEK2MP4_TEST_TIMING || '';

const everyNth = () => {
  let seen = 0;
  return (...args) => (seen++ % shards === shard - 1 ? nodeIt(...args) : undefined);
};
// node:test reports where it() was called, so the original is used whenever nothing is left out.
const choose = (leftOutBy) => (timing === leftOutBy ? () => undefined : shards > 1 ? everyNth() : nodeIt);

const it = choose('only');
const timed = choose('skip');

export { after, before, describe, it, it as test, mock, timed };
