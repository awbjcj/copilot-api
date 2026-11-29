import consola from "consola"
import {
  getGitHubApiBaseUrl,
  githubUserHeaders,
} from "~/lib/providers/api-config"
import { HTTPError } from "~/lib/http/http-error"
import { state, type State } from "~/lib/state"

export async function getGitHubUser(
  githubToken?: string,
  runtime: State = state,
) {
  const resolvedGithubToken = githubToken ?? runtime.githubToken
  if (!resolvedGithubToken) {
    throw new Error("GitHub token not found")
  }

  const authState = { ...runtime, githubToken: resolvedGithubToken }
  const response = await fetch(`${getGitHubApiBaseUrl(runtime)}/user`, {
    headers: githubUserHeaders(authState),
    redirect: runtime.enterpriseDomain ? "error" : undefined,
  })

  if (!response.ok) {
    if (!runtime.enterpriseDomain) {
      consola.error(
        "Failed to get Github user response body",
        await response.clone().text(),
      )
    }

    throw new HTTPError("Failed to get GitHub user", response)
  }

  return (await response.json()) as GithubUserResponse
}

// Trimmed for the sake of simplicity
interface GithubUserResponse {
  login: string
}
