# Maintain Thunderbird MCP Slim

Keep changes focused on reading data and marking messages read or unread. Check access in the extension, even when the bridge or Options page also checks it. Test both allowed and refused calls. Do not rely on a hidden tool or a client-provided schema for authorization.

## Apply upstream security fixes

Slim starts at [upstream 0.11.0, commit `7aa2573`](https://github.com/TKasperczyk/thunderbird-mcp/commit/7aa2573). Monitor [upstream advisories](https://github.com/TKasperczyk/thunderbird-mcp/security/advisories) and changes to the bridge, Experiment API, and bundled HTTP server. There is no automatic security update feed.

1. Start a review branch from the fork's current `main`. Add the upstream remote once, then fetch without importing release tags.

   ```sh
   git remote add upstream https://github.com/TKasperczyk/thunderbird-mcp.git
   git fetch --no-tags upstream main
   git log --oneline 7aa2573..upstream/main -- extension mcp-bridge.cjs scripts
   ```

2. Inspect the security fix, its prerequisites, and its regression tests with `git show <commit>`. Check whether the affected code still exists in Slim.
3. For a self-contained fix, use `git cherry-pick -x <commit>`. For a mixed change, port only the relevant code and tests. Record the upstream commit in your commit message. Do not merge upstream wholesale or copy its XPI.
4. Review the resulting diff. Preserve the Slim ID, preference and connection namespaces, loopback binding, session authentication, and missing update feed. Reject changes that restore removed operations, filesystem access, or implicit data grants.
5. Test, rebuild, and verify the archive as described below. Record the source commit and SHA-256. Install the reviewed XPI and matching bridge together. Repeat the [access checks](README.md#grant-and-verify-access) in a test profile before using real mail.

## Test and build

Use Node.js 24 for development. The bridge and tests need no runtime npm packages. On Linux, install `zip` and `unzip` for packaging tests. Use an isolated temporary directory so fixtures cannot overwrite a running Thunderbird's connection file.

```sh
TMPDIR="$(mktemp -d)" npm test
npm install --no-package-lock --ignore-scripts
npm run lint
```

Build from a clean checkout. Both builders package the contents of `extension/`, so remove untracked files there before building. Keep `package.json` and `extension/manifest.json` versions in sync. Run `node scripts/build-xpi.cjs` or `bash scripts/build.sh` with `zip`. Both produce `dist/thunderbird-mcp.xpi` and include the MIT notice.

## Verify the archive

Run these commands after a local build. The file comparison should show no differences. For another builder's XPI, check its generated `buildinfo.json` separately. Compare the final digest with the trusted build record for that exact artifact, not a fresh build with a different timestamp.

```sh
xpi=dist/thunderbird-mcp.xpi
unzip -t "$xpi"
unzip -p "$xpi" manifest.json
out="$(mktemp -d)"
unzip -q "$xpi" -d "$out"
cmp LICENSE "$out/LICENSE"
diff -ru -x LICENSE extension "$out"
shasum -a 256 "$xpi"
```

Confirm the add-on ID is `thunderbird-mcp-slim@lei4519.github.io` and `update_url` is absent. A successful build or Linux load check does not establish macOS or Thunderbird 162 compatibility. Report the exact version, channel, platform, and manual checks you ran. See [SECURITY.md](SECURITY.md) for private reporting.
