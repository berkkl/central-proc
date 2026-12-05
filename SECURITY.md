# Security Policy

## Local-First Trust Model

Central Proc runs locally on your machine and reads local AI coding CLI session transcripts to display activity, token usage, and delegation graphs.

- **No telemetry or cloud relay:** All data stays on your machine.
- **No credential reads:** Central Proc never reads `auth.json`, `.credentials.json`, or secret directories.
- **Loopback by default:** The HTTP server binds to `127.0.0.1` and rejects cross-site origins and DNS-rebinding `Host` headers.
- **Untrusted repositories:** Project-level `.central-proc.json` files can customize display and routing fields (`displayName`, `role`, `color`, `defaultModel`, `enabled`, `isOrchestrator`) for globally configured friends. Custom `cli` settings, `quotaCommand` hooks, and `extraArgs` are read exclusively from your global `~/.central-proc/friends.json`.
- **Friends management:** Changes to global friend settings require the same Host, Origin, JSON content type, and configured Bearer token checks as order dispatch. Give dashboard API access only to people you trust to configure and launch local executables.
- **Remote access:** If you bind to a non-loopback interface (`--host 0.0.0.0`), always set `CPROC_TOKEN` in the environment and place the server behind an encrypted network (such as Tailscale) or an HTTPS reverse proxy.

## Reporting a Vulnerability

Please open a private security advisory on GitHub rather than filing a public issue for security vulnerabilities.
