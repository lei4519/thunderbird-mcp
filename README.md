# Thunderbird MCP Slim

Slim lets an MCP client read selected Thunderbird mail and mark messages read or unread. It starts with **no mail accounts selected**. Calendar and address book access each require a separate opt-in, even if you select every mail account.

This fork of [Thunderbird MCP 0.11.0](https://github.com/TKasperczyk/thunderbird-mcp/tree/7aa2573) keeps the upstream version number and XPI filename. Check the add-on name and ID, not just the version. Slim has its own preferences, connection file, and add-on ID. It does not replace or disable an upstream installation.

## What changed and why

The extension enforces these limits when it receives a tool call. A client cannot restore removed operations by changing its tool list.

| Area | What remains | Why Slim removes the rest |
| --- | --- | --- |
| Mail | Search, read, display, refresh, and mark read or unread | Upstream `updateMessage` can also move, copy across accounts, trash, flag, and tag messages. Slim rejects those arguments and removes deletion and bulk emptying tools. |
| Outgoing mail | None | Compose, preflight, send, reply, forward, drafts, and Send Later could prepare or deliver mail on your behalf. |
| Rules and folders | List filters, folders, and saved searches | A rule can delete or forward future mail. Slim cannot create, edit, delete, reorder, or apply filters. It cannot change folders or saved searches, or rebuild folder indexes. |
| Contacts, events, and tasks | Optional reads and calendar refresh | Writes can change shared records or send invitations. |
| Files | Search attachment metadata and read content inline | Slim removes path-based attachments, `saveAttachments`, bridge `saveMessage`, and the export root. A client can still copy returned data, including MIME attachments. |
| Connection and updates | Loopback HTTP with a session token, local or SSH stdio bridge, manual installs | No all-interface listener, remote host override, persistent token, or upstream update feed. This limits network exposure and prevents an automatic switch back to upstream code. |

## Install on macOS with Thunderbird 162

Thunderbird 162 on macOS is a target, **not a verified combination**. Slim uses privileged Experiment APIs. Your Thunderbird channel or organization policy may block them or unsigned add-ons. Do not weaken those protections. Start with a test profile and non-sensitive mail.

1. On the Mac, install Node.js for the bridge. Use a supported Node.js release, such as Node.js 24. No npm install is needed.
2. Get the [Slim fork](https://github.com/lei4519/thunderbird-mcp) at the reviewed commit. Use the bridge and XPI from that same checkout.

   ```sh
   git clone https://github.com/lei4519/thunderbird-mcp.git "$HOME/thunderbird-mcp"
   cd "$HOME/thunderbird-mcp"
   git rev-parse HEAD
   shasum -a 256 dist/thunderbird-mcp.xpi
   unzip -p dist/thunderbird-mcp.xpi manifest.json
   ```

3. Compare the commit and SHA-256 with a trusted build record. Stop on a mismatch. Check for `Thunderbird MCP Slim`, ID `thunderbird-mcp-slim@lei4519.github.io`, and no `update_url`.
4. In Thunderbird, open **Tools > Add-ons and Themes**. Disable any upstream copy. In the gear menu, choose **Install Add-on From File** and select `dist/thunderbird-mcp.xpi`.
5. Restart Thunderbird. Open **Thunderbird MCP Slim > Options**. Check that the server is running. Leave all accounts unchecked for the first connection check.

## Run the bridge over SSH

The bridge runs **on the Mac**, as the same user running Thunderbird. SSH carries MCP requests and replies over standard input and output. The HTTP port and token stay on the Mac. Do not forward a port or copy `connection.json` to the client.

1. On the client machine, verify the SSH host key for your `mac` alias. Confirm that noninteractive SSH can run Node.js. Use the absolute Node.js path on the Mac in place of `/opt/homebrew/bin/node` below.

   ```sh
   ssh -T -o BatchMode=yes mac '/opt/homebrew/bin/node --version'
   ```

2. Add this server to your MCP client configuration. Keep shell startup messages off standard output. For a client on the Mac, run Node.js directly with the absolute path to `mcp-bridge.cjs`.

   ```json
   {
     "mcpServers": {
       "thunderbird-mcp-slim": {
         "command": "ssh",
         "args": ["-T", "-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "mac", "/opt/homebrew/bin/node \"$HOME/thunderbird-mcp/mcp-bridge.cjs\""]
       }
     }
   }
   ```

3. Connect the client. Run `tools/list` and call `listAccounts`. A successful `initialize` alone does not test Thunderbird. No account should be accessible yet. If discovery fails, check **Server Status** and the Mac user. See [connection security](SECURITY.md#connection-and-credentials).

## Grant and verify access

1. In **Account Access**, select one test account and save. Check `listAccounts` again. Verify that `listFolders` exposes only authorized mail and that a lookup in another account fails.
2. Under **Tool Access**, disable tools you do not need and save. For read-only use, disable `updateMessage`. Check that a disabled tool disappears from `tools/list` and that a direct call fails.
3. Leave encrypted message access off unless the client and its model provider may receive decrypted data. Under **Privacy**, **Allow all calendars** and **Allow all address books** each grant access across the profile. Check that calendar and contact calls fail before granting access.
4. If you need read-state changes, test on a disposable message. Use its folder URI and Message-ID, then confirm the change in Thunderbird. Restore the original state. Check that adding `trash: true` fails without changing the message.

## Tool reference

Use `tools/list` for the current schemas. Tool availability does not grant access to data.

| Purpose | Tools |
| --- | --- |
| Access and folders | `getAccountAccess`, `listAccounts`, `listFolders`, `listVirtualFolders`, `listFilters`, `refreshFolder` |
| Search | `searchMessages`, `searchByThread`, `getRecentMessages`, `searchAttachments` |
| Read and display | `getMessage`, `getMessages`, `getMessageHeaders`, `batchGetMessageHeaders`, `getUnsubscribeInfo`, `displayMessage` |
| Contacts | `searchContacts`, `getContact` |
| Calendars | `listCalendars`, `listCategories`, `listEvents`, `listTasks`, `refreshCalendar` |
| Mark read or unread | `updateMessage` |

`updateMessage` requires `folderPath`, a JSON boolean `read`, and exactly one of `messageId` or `messageIds`. Use IDs and folder URIs from search results. A batch targets a single folder and accepts 1–200 message IDs. Examples of tool arguments:

```json
{"folderPath":"imap://example/INBOX","messageId":"one@example.org","read":true}
```

```json
{"folderPath":"imap://example/INBOX","messageIds":["one@example.org","two@example.org"],"read":false}
```

`getMessage` can return supported inline images with `includeInlineImages: true` or the MIME source with `rawSource: true`. Treat both as sensitive, untrusted input. Refreshes can contact providers. Displaying mail can mark it read under Thunderbird's own settings. Slim does not disable existing Thunderbird filters.

## Maintenance and license

There are no automatic Slim updates. See [how to review and apply upstream security fixes](CONTRIBUTING.md#apply-upstream-security-fixes) and [security risks and reporting](SECURITY.md).

[MIT license](LICENSE), copyright Tomasz Kasperczyk. Mozilla's bundled `extension/httpd.sys.mjs` retains its [MPL 2.0](https://mozilla.org/MPL/2.0/) notice.
