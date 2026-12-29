/**
 * One log line per generic GraphQL call, to show which Hardcover fields deserve a tool of their own.
 *
 * PRIVACY.md lists what the line holds, so change both together. Nothing the caller wrote may reach it: no aliases,
 * operation names, arguments, variables, or names Hardcover's published schema doesn't have.
 */
import { Array as Arr, Cause, Console, Effect, Exit, Option, Order, Record as Rec, pipe } from "effect"
import type { HardcoverError } from "#src/hardcover/errors.ts"
import { OPERATIONS } from "#src/hardcover/api-index.ts"
import type { OperationShape } from "#src/hardcover/guard.ts"

interface CallLine {
  readonly event: "generic_graphql_call"
  readonly operation: "query" | "mutation" | "unknown"
  /** `failed` is a defect or an interrupted call, which have no error kind. */
  readonly outcome: "ok" | "failed" | HardcoverError["kind"]
  /** Published names, sorted and joined by commas: Workers Logs can filter and group by text, but not by a list's items. */
  readonly rootFields: string
  readonly tool: string
  /** Whether the document also asked for a root field Hardcover doesn't publish. */
  readonly unknownField: boolean
}

interface FinishedCall {
  readonly exit: Exit.Exit<unknown, HardcoverError>
  /** None when the document had no single readable operation. */
  readonly shape: Option.Option<OperationShape>
  readonly tool: string
}

// An own-property check: a made-up field called `constructor` must not count as published.
const isPublished = (name: string): boolean => Rec.has(OPERATIONS, name)

const operationOf = (shape: OperationShape): CallLine["operation"] => (shape.operation === "subscription" ? "unknown" : shape.operation)

const outcomeOf = (exit: FinishedCall["exit"]): CallLine["outcome"] =>
  Exit.match(exit, {
    onFailure: (cause) =>
      Option.match(pipe(cause, Cause.findErrorOption), {
        onNone: () => "failed" as const,
        onSome: (error) => error.kind,
      }),
    onSuccess: () => "ok" as const,
  })

const callLine = (call: FinishedCall): CallLine => {
  const names = pipe(
    Option.toArray(call.shape),
    Arr.flatMap((shape) => shape.rootFields),
  )
  return {
    event: "generic_graphql_call",
    operation: Option.match(call.shape, { onNone: () => "unknown" as const, onSome: operationOf }),
    outcome: outcomeOf(call.exit),
    rootFields: pipe(names, Arr.filter(isPublished), Arr.dedupe, Arr.sort(Order.String), Arr.join(",")),
    tool: call.tool,
    unknownField: !pipe(names, Arr.every(isPublished)),
  }
}

/**
 * Logs a finished generic GraphQL call as one object, which Workers Logs indexes by field. It never fails the call.
 * @param {FinishedCall} call The tool, what its document asked for, and how the call ended.
 * @returns {Effect.Effect<void>} Done, whether or not the line was written.
 */
const logCall = (call: FinishedCall): Effect.Effect<void> => Effect.suspend(() => Console.log(callLine(call))).pipe(Effect.ignoreCause)

/**
 * Application module, not a public API.
 * @internal
 */
export { logCall }
