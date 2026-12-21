import test from 'node:test';
import assert from 'node:assert/strict';
import { compactTokens, share, delta, dateLabel, startedLabel, prettyModel, rangeNote } from '../dashboard/public/format.js';

test('token formatting retains three significant digits across compact units', () => {
  for (const [value, expected] of [[0, '0'], [999, '999'], [982000000, '982M'], [3680000000, '3.68B'],
    [43100000000, '43.1B'], [6280000000, '6.28B'], [1000000000000, '1T']]) assert.equal(compactTokens(value), expected);
});

test('shares and deltas handle empty periods and signed changes', () => {
  assert.equal(share(0, 0), '0.0%'); assert.equal(share(855, 1000), '85.5%');
  assert.equal(share(994, 1000), '99.4%');
  assert.equal(delta(122, 100), '+22%'); assert.equal(delta(0, 100), '−100%');
  assert.equal(delta(100, 100), '0%'); assert.equal(delta(100, 0), '—');
  assert.deepEqual(['today', 'week', 'month', 'last30'].map(rangeNote),
    ['vs yesterday', 'vs previous 7 days', 'vs previous 30 days', 'vs previous 30 days']);
});

test('date labels use local calendar dates and model names preserve unknown names', () => {
  assert.equal(dateLabel('2026-10-04'), 'Oct 4');
  assert.equal(dateLabel('2026-10-04', 0), '00:00'); assert.equal(dateLabel('2026-10-04', 23), '23:00');
  assert.equal(startedLabel(new Date(2026, 9, 4, 14, 13).getTime()), '4 Oct, 14:13');
  for (const [input, expected] of [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ['claude-fable-5-1', 'Claude Fable 5.1'], ['claude-sonnet-5', 'Claude Sonnet 5'],
    ['gpt-6.1-sol', 'gpt-6.1-sol'], ['claude-opus-5-5-extra', 'claude-opus-5-5-extra']]) assert.equal(prettyModel(input), expected);
});
