// `browser` is declared as a global in eslint.config.mjs for the
// extension/ file group. Per-file /* global browser */ triggered
// no-redeclare.
"use strict";

const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const serverPort = document.getElementById("serverPort");
const connFile = document.getElementById("connFile");
const buildInfo = document.getElementById("buildInfo");
const accountList = document.getElementById("accountList");
const saveBtn = document.getElementById("saveBtn");
const saveStatus = document.getElementById("saveStatus");

const toolList = document.getElementById("toolList");
const saveToolsBtn = document.getElementById("saveToolsBtn");
const saveToolsStatus = document.getElementById("saveToolsStatus");

// BEGIN OPTIONS ACCESS STATE
let toolChoices = new Map();
const selectedAccountIds = new Set();
let currentTools = [];
let getMessagesLimitInput = null;
let getMessagesLimitStatus = null;
let currentAccountError = "";
let accountAccessChanged = false;
let currentToolError = "";
let currentToolNote = "";
let currentToolRevision = "";
let currentGetMessagesLimit = "";
let toolAccessChanged = false;
let toolSettingsChanged = false;

// CRUD labels for sub-group headers
const CRUD_LABELS = { read: "Read", update: "Mark read or unread" };

function validateGetMessagesLimitInput() {
  if (!getMessagesLimitInput) return undefined;
  const min = Number(getMessagesLimitInput.dataset.min || "1");
  const max = Number(getMessagesLimitInput.dataset.max || "20");
  const rawValue = getMessagesLimitInput.value.trim();
  const value = Number(rawValue);
  const valid = /^\d+$/.test(rawValue) && Number.isInteger(value) && value >= min && value <= max;
  if (!valid) {
    getMessagesLimitInput.setAttribute("aria-invalid", "true");
    if (getMessagesLimitStatus) {
      getMessagesLimitStatus.textContent = `Enter an integer from ${min} to ${max}.`;
    }
    return null;
  }
  getMessagesLimitInput.removeAttribute("aria-invalid");
  if (getMessagesLimitStatus) {
    getMessagesLimitStatus.textContent = "";
  }
  return value;
}
// END OPTIONS ACCESS STATE

// BEGIN OPTIONS SERVER STATUS
const retryServerBtn = document.getElementById("retryServerBtn");
const serverPortNotice = document.getElementById("serverPortNotice");
const DEFAULT_SERVER_PORT = 8765;

async function loadServerInfo() {
  serverPortNotice.hidden = true;
  serverPortNotice.textContent = "";
  try {
    const info = await browser.mcpServer.getServerInfo();
    retryServerBtn.hidden = info.running || !info.lastError;
    if (info.running) {
      statusDot.className = "status-dot running";
      statusText.textContent = "Running";
      serverPort.textContent = info.port || "--";
      connFile.textContent = info.connectionFile || "--";
      if (Number.isInteger(info.port) && info.port > 0 && info.port !== DEFAULT_SERVER_PORT) {
        serverPortNotice.textContent = `The server is using port ${info.port} instead of ${DEFAULT_SERVER_PORT}. Direct HTTP clients must use the current port from connection.json. The stdio bridge discovers it automatically.`;
        serverPortNotice.hidden = false;
      }
    } else {
      statusDot.className = "status-dot stopped";
      statusText.textContent = info.lastError ? "Failed to start: " + info.lastError : "Not running";
      serverPort.textContent = "--";
      connFile.textContent = "--";
    }
    if (info.buildVersion) {
      // Parse git describe: "v0.2.0-7-g1461f1a+dirty" → tag, commits, hash, dirty
      const m = info.buildVersion.match(/^(v[\d.]+)(?:-(\d+)-g([0-9a-f]+))?(\+dirty)?$/);
      let display;
      if (m) {
        const [, tag, commits, hash, dirty] = m;
        display = tag;
        if (commits && commits !== "0") display += ` +${commits}`;
        display += ` (${hash || tag})`;
        if (dirty) {
          display += " +dirty";
          if (info.buildDate) {
            display += " " + info.buildDate.replace("T", " ").replace(/\.\d+Z$/, " UTC");
          }
        }
      } else {
        display = info.buildVersion;
      }
      buildInfo.textContent = display;
    } else {
      buildInfo.textContent = "--";
    }
  } catch (e) {
    statusDot.className = "status-dot stopped";
    statusText.textContent = "Error: " + e.message;
    serverPort.textContent = "--";
    connFile.textContent = "--";
  }
}

