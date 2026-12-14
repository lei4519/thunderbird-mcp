const extensionId = require('../../extension/manifest.json').browser_specific_settings.gecko.id;

function slimConnection(fields) {
  return { extensionId, pid: process.pid, ...fields };
}

// Requiring the CLI starts it even under a desktop bootstrap. Keep the opt-out
// local to this import so child-process CLI tests retain their normal behavior.
const previous = process.env.THUNDERBIRD_MCP_NO_AUTOSTART;
process.env.THUNDERBIRD_MCP_NO_AUTOSTART = '1';
try {
  module.exports = { ...require('../../mcp-bridge.cjs'), slimConnection };
} finally {
  if (previous === undefined) delete process.env.THUNDERBIRD_MCP_NO_AUTOSTART;
  else process.env.THUNDERBIRD_MCP_NO_AUTOSTART = previous;
}
