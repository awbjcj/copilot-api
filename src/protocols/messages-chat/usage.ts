import type { AnthropicUsage } from "~/lib/types/anthropic"
import type {
  ChatCompletionChunk,
  ChatUsageSnapshot,
} from "~/lib/types/chat-completions"

// Chat reports cumulative totals. Cache counts can arrive independently of
// prompt tokens. Keep the inclusive count until the final conversion.
export function collectChatUsage(
  usage: ChatCompletionChunk["usage"],
  snapshot: ChatUsageSnapshot = {},
): ChatUsageSnapshot {
  if (!usage) return snapshot
  const details = usage.prompt_tokens_details
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  if (usage.prompt_tokens != null) snapshot.prompt = usage.prompt_tokens
  if (usage.completion_tokens != null)
    snapshot.completion = usage.completion_tokens
  if (details?.cached_tokens != null) snapshot.read = details.cached_tokens
  if (details?.cache_creation_input_tokens != null)
    snapshot.creation = details.cache_creation_input_tokens
  if (reasoning != null) snapshot.reasoning = reasoning
  return snapshot
}

export function finishChatUsage(
  snapshot: ChatUsageSnapshot = {},
): AnthropicUsage {
  const { prompt, completion, read, creation, reasoning } = snapshot
  const cached = (read ?? 0) + (creation ?? 0)
  if (
    prompt == null
    || completion == null
    || cached > prompt
    || Object.values(snapshot).some(
      (v: number) => !Number.isSafeInteger(v) || v < 0,
    )
  )
    return { input_tokens: 0, output_tokens: 0, estimated: true }
  return {
    input_tokens: prompt - cached,
    output_tokens: completion,
    ...(read != null && { cache_read_input_tokens: read }),
    ...(creation != null && { cache_creation_input_tokens: creation }),
    ...(reasoning != null && { reasoning_tokens: reasoning }),
  }
}