retryServerBtn.addEventListener("click", async () => {
  retryServerBtn.disabled = true;
  statusText.textContent = "Starting...";
  try {
    await browser.mcpServer.start();
    await loadServerInfo();
  } catch (e) {
    statusDot.className = "status-dot stopped";
    statusText.textContent = "Failed to start: " + e.message;
  } finally {
    retryServerBtn.disabled = false;
  }
});
// END OPTIONS SERVER STATUS

// BEGIN OPTIONS ACCOUNT ACCESS
async function loadAccountAccess(message = "") {
  saveBtn.disabled = true;
  accountAccessChanged = false;
  try {
    const data = await browser.mcpServer.getAccountAccessConfig();
    const accounts = data.accounts || [];
    selectedAccountIds.clear();
    currentAccountError = data.mode === "error"
      ? (data.error || "Invalid account access configuration.") + " Access is blocked. Select allowed accounts and save to replace this setting."
      : "";
    saveStatus.textContent = currentAccountError || message;
    saveStatus.className = currentAccountError ? "save-status error" : "save-status";

    if (accounts.length === 0) {
      accountList.innerHTML = "<li>No accounts found.</li>";
      return;
    }

    accountList.innerHTML = "";
    for (const acct of accounts) {
      const li = document.createElement("li");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.id = "acct-" + acct.id;
      checkbox.value = acct.id;
      checkbox.checked = data.mode === "restricted" && acct.allowed === true;
      if (checkbox.checked) selectedAccountIds.add(acct.id);
      checkbox.addEventListener("change", onAccountChange);

      const label = document.createElement("label");
      label.htmlFor = checkbox.id;
      label.textContent = acct.name;

      const typeSpan = document.createElement("span");
      typeSpan.className = "account-type";
      typeSpan.textContent = acct.type;
      label.appendChild(typeSpan);

      li.appendChild(checkbox);
      li.appendChild(label);
      accountList.appendChild(li);
    }
  } catch (e) {
    accountList.innerHTML = "";
    const li = document.createElement("li");
    li.textContent = "Error loading accounts: " + e.message;
    accountList.appendChild(li);
  }
}

function onAccountChange() {
  const checkboxes = accountList.querySelectorAll('input[type="checkbox"]');
  accountAccessChanged = Array.from(checkboxes).some(cb => cb.checked !== selectedAccountIds.has(cb.value));
  saveBtn.disabled = !accountAccessChanged;
  saveStatus.textContent = currentAccountError;
  saveStatus.className = currentAccountError ? "save-status error" : "save-status";
}

saveBtn.addEventListener("click", async () => {
  if (!accountAccessChanged) return;
  saveBtn.disabled = true;
  saveStatus.textContent = "";
  saveStatus.className = "save-status";

  const checkboxes = accountList.querySelectorAll('input[type="checkbox"]');
  const allowedIds = [];
  for (const cb of checkboxes) {
    if (cb.checked) allowedIds.push(cb.value);
  }

  try {
    const result = await browser.mcpServer.setAccountAccess(allowedIds);
    if (result.error) {
      saveStatus.textContent = result.error;
      saveStatus.className = "save-status error";
    } else {
      await loadAccountAccess("Saved.");
    }
  } catch (e) {
    saveStatus.textContent = "Error: " + e.message;
    saveStatus.className = "save-status error";
  }
  saveBtn.disabled = !accountAccessChanged;
});
// END OPTIONS ACCOUNT ACCESS

