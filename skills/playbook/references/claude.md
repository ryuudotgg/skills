# Claude readers

From standalone Codex, Claude Code or OpenCode, follow [Role decisions](roles.md) and use the selected native tool or `renga arms launch <role>`. A Codex owner can use the Claude CLI without a Task tool.

For the CLI, report `provider: "claude"`, the exact model ID, `transport: "cli"`, `access: "read"`, `enforcement: "permissions"` and the supported effort levels. Report `checkout: true` only when you can supply the full scope inline. The CLI pins standard speed. When Claude fast mode is enabled, use a qualifying native tool or report the CLI unavailable. The CLI runs in a fresh empty directory. It reads the brief on stdin and has no file tools, skills or MCP servers.

The adapter builds this argument list for a high effort Opus review. It supplies a new session ID on each call.

```sh
claude -p --model claude-opus-5-5 --effort high --tools "" \
  --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --no-session-persistence --session-id "<run-id>" --safe-mode \
  --settings '{"disableAllHooks":true,"fastMode":false}' --output-format stream-json --verbose
```

A successful result must belong to that session, include a nonempty reply and identify the selected model in the assistant events. If the binary lacks a flag, sign-in fails or the model changes, report the failure. Never relax the restrictions or add a fallback model.
