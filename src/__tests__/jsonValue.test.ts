import * as fs from 'fs';
import * as path from 'path';
import { JSONValue, SYZYGY_AI_VERSION } from '../index';

describe('JSONValue', () => {
  it('parses and reads typed values', () => {
    const root = JSONValue.object(JSONValue.parse('{"n":2.0,"s":"a","b":true,"l":[1.5]}'));
    expect(JSONValue.int(root?.n)).toBe(2);
    expect(JSONValue.string(root?.s)).toBe('a');
    expect(JSONValue.bool(root?.b)).toBe(true);
    expect(JSONValue.array(root?.l)).toEqual([1.5]);
    expect(JSONValue.int(1.5)).toBeUndefined();
    expect(JSONValue.number('1')).toBeUndefined();
    expect(JSONValue.object([])).toBeUndefined();
  });

  it('writes whole numbers without .0', () => {
    expect(JSONValue.stringify(JSONValue.parse('[2.0,2.5]'))).toBe('[2,2.5]');
  });

  it('throws invalid_response for bad text', () => {
    expect(() => JSONValue.parse('{')).toThrow(
      expect.objectContaining({ code: 'invalid_response' }),
    );
  });
});

describe('version', () => {
  it('matches package.json and syzygy.yml', () => {
    const read = (file: string): string =>
      fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');
    expect(JSON.parse(read('package.json')).version).toBe(SYZYGY_AI_VERSION);
    expect(read('syzygy.yml')).toContain(`version: ${SYZYGY_AI_VERSION}`);
  });
});