// BEGIN OPTIONS TOOL ACCESS
async function loadToolAccess() {
  saveToolsBtn.disabled = true;
  toolAccessChanged = false;
  toolSettingsChanged = false;
  try {
    const data = await browser.mcpServer.getToolAccessConfig();
    currentToolRevision = data.revision;
    currentTools = data.tools || [];
    toolChoices = new Map(currentTools.map(tool => [tool.name, tool.enabled]));
    const groupLabels = data.groups || {};
    currentToolError = data.mode === "error"
      ? (data.error || "Invalid tool access configuration.") + " Optional tools are blocked. Change tool access and save to replace this setting."
      : "";
    currentToolNote = data.note || "";
    saveToolsStatus.textContent = currentToolError || currentToolNote;
    saveToolsStatus.className = currentToolError ? "save-status error" : "save-status";

    if (currentTools.length === 0) {
      toolList.innerHTML = "<li>No tools found.</li>";
      return;
    }

    toolList.innerHTML = "";
    getMessagesLimitInput = null;
    getMessagesLimitStatus = null;

    // Tools arrive pre-sorted by group then CRUD order from the server.
    // Build grouped structure from tool metadata.
    let currentGroup = null;
    let currentCrud = null;

    for (const tool of currentTools) {
      const group = tool.group || "other";
      const crud = tool.crud || "other";

      // New group header
      if (group !== currentGroup) {
        currentGroup = group;
        currentCrud = null;
        const header = document.createElement("li");
        header.className = "tool-group-header";
        header.textContent = groupLabels[group] || group.charAt(0).toUpperCase() + group.slice(1);
        toolList.appendChild(header);
      }

      // New CRUD sub-header within group
      if (crud !== currentCrud) {
        currentCrud = crud;
        const subHeader = document.createElement("li");
        subHeader.className = "tool-crud-header";
        subHeader.textContent = CRUD_LABELS[crud] || crud.charAt(0).toUpperCase() + crud.slice(1);
        toolList.appendChild(subHeader);
      }

      const li = document.createElement("li");
      if (tool.name === "getMessages") {
        li.className = "tool-with-option";
      }
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.id = "tool-" + tool.name;
      checkbox.value = tool.name;
      checkbox.checked = tool.enabled;
      if (tool.undisableable) {
        checkbox.disabled = true;
      }
      checkbox.addEventListener("change", () => {
        if (checkbox.disabled) return;
        toolChoices.set(tool.name, checkbox.checked);
        if (tool.name === "getMessages" && getMessagesLimitInput) {
          getMessagesLimitInput.disabled = !checkbox.checked;
          if (checkbox.checked) {
            validateGetMessagesLimitInput();
          } else {
            getMessagesLimitInput.removeAttribute("aria-invalid");
            if (getMessagesLimitStatus) getMessagesLimitStatus.textContent = "";
          }
        }
        onToolChange();
      });

      const label = document.createElement("label");
      label.htmlFor = checkbox.id;
      label.textContent = tool.name;
      if (tool.undisableable) {
        const lockSpan = document.createElement("span");
        lockSpan.className = "account-type";
        lockSpan.textContent = "required";
        label.appendChild(lockSpan);
      }

      li.appendChild(checkbox);
      li.appendChild(label);
      if (tool.name === "getMessages") {
        const option = document.createElement("div");
        option.className = "tool-option";

        const limitLabel = document.createElement("label");
        limitLabel.htmlFor = "getMessagesLimit";
        limitLabel.textContent = "Max messages per call";

        getMessagesLimitInput = document.createElement("input");
        getMessagesLimitInput.type = "text";
        getMessagesLimitInput.inputMode = "numeric";
        getMessagesLimitInput.id = "getMessagesLimit";
        getMessagesLimitInput.dataset.min = String(tool.getMessagesLimitMin || data.getMessagesLimitMin || 1);
        getMessagesLimitInput.dataset.max = String(tool.getMessagesLimitMax || data.getMessagesLimitMax || 20);
        getMessagesLimitInput.value = String(tool.getMessagesLimit || data.getMessagesLimit || 10);
        currentGetMessagesLimit = getMessagesLimitInput.value;
        getMessagesLimitInput.disabled = !checkbox.checked;
        getMessagesLimitInput.addEventListener("input", () => {
          validateGetMessagesLimitInput();
          onToolChange();
        });

        const rangeNote = document.createElement("span");
        rangeNote.className = "range-note";
        rangeNote.textContent = `1-${getMessagesLimitInput.dataset.max}`;

        getMessagesLimitStatus = document.createElement("div");
        getMessagesLimitStatus.className = "tool-limit-error";

        option.appendChild(limitLabel);
        option.appendChild(getMessagesLimitInput);
        option.appendChild(rangeNote);
        li.appendChild(option);
        li.appendChild(getMessagesLimitStatus);
      }
      toolList.appendChild(li);
    }
  } catch (e) {
    toolList.innerHTML = "";
    const li = document.createElement("li");
    li.textContent = "Error loading tools: " + e.message;
    toolList.appendChild(li);
  }
}

