import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { hooks } from "../plugin/claude/agent-inject/hooks/hooks.json"

const script = fileURLToPath(
  new URL(
    "../plugin/claude/agent-inject/scripts/session-start-rules.js",
    import.meta.url,
  ),
)

function sessionStart(questions = "", foreground = "", confirmation = "") {
  return execFileSync("node", [script], {
    input: "{}",
    encoding: "utf8",
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ENABLE_QUESTION_RULES: questions,
      CLAUDE_PLUGIN_CONFIRM_COMPLETION: confirmation,
      CLAUDE_PLUGIN_ENABLE_NO_BACKGROUND_AGENTS_RULE: foreground,
    },
  })
}

function subagentStart(enabled: string, input: string) {
  const marker = fileURLToPath(
    new URL(
      "../plugin/claude/agent-inject/scripts/subagent-start-marker.js",
      import.meta.url,
    ),
  )
  return execFileSync("node", [marker], {
    input,
    encoding: "utf8",
    env: { ...process.env, COPILOT_API_LEGACY_SUBAGENT_MARKER: enabled },
  })
}

describe("agent-inject Claude plugin", () => {
  test("does no per-prompt work and sends no default reminders", () => {
    expect(hooks).not.toHaveProperty("UserPromptSubmit")
    expect(hooks.SessionStart[0].hooks[0].command).toContain(
      "session-start-rules.js",
    )
    expect(hooks.SubagentStart[0].hooks[0].command).toContain(
      "subagent-start-marker.js",
    )
    expect(sessionStart()).toBe("")
    expect(sessionStart("false", "0")).toBe("")
  })

  test("enables question and foreground rules independently or together", () => {
    const questions = sessionStart("yes")
    expect(questions).toContain("AskUserQuestion")
    expect(questions).not.toContain("confirm completion")
    expect(sessionStart("", "", "1")).toContain("confirm completion")
    expect(questions).not.toContain("run_in_background")
    const foreground = sessionStart("", "ON")
    expect(foreground).toContain("run_in_background")
    expect(foreground).not.toContain("AskUserQuestion")
    const { hookSpecificOutput } = JSON.parse(sessionStart("1", "true")) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string }
    }
    expect(hookSpecificOutput.hookEventName).toBe("SessionStart")
    expect(hookSpecificOutput.additionalContext).toContain("AskUserQuestion")
    expect(hookSpecificOutput.additionalContext).toContain("run_in_background")
  })

  test("only sends a valid legacy marker on explicit opt-in", () => {
    const ids = { session_id: "root", agent_id: "child", agent_type: "worker" }
    const input = JSON.stringify({ ...ids, extra: "private" })
    expect(subagentStart("", input)).toBe("")
    expect(subagentStart("1", "invalid")).toBe("")
    expect(subagentStart("1", "{}")).toBe("")
    expect(JSON.parse(subagentStart("1", input))).toEqual({
      hookSpecificOutput: {
        hookEventName: "SubagentStart",
        additionalContext: `__SUBAGENT_MARKER__${JSON.stringify(ids)}`,
      },
    })
  })
})
