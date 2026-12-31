# Security Policy / 安全策略

## Security Architecture / 安全设计

`magpie-dubias` runs strictly as a local loopback service and enforces defense-in-depth boundaries by default:

- **Loopback-Only Binding**: The HTTP server binds strictly to `127.0.0.1` and enforces loopback `Host` header validation (DNS rebinding guard), `Origin` verification, and a 43-character cryptographic per-process page token (`X-Magpie-Dubias-Page`).
- **Strict CSP & Zero XSS Sinks**: Served HTML enforces `default-src 'none'`, disallows `unsafe-inline` / `unsafe-eval`, uses zero external CDNs, and constructs all DOM elements programmatically without `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval`.
- **Read-Only by Default**: Account management operations (enable / disable / block) are disabled unless the user explicitly configures a local-only `admin-key` file (`~/.config/magpie/magpie-dubias/admin-key`, with fallback to legacy `modeldial-detector/admin-key`) or `MAGPIE_DUBIAS_ADMIN_KEY` (legacy `MAGPIE_MODELDIAL_ADMIN_KEY` also supported).
- **External API Key Isolation**: Temporary external relay API keys live strictly in memory and are cleared when the scan finishes; they are never written to SQLite, logs, or exported reports. Opt-in saved keys are stored exclusively in a dedicated private file (`external-keys.json`, POSIX `0600`) separate from `history.sqlite`, masked in all API responses, and redacted from all Markdown/Text/JSON/CSV exports.
- **Safe CLI Execution**: Native Magpie account alias synchronization invokes the `magpie` binary via `execFile` argument arrays (zero shell interpolation) with strict argument and flag-injection validation.
- **Verified Bank Hot-Updates**: Upstream fingerprint bank updates are staged, SHA-256 and schema verified, and dry-run validated before atomic swap, with automatic rollback on failure.

## Reporting a Vulnerability / 漏洞报告

If you discover a security vulnerability, **please do not disclose secret exploits or sensitive credentials publicly**.

- Preferred: Open a private report via [GitHub Security Advisories](https://github.com/moxuanchen/magpie-dubias/security/advisories/new).
- Alternatively: Open an issue on [GitHub Issues](https://github.com/moxuanchen/magpie-dubias/issues) without including any private keys, tokens, or personal account identifiers.
