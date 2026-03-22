"use strict";

// Dynamically load skills after BE startup.
// This avoids needing to rebuild the big BE bundle when adding new skills on disk.

const path = require("path");
const jibo = require("jibo");

let rlog = null;
try {
  rlog = require("./robot-logger");
} catch (e) {
  rlog = null;
}

function log(msg, data) {
  const line = "[DYN-SKILLS] " + msg;
  try {
    console.log(line, data || "");
  } catch (e) {}
  try {
    if (rlog && typeof rlog.raw === "function") rlog.raw(line + (data ? " " + JSON.stringify(data) : ""));
  } catch (e) {}
}

function normalizeSkillExport(SkillExport, id) {
  if (typeof SkillExport === "function") return SkillExport;
  if (SkillExport && typeof SkillExport.Skill === "function") return SkillExport.Skill;
  throw new Error("Error loading skill: " + id + ". Incorrect exports");
}

function attachLifecycleHooks(be, id, skill) {
  // Mirror the hooks the Be constructor normally installs.
  try {
    skill.on("exit", function () {
      be.exit.call(be, skill, ...arguments);
    });
    skill.on("redirect", function () {
      be.skillRedirect.call(be, skill, ...arguments);
    });
    skill.on("refresh", function () {
      be.skillRedirect.call(be, skill, skill.assetPack, ...arguments);
    });
  } catch (e) {
    log("failed to attach lifecycle hooks", { id: id, err: String(e && (e.stack || e.message || e)) });
  }

  const empty = (done) => {
    try {
      done();
    } catch (e) {}
  };

  try {
    if (!skill.postInit) skill.postInit = empty;
    if (!skill.preload) skill.preload = empty;
  } catch (e) {}
}

function tryLoadSkill(be, id) {
  if (!be || !be.skills) throw new Error("be.skills missing");
  if (!id || typeof id !== "string") return false;

  if (be.skills[id]) return true;

  // eslint-disable-next-line global-require, import/no-dynamic-require
  const SkillExport = require(id);
  const Skill = normalizeSkillExport(SkillExport, id);

  const rootPath = path.dirname(jibo.utils.PathUtils.resolve(id));
  const skill = new Skill({ assetPack: id, rootPath: rootPath });

  if (typeof be._validateSkill === "function" && !be._validateSkill(skill)) {
    throw new Error("not a valid BeSkill");
  }

  be.skills[id] = skill;
  attachLifecycleHooks(be, id, skill);

  log("loaded", { id: id });
  return true;
}

function collectSkillIdsFromMenuEntries(entries) {
  const ids = new Set();

  (entries || []).forEach(function (e) {
    if (!e) return;

    if (e.type === "skill" && e.skillId) ids.add(e.skillId);

    if (e.type === "submenu" && Array.isArray(e.children)) {
      e.children.forEach(function (c) {
        if (c && c.type === "skill" && c.skillId) ids.add(c.skillId);
      });
    }
  });

  return Array.from(ids);
}

function loadMissingSkillsFromMenuEntries(be, opts) {
  opts = opts || {};

  let menuEntries = null;
  try {
    // Note: this is the modular path (includes provider entries).
    menuEntries = require("../menu/menu-entries");
  } catch (e) {
    log("menu-entries module missing", { err: String(e && (e.stack || e.message || e)) });
    return { loaded: [], failed: [] };
  }

  let res;
  try {
    res = menuEntries.getMenuEntries({
      skillsRoot: opts.skillsRoot,
      providersDir: opts.providersDir,
      log: function () {
        try {
          log(Array.prototype.join.call(arguments, " "));
        } catch (e) {}
      }
    });
  } catch (e) {
    log("getMenuEntries failed", { err: String(e && (e.stack || e.message || e)) });
    return { loaded: [], failed: [] };
  }

  const ids = collectSkillIdsFromMenuEntries(res && res.entries);
  log("menu referenced skillIds", { count: ids.length });

  const loaded = [];
  const failed = [];

  ids.forEach(function (id) {
    try {
      // Only attempt ids that look like NPM packages (reduces noise).
      if (typeof id !== "string") return;
      if (id.indexOf("/") === -1) return;

      if (!be.skills[id]) {
        tryLoadSkill(be, id);
        loaded.push(id);
      }
    } catch (e) {
      failed.push({ id: id, err: String(e && (e.stack || e.message || e)) });
      log("load failed", { id: id, err: String(e && (e.message || e)) });
    }
  });

  return { loaded: loaded, failed: failed, providersDir: res && res.providersDir, skillsRoot: res && res.skillsRoot };
}

module.exports = {
  loadMissingSkillsFromMenuEntries: loadMissingSkillsFromMenuEntries
};
