"use strict";

// The Experiment loads this classic script into a dedicated scope.
this.ToolAccess = (() => {
  // Permanent inventory, not a default for unregistered names. Every later
  // tool needs one introduction entry, even if another tool already blocks it.
  const baselineRelease = "0.11.0";
  const legacyTools = Object.freeze([
    "listAccounts", "listFolders", "getAccountAccess", "searchMessages", "getMessage",
    "getMessages", "getMessageHeaders", "batchGetMessageHeaders", "searchByThread",
    "getUnsubscribeInfo", "searchAttachments", "getRecentMessages", "displayMessage",
    "refreshFolder", "updateMessage", "listVirtualFolders", "listFilters",
    "searchContacts", "getContact", "listCalendars", "refreshCalendar", "listEvents",
    "listCategories", "listTasks",
  ]);
  const introducedIn = Object.freeze({});
  const stateVersion = 1;
  function releaseParts(release) {
    if (typeof release !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(release)) {
      throw new Error("Invalid tool catalog release");
    }
    const parts = release.split(".").map(Number);
    if (!parts.every(Number.isSafeInteger)) throw new Error("Invalid tool catalog release");
    return parts;
  }

  function compareReleases(left, right) {
    const a = releaseParts(left);
    const b = releaseParts(right);
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return 0;
  }

  function parseState(raw) {
    const state = JSON.parse(raw);
    if (!state || Array.isArray(state) || typeof state !== "object" ||
        Object.keys(state).sort().join(",") !== "consideredRelease,consideredTools,customized,version" ||
        state.version !== stateVersion || typeof state.customized !== "boolean" ||
        !Array.isArray(state.consideredTools) ||
        !state.consideredTools.every(name => typeof name === "string" && name.length > 0 && name !== "__all__") ||
        new Set(state.consideredTools).size !== state.consideredTools.length ||
        !legacyTools.every(name => state.consideredTools.includes(name)) ||
        compareReleases(state.consideredRelease, baselineRelease) < 0 ||
        state.consideredTools.some(name => Object.hasOwn(introducedIn, name) &&
          compareReleases(introducedIn[name], state.consideredRelease) > 0)) {
      throw new Error("Invalid tool access tracking record");
    }
    return state;
  }

  function considerTools(disabled, previous, names) {
    const considered = new Set(previous?.consideredTools || legacyTools);
    const customized = !!previous?.customized || disabled.length > 0;
    let consideredRelease = previous?.consideredRelease || baselineRelease;
    const denied = new Set(disabled);
    for (const name of names) {
      if (!legacyTools.includes(name)) {
        if (!Object.hasOwn(introducedIn, name) || compareReleases(introducedIn[name], baselineRelease) <= 0) {
          throw new Error(`Missing introduction release for tool: ${name}`);
        }
        const release = introducedIn[name];
        if (compareReleases(release, consideredRelease) > 0) consideredRelease = release;
        if (customized && !considered.has(name)) denied.add(name);
      }
      considered.add(name);
    }
    return {
      disabled: [...denied],
      state: { version: stateVersion, customized, consideredRelease, consideredTools: [...considered] },
    };
  }

  function isEnabled(name, disabled, undisableable) {
    return undisableable.has(name) || (!disabled.includes("__all__") && !disabled.includes(name));
  }
  return Object.freeze({ isEnabled, legacyTools, introducedIn, compareReleases, parseState, considerTools });
})();
