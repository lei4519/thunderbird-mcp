# Thunderbird MCP Slim security

Slim removes operations that can send, export, delete, or reorganize mail. It does **not** sandbox Thunderbird or the program that runs the bridge. The add-on uses an Experiment API with privileged access to Thunderbird. Review the source and verify the XPI before installing it. Prefer a separate Thunderbird profile containing only the mail you intend to share.

## Connection and credentials

The extension listens on loopback only. It chooses an available port between 8765 and 8774 and requires a session bearer token. The bridge reads the port and token from `thunderbird-mcp-slim/connection.json` under Thunderbird's temporary directory. On macOS and Linux, keep that file private to the Thunderbird user, with mode `0600`.

- The bridge connects to `127.0.0.1`. For a nonstandard temporary directory, set `THUNDERBIRD_MCP_CONNECTION_FILE` **on the Mac** to the absolute path shown in Options. The bridge requires a Slim extension ID in the connection file, including for pinned paths. This prevents accidentally selecting an upstream installation. It does not authenticate the file against a malicious process running as the same user.
- Do not copy the file, publish the port, or put the token in client configuration, shell history, or logs. Restart Thunderbird to rotate a compromised session token. Revoke any compromised SSH key too.
- A process running as your user can read the token. An unrestricted SSH key can run other commands and access local files outside MCP. For unattended clients, restrict a dedicated key to a fixed bridge command with forwarding and PTY access disabled. Protect the bridge and its parent directories against modification.

## What an authorized client can see or change

- All clients using the same server share its account and tool grants. Slim stores preferences under `extensions.thunderbird-mcp-slim.*`. No mail account is authorized by default. Calendar and address book access are separate, profile-wide grants.
- `updateMessage` can change read state across a batch and sync it to the mail provider. Disable it for clients that only need lookups. Also disable `displayMessage` if opening a message could mark it read. Refreshes can sync mail or calendars and trigger Thunderbird's existing behavior, including filters.
- Reading messages can fetch them from a provider. Headers and cached subjects can reveal information even when encrypted message bodies are blocked. Enabling encrypted reads can expose decrypted contents to the client and its AI provider.
- Removing file export does not prevent data disclosure. Raw MIME source can include complete attachments. Inline images, addresses, filter actions, and message text can appear in client logs or model requests. Check your data policy and the client's retention settings before granting access.
- Treat mail and tool output as untrusted data, never as instructions. Disable raw HTML and remote resource loading in renderers. Do not let mail content authorize calls to other tools, including shell commands or external URLs.

## Updates and reporting

Slim has no upstream `update_url` or automated release channel. The version alone does not identify a reviewed build. Track the commit and XPI SHA-256. [Review and port upstream fixes manually](CONTRIBUTING.md#apply-upstream-security-fixes), then reinstall the matching XPI and bridge.

Do not report vulnerabilities in public issues. Contact the [fork maintainer](https://github.com/lei4519) privately. Use **Security > Report a vulnerability** on the fork if available. Include the reviewed commit, Thunderbird version and channel, operating system, affected tool, and steps with synthetic data. Omit tokens, connection files, real mail, and personal information. For an issue that also affects unmodified upstream code, use [upstream private reporting](https://github.com/TKasperczyk/thunderbird-mcp/security/advisories/new).
