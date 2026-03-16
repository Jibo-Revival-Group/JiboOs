"use strict";
// Small API helpers to attach convenience methods to a Be instance.

exports.attach = function (beInstance) {
    if (!beInstance) return;

    // preserve existing showMenu if present
    if (!beInstance.showMenu && beInstance.menuManager && typeof beInstance.menuManager.showMenu === 'function') {
        beInstance.showMenu = function (menuPath, cb) {
            return beInstance.menuManager.showMenu(menuPath, cb);
        };
    }

    // expose showMenuFromSkills if available
    if (!beInstance.showMenuFromSkills && beInstance.menuManager && typeof beInstance.menuManager.showMenuFromSkills === 'function') {
        beInstance.showMenuFromSkills = function (rootPath, cb) {
            return beInstance.menuManager.showMenuFromSkills(rootPath, cb);
        };
    }

    // expose on global jibo if available
    try {
        if (typeof jibo !== 'undefined' && !jibo.showMenu && beInstance.showMenu) {
            jibo.showMenu = beInstance.showMenu.bind(beInstance);
        }
        if (typeof jibo !== 'undefined' && !jibo.showMenuFromSkills && beInstance.showMenuFromSkills) {
            jibo.showMenuFromSkills = beInstance.showMenuFromSkills.bind(beInstance);
        }
    }
    catch (e) { /* ignore */ }
};
