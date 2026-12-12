---
name: copilot-api-videogen
description: Submit, resume or download xAI video jobs when the user selects copilot-api, its video CLI, or its /v1/videos gateway routes.
---

# Copilot API Video

The gateway needs an enabled xAI provider. The CLI sends `xai/grok-imagine-video-1.5` by default. Only top-level `POST /v1/videos/generations` and `GET /v1/videos/{request_id}` are supported.

Set the absolute script path from the directory containing this skill's `SKILL.md`.

```bash
export VIDEO_GEN="$PWD/scripts/video_gen.mjs"
```

Use Node.js 20+ or Bun. Preview with `--dry-run` before sending complex or paid requests. Omit it to run. Verify `COPILOT_API_BASE_URL` (default `http://localhost:4141`) before sending data. For protected or non-loopback gateways, set `GITHUB_COPILOT_API_KEY` locally. Never request the key in chat, log it or pass it on the command line.

```bash
node "$VIDEO_GEN" generate --prompt "A paper boat on a misty lake" --duration 5 --resolution 720p --dry-run
```

- Use `--prompt` for text, `--image` for a first frame and `--last-frame` for a pinned end. Omit aspect ratio to keep input framing. Up to 14 repeatable `--ref-image` inputs use `<IMAGE_0>` onward. A first frame takes index 0 if present.
- Check duration (1-15 seconds), aspect ratio, resolution, audio (`--audio` / `--no-audio`) and cost before submitting. Prefer short 720p drafts. References support up to 720p.
- `generate` submits, polls and downloads. `submit` returns immediately. Preserve the printed `request_id` and use the **same gateway key** for `status` or `wait --request-id <id>`. Resume interrupted jobs instead of paying for duplicate submissions.
- Treat `video.respect_moderation === false` as failure. Download temporary URLs promptly without forwarding gateway credentials. `generate` and `wait` download unless `--no-download` is set.
- Keep the unique temporary MP4 unless a destination is requested (`--out`). Use `--force` only for an authorized overwrite. Report the saved path, request ID and known duration/resolution. Include the full prompt only on request.

See [CLI examples](references/cli.md) for submission and recovery, [video API](references/video-api.md) for status, ownership and limits, or [prompting](references/prompting.md) for motion and audio cues.
