---
name: copilot-api-imagegen
description: Generate or edit images when the user selects copilot-api, its image CLI, or its /v1/images gateway routes. Includes provider-specific edits, GIFs and JSONL batches.
---

# Copilot API Images

Use the bundled CLI for the selected gateway. For vector assets or code-rendered graphics, use the project's native tools instead.

Set the absolute script path from the directory containing this skill's `SKILL.md`.

```bash
export IMAGE_GEN="$PWD/scripts/image_gen.mjs"
```

Use Node.js 20+ or Bun. Preview with `--dry-run` before sending complex or paid requests. Omit it to run. Verify `COPILOT_API_BASE_URL` (default `http://localhost:4141`) before sending data. For protected or non-loopback gateways, set `GITHUB_COPILOT_API_KEY` locally. Never request the key in chat, log it or pass it on the command line.

```bash
node "$IMAGE_GEN" generate --prompt "A matte ceramic mug on warm stone" --size 1536x1024 --dry-run
```

- Use `generate` for text alone and `edit` with repeatable `--image` for originals or references. Describe each input's role in order and what must stay unchanged. Keep exact text verbatim. Inspect the artifact before reporting success.
- Use `--n 2..4` for variants of one prompt. For distinct prompts use `generate-batch --input <file.jsonl>`. Put temporary JSONL outside the repo and remove it afterward.
- Default `gpt-image-2` and omitted model (`--auto-model`) allow gateway routing. After mappings, the default order is Codex, GitHub Copilot, xAI. Pin with `--model provider/model` or `--provider` when needed. Don't infer the selected provider from a bare alias.
- For GIFs pin `codex/gpt-image-2` and set `--output-format gif`. For native transparency use `codex/gpt-image-1.5 --background transparent --output-format png`. Confirm before switching models unless the user explicitly requested native transparency or that model. xAI accepts up to five edit images and no mask or GIF.
- Keep the unique temporary outputs unless the user requests a workspace destination (`--out` or `--out-dir`). Default to non-destructive edits and use `--force` only for an authorized overwrite. Report the saved paths and known model/provider. Include full prompts only on request.

See [CLI examples](references/cli.md) for transports, masks, flags and batches, [image API](references/image-api.md) for routing and size limits, and [prompting](references/prompting.md) or [examples](references/sample-prompts.md) for composition and edit guidance.