function getConfiguredDisabledTools() {
  return currentTools.filter(tool => !tool.undisableable && !toolChoices.get(tool.name)).map(tool => tool.name);
}

function onToolChange() {
  toolAccessChanged = currentTools.some(tool => !tool.undisableable && toolChoices.get(tool.name) !== tool.enabled);
  const limitChanged = getMessagesLimitInput && getMessagesLimitInput.value !== currentGetMessagesLimit;
  toolSettingsChanged = toolAccessChanged || (!currentToolError && !!limitChanged);
  saveToolsBtn.disabled = !toolSettingsChanged;
  saveToolsStatus.textContent = currentToolError || currentToolNote;
  saveToolsStatus.className = currentToolError ? "save-status error" : "save-status";
}

saveToolsBtn.addEventListener("click", async () => {
  if (!toolSettingsChanged || (currentToolError && !toolAccessChanged)) return;
  saveToolsBtn.disabled = true;
  saveToolsStatus.textContent = "";
  saveToolsStatus.className = "save-status";

  const disabled = getConfiguredDisabledTools();
  let getMessagesLimit;
  if (getMessagesLimitInput) {
    getMessagesLimit = validateGetMessagesLimitInput();
    if (getMessagesLimit === null) {
      saveToolsStatus.textContent = "Fix the highlighted getMessages limit before saving.";
      saveToolsStatus.className = "save-status error";
      saveToolsBtn.disabled = false;
      return;
    }
  }

  try {
    const result = await browser.mcpServer.setToolAccess(disabled, getMessagesLimit, currentToolRevision);
    if (result.error) {
      saveToolsStatus.textContent = result.error;
      saveToolsStatus.className = "save-status error";
    } else {
      saveToolsStatus.textContent = "Saved.";
      await loadToolAccess();
    }
  } catch (e) {
    saveToolsStatus.textContent = "Error: " + e.message;
    saveToolsStatus.className = "save-status error";
  }
  saveToolsBtn.disabled = !toolSettingsChanged;
});
// END OPTIONS TOOL ACCESS

// BEGIN OPTIONS PRIVACY SETTINGS
const allowEncryptedMessagesCheckbox = document.getElementById("allowEncryptedMessages");
const allowAllCalendarsCheckbox = document.getElementById("allowAllCalendars");
const allowAllAddressBooksCheckbox = document.getElementById("allowAllAddressBooks");
const savePrivacyBtn = document.getElementById("savePrivacyBtn");
const savePrivacyStatus = document.getElementById("savePrivacyStatus");

async function loadPrivacySettings() {
  try {
    const settings = await browser.mcpServer.getPrivacySettings();
    if (settings.error) throw new Error(settings.error);
    allowEncryptedMessagesCheckbox.checked = settings.allowEncryptedMessages === true;
    allowAllCalendarsCheckbox.checked = settings.allowAllCalendars === true;
    allowAllAddressBooksCheckbox.checked = settings.allowAllAddressBooks === true;
    savePrivacyBtn.disabled = false;
    savePrivacyStatus.textContent = "";
    savePrivacyStatus.className = "save-status";
  } catch (e) {
    savePrivacyStatus.textContent = "Error loading settings: " + e.message;
    savePrivacyStatus.className = "save-status error";
  }
}

savePrivacyBtn.addEventListener("click", async () => {
  savePrivacyBtn.disabled = true;
  savePrivacyStatus.textContent = "Saving...";
  savePrivacyStatus.className = "save-status";
  try {
    const result = await browser.mcpServer.setPrivacySettings(
      allowEncryptedMessagesCheckbox.checked,
      allowAllCalendarsCheckbox.checked,
      allowAllAddressBooksCheckbox.checked
    );
    if (result.error) {
      savePrivacyStatus.textContent = result.error;
      savePrivacyStatus.className = "save-status error";
    } else {
      savePrivacyStatus.textContent = "Saved.";
    }
  } catch (e) {
    savePrivacyStatus.textContent = "Error: " + e.message;
    savePrivacyStatus.className = "save-status error";
  }
  savePrivacyBtn.disabled = false;
});
// END OPTIONS PRIVACY SETTINGS

loadServerInfo();
loadAccountAccess();
loadToolAccess();
loadPrivacySettings();
