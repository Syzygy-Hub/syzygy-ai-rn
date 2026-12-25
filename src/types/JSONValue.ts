import { AIError } from '../contracts/AIError';

export type JSONValue =
  null | boolean | number | string | JSONValue[] | { [key: string]: JSONValue };

export type JSONObject = { [key: string]: JSONValue };
export type JSONArray = JSONValue[];

/** Helpers for working with {@link JSONValue}. Accessors return `undefined` on a type mismatch. */
export const JSONValue = {
  /** Parses JSON text. Throws an `AIError` with code `invalid_response` if it is not JSON. */
  parse(text: string): JSONValue {
    try {
      return JSON.parse(text) as JSONValue;
    } catch (cause) {
      throw new AIError('invalid_response', 'Text is not valid JSON', { cause });
    }
  },

  /** Serialises a value. Whole numbers are written without a decimal point. */
  stringify(value: JSONValue): string {
    return JSON.stringify(value);
  },

  string(value: JSONValue | undefined): string | undefined {
    return typeof value === 'string' ? value : undefined;
  },

  number(value: JSONValue | undefined): number | undefined {
    return typeof value === 'number' ? value : undefined;
  },

  int(value: JSONValue | undefined): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
  },

  bool(value: JSONValue | undefined): boolean | undefined {
    return typeof value === 'boolean' ? value : undefined;
  },

  array(value: JSONValue | undefined): JSONArray | undefined {
    return Array.isArray(value) ? value : undefined;
  },

  object(value: JSONValue | undefined): JSONObject | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
  },
};
