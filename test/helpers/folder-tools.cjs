"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { makeCi } = require("./search-terms.cjs");
const { loadToolSchema } = require("./tool-schema.cjs");

const source = fs.readFileSync(path.resolve(__dirname, "../../extension/mcp_server/api.js"), "utf8");

function snippet(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `Missing api.js marker: ${startMarker}`);
  assert.ok(end > start, `Missing api.js marker: ${endMarker}`);
  return source.slice(start, end);
}

function readFunction(name) {
  const match = source.match(new RegExp(`^([ \\t]*)function ${name}\\([\\s\\S]*?^\\1}`, "m"));
  assert.ok(match, `Missing api.js function: ${name}`);
  return match[0];
}

function loadFolderTools({ accounts, folders, isAccountAllowed = () => true, virtualFolderHelper }) {
  const runtime = vm.createContext({
    console,
    Ci: makeCi(),
    buildTools: loadToolSchema().buildTools,
    ChromeUtils: { importESModule: () => ({ VirtualFolderHelper: virtualFolderHelper }) },
    isAccountAllowed,
    MailServices: {
      accounts: {
        accounts,
        allFolders: folders,
        getAccount: key => accounts.find(account => account.key === key) || null,
        findAccountForServer: server => accounts.find(account => account.incomingServer === server),
      },
      folderLookup: { getFolderForURL: uri => folders.find(folder => folder.URI === uri) },
    },
  });
  vm.runInContext([
    snippet("// BEGIN FILTER SEARCH TERM HELPERS", "// END FILTER SEARCH TERM HELPERS"),
    ...["isFolderAccessible", "getAccessibleFolder", "getAccessibleAccounts", "toColumnarTable",
      "listAccounts", "listFolders"].map(readFunction),
    snippet("// BEGIN VIRTUAL FOLDER (SAVED SEARCH) HELPERS", "// END VIRTUAL FOLDER (SAVED SEARCH) HELPERS"),
    snippet("// BEGIN MCP TEXT SANITIZATION", "// END MCP TEXT SANITIZATION"),
    snippet("// BEGIN TOOL DISPATCH", "// END TOOL DISPATCH"),
  ].join("\n"), runtime);
  return runtime;
}

module.exports = { loadFolderTools };
