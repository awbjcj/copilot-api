async function readStdin() {
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }
  return input.trim();
}

if (process.env.COPILOT_API_LEGACY_SUBAGENT_MARKER === "1") {
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    input = null;
  }

  if (input?.session_id && input.agent_id) {
    const marker = JSON.stringify({
      session_id: input.session_id,
      agent_id: input.agent_id,
      agent_type: input.agent_type ?? null,
    });
    const hookSpecificOutput = {
      hookEventName: "SubagentStart",
      additionalContext: `__SUBAGENT_MARKER__${marker}`,
    };
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput })}\n`);
  }
} else {
  process.stdin.resume();
}
