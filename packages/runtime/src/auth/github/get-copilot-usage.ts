import consola from "consola"
import { getGitHubApiBaseUrl, githubHeaders } from "../../providers/api-config"
import { CopilotUpstreamError } from "../../http/http-error"
import { state, type State } from "../../state"

export type CopilotAccountType = "individual" | "business" | "enterprise"

export const getCopilotUsage = async (
  githubToken?: string,
  signal?: AbortSignal,
  redactError = false,
  runtime: State = state,
): Promise<CopilotUsageResponse | null> => {
  const resolvedGithubToken = githubToken ?? runtime.githubToken
  if (!resolvedGithubToken) {
    return null
  }

  const authState = { ...runtime, githubToken: resolvedGithubToken }
  const response = await fetch(
    `${getGitHubApiBaseUrl(runtime)}/copilot_internal/user`,
    {
      headers: githubHeaders(authState),
      signal,
      redirect: runtime.enterpriseDomain ? "error" : undefined,
    },
  )

  if (!response.ok) {
    if (redactError) throw new Error("GitHub Copilot usage request failed.")
    if (!runtime.enterpriseDomain) {
      consola.error(
        "Failed to get Copilot user response body",
        await response.clone().text(),
      )
    }

    throw new CopilotUpstreamError("Failed to get Copilot usage", response)
  }

  return (await response.json()) as CopilotUsageResponse
}

export const getCopilotAccountType = async (
  githubToken?: string,
): Promise<CopilotAccountType> => {
  const usage = await getCopilotUsage(githubToken)
  if (!usage) {
    throw new Error("GitHub token not found")
  }

  return parseCopilotAccountType(usage.copilot_plan)
}

export function parseCopilotAccountType(planName?: string): CopilotAccountType {
  const plan = (planName ?? "").toLowerCase()

  if (plan.includes("enterprise")) return "enterprise"
  if (plan.includes("business")) return "business"
  return "individual"
}

export interface QuotaDetail {
  entitlement: number
  overage_count: number
  overage_permitted: boolean
  percent_remaining: number
  quota_id: string
  quota_remaining: number
  remaining: number
  unlimited: boolean
}

interface QuotaSnapshots {
  chat: QuotaDetail
  completions: QuotaDetail
  premium_interactions: QuotaDetail
}

export interface CopilotUsageResponse {
  login: string
  access_type_sku: string
  analytics_tracking_id: string
  assigned_date: string
  can_signup_for_limited: boolean
  chat_enabled: boolean
  copilot_plan?: string
  organization_login_list: Array<unknown>
  organization_list: Array<unknown>
  quota_reset_date: string
  quota_snapshots: QuotaSnapshots
  endpoints: {
    api: string
    telemetry: string
  }
  token_based_billing?: boolean
}
