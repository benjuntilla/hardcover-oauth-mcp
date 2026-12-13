/** Values from the host are untrusted, including the tool result. */
type JsonObject = Readonly<Record<string, unknown>>

const isRecord = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value)

const objectAt = (value: unknown, key: string): JsonObject => {
  const child = isRecord(value) ? value[key] : undefined
  return isRecord(child) ? child : {}
}

export { isRecord, objectAt }
export type { JsonObject }
