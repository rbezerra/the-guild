# Project Agent Guidelines (`the-guild`)

- **Avoid `--verbose` on `guild` CLI commands:** When running `node bin/guild.mjs ...` (or `guild ...`), do **not** pass `--verbose` unless the user explicitly asks for it. Full redacted logs are always written to `quests/.../logs/`, and omitting `--verbose` keeps tool output compact so it does not bloat the conversation context window.
