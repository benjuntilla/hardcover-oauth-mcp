/** Drops unset fields so an SDK patch sends only what the caller asked to change. */
import { Predicate, Record as Rec } from "effect"

/**
 * A patch with the unset fields left out.
 * @param {object} fields The fields the caller may have set.
 * @returns {object} The fields that were set.
 */
const defined = <Value>(fields: Readonly<Record<string, Value | undefined>>): Readonly<Record<string, Value>> =>
  Rec.filter(fields, Predicate.isNotUndefined)

/**
 * Whether a patch has no field set.
 * @param {object} fields The patch.
 * @returns {boolean} True when every field was left unset.
 */
const isBlank = <Value>(fields: Readonly<Record<string, Value>>): boolean => Rec.isEmptyReadonlyRecord(fields)

/**
 * Application module, not a public API.
 * @internal
 */
export { defined, isBlank }
