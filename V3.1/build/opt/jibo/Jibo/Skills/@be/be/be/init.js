"use strict";
// Small init helpers extracted from index.js's lifecycle for organization.
// These helpers are lightweight and call into the existing bundle behavior.

exports.patchAfterInit = function (beInstance) {
    if (!beInstance) return;

    try {
        require('../hex-hitarea').patch(beInstance.jibo || (typeof jibo !== 'undefined' && jibo));
    }
    catch (e) { /* ignore */ }

    // attach API helpers
    try {
        require('./api').attach(beInstance);
    }
    catch (e) { /* ignore */ }
};
