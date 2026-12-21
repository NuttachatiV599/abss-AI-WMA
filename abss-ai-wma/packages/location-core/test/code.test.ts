import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCode, parseCode, patternFor, compareParts, isValidZone, RACK_PATTERN, FLOOR_PATTERN } from '../src/code.ts';

test('formats the blueprint example A-01-02-01', () => {
  assert.equal(formatCode(RACK_PATTERN, { zone: 'A', row: 1, bay: 2, level: 1 }), 'A-01-02-01');
});

test('formats a floor block code with three parts, as in the MVP doc', () => {
  assert.equal(formatCode(FLOOR_PATTERN, { zone: 'F1', row: 2, bay: 3 }), 'F1-02-03');
});

test('adds POS only when a cell holds several positions', () => {
  assert.equal(patternFor(RACK_PATTERN, 1), RACK_PATTERN);
  assert.equal(formatCode(patternFor(RACK_PATTERN, 2), { zone: 'B', row: 3, bay: 1, level: 2, pos: 2 }), 'B-03-01-02-02');
});

test('prints letter levels when the pattern asks for them', () => {
  assert.equal(formatCode('{ZONE}-{ROW}-{BAY}-{LEVEL:alpha}', { zone: 'A', row: 1, bay: 2, level: 3 }), 'A-01-02-C');
});

test('appends a split sub code', () => {
  assert.equal(formatCode(FLOOR_PATTERN, { zone: 'F1', row: 2, bay: 3, sub: 'A' }), 'F1-02-03-A');
});

test('round-trips through parseCode', () => {
  const cases: [string, string][] = [
    [RACK_PATTERN, 'A-01-02-01'],
    [FLOOR_PATTERN, 'F1-02-03'],
    [FLOOR_PATTERN, 'F1-02-03-A'],
    [patternFor(RACK_PATTERN, 2), 'B-03-01-02-02'],
    ['{ZONE}-{ROW}-{BAY}-{LEVEL:alpha}', 'CL-10-99-T'],
  ];
  for (const [pattern, code] of cases) {
    const parts = parseCode(pattern, code);
    assert.ok(parts, code);
    assert.equal(formatCode(pattern, parts), code);
  }
});

test('parse is forgiving about case and spaces from a scanner', () => {
  assert.deepEqual(parseCode(FLOOR_PATTERN, ' f1-02-03 '), { zone: 'F1', row: 2, bay: 3 });
});

test('rejects codes that do not fit the pattern', () => {
  assert.equal(parseCode(RACK_PATTERN, 'A-01-02'), null);
  assert.equal(parseCode(RACK_PATTERN, 'A-1-02-01'), null);
  assert.equal(parseCode(RACK_PATTERN, 'A-00-02-01'), null);
  assert.equal(parseCode(FLOOR_PATTERN, 'O1-02-03'), null);
});

test('zones skip I and O so labels never read as 1 and 0', () => {
  assert.ok(isValidZone('A') && isValidZone('F1') && isValidZone('CL'));
  assert.ok(!isValidZone('I') && !isValidZone('O') && !isValidZone('a') && !isValidZone('ABC'));
  assert.throws(() => formatCode(RACK_PATTERN, { zone: 'O', row: 1, bay: 1, level: 1 }), RangeError);
});

test('rejects numbers outside 1–99', () => {
  assert.throws(() => formatCode(RACK_PATTERN, { zone: 'A', row: 100, bay: 1, level: 1 }), RangeError);
  assert.throws(() => formatCode(RACK_PATTERN, { zone: 'A', row: 1, bay: 1 }), /needs level/);
});

test('sorts the way people walk the floor', () => {
  const codes = ['A-02-01-01', 'A-01-10-01', 'A-01-02-02', 'A-01-02-01'];
  const sorted = codes.map((c) => parseCode(RACK_PATTERN, c)!).sort(compareParts).map((p) => formatCode(RACK_PATTERN, p));
  assert.deepEqual(sorted, ['A-01-02-01', 'A-01-02-02', 'A-01-10-01', 'A-02-01-01']);
});
