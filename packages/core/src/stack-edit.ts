import { isCollection, isMap, parseDocument, stringify } from "yaml";
import { parseStack, type Stack } from "./stack.js";
import { deployOrder } from "./wiring.js";

/** One change to stack.yaml: the value at `path` (keys from the top), or no value to delete it. */
export interface StackChange {
  path: readonly string[];
  /** undefined deletes the key. */
  value?: unknown;
}

/**
 * Apply changes to stack.yaml text and validate the result as `plan` and `up` would: the schema, then the
 * wiring (unknown references, cycles). The file is edited as a YAML document, so comments and formatting
 * outside the changed keys stay. Throws the readable schema or wiring error; nothing is half-applied.
 */
export function editStackYaml(text: string, changes: readonly StackChange[], opts: { wiring?: boolean } = {}): { text: string; stack: Stack } {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new Error(`stack.yaml is not valid YAML: ${doc.errors[0]!.message}`);
  if (!isMap(doc.contents)) throw new Error("stack.yaml must be a mapping (project, usage, components)");
  for (const change of changes) {
    if (change.path.length === 0) throw new Error("A change needs a path");
    if (change.value === undefined) {
      doc.deleteIn(change.path);
      // An env or proxy map left empty goes too, rather than staying behind as `env: {}`.
      for (let depth = change.path.length - 1; depth >= 3; depth--) {
        const parent = doc.getIn(change.path.slice(0, depth), true);
        if (!isCollection(parent) || parent.items.length > 0) break;
        doc.deleteIn(change.path.slice(0, depth));
      }
    } else {
      doc.setIn(change.path, change.value);
    }
  }
  const out = doc.toString();
  const stack = parseStack(out);
  // wiring: false checks the schema only, for a step in a series of edits that is checked whole at the end.
  if (opts.wiring !== false) deployOrder(stack);
  return { text: out, stack };
}

/** Block-style YAML for a value, as stack.yaml is written (for new files and previews). */
export const toYaml = (value: unknown): string => stringify(value);
