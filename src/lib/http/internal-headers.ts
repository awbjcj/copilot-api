export const FULL_MODEL_CATALOG_HEADER = "x-full-model-catalog"

export function stripInternalRequestHeaders(headers: Headers): Headers {
  const forwarded = new Headers(headers)
  forwarded.delete(FULL_MODEL_CATALOG_HEADER)
  forwarded.delete("x-vsda-protocol")
  forwarded.delete("x-vsda-session")
  forwarded.delete("x-vsda-native")
  return forwarded
}
