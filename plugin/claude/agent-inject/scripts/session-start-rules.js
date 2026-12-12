function isTruthy(value) {
  return /^(1|true|yes|on)$/i.test(value ?? "");
}

process.stdin.resume();

const rules = [];

if (isTruthy(process.env.CLAUDE_PLUGIN_ENABLE_QUESTION_RULES)) {
  rules.push("- Use AskUserQuestion for user questions when available.");
}

if (isTruthy(process.env.CLAUDE_PLUGIN_CONFIRM_COMPLETION)) {
  rules.push(
    "- Use AskUserQuestion to confirm completion. After addressing feedback, request confirmation again.",
  );
}

if (isTruthy(process.env.CLAUDE_PLUGIN_ENABLE_NO_BACKGROUND_AGENTS_RULE)) {
  rules.push(
    "- Always run the Agent tool in the foreground. Never set `run_in_background: true`.",
  );
}

if (rules.length) {
  const hookSpecificOutput = {
    hookEventName: "SessionStart",
    additionalContext: rules.join("\n"),
  };
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput })}\n`);
}
