import * as Schema from "effect/Schema";
import { HexColor, TrimmedNonEmptyString } from "./baseSchemas.ts";

// A monotonic timestamp plus a random edit ID gives concurrent edits a stable winner.
const ThreadGroupRevision = TrimmedNonEmptyString.check(Schema.isPattern(/^\d{16}:[^\s]+$/));

export const CustomThreadGroup = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  orderKey: TrimmedNonEmptyString,
  // Missing on older catalogs; groups default to below Active.
  aboveActive: Schema.optionalKey(Schema.Boolean),
  // Carries its own revision and merges on its own, so an edit by a peer that predates colors
  // (which drops this field) neither erases a color nor revives a cleared one. Null is cleared.
  color: Schema.optionalKey(
    Schema.Struct({ value: Schema.NullOr(HexColor), revision: ThreadGroupRevision }),
  ),
  revision: ThreadGroupRevision,
  // Retained so reconnecting servers cannot resurrect a deleted group.
  deleted: Schema.Boolean,
});
export type CustomThreadGroup = typeof CustomThreadGroup.Type;
export const CustomThreadGroups = Schema.Array(CustomThreadGroup);
