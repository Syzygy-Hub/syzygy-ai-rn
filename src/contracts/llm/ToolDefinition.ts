import type { JSONObject } from '../../types/JSONValue';

/** A tool as described to the model. */
export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema of the arguments object. */
  inputSchema: JSONObject;
}
