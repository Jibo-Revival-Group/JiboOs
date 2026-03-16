"use strict";
const jibo = require('jibo');

exports.postInit = function (err) {
    this.log.debug('postInit !!');
    if (err) {
        this.log.error(err);
        this.initDoneCallback(err);
        return;
    }
    this.log.debug('initting alalytics');
    // call analytics initializer (keeps logic in separate module)
    try {
        require('./analytics').initAnalyticsContext.call(this);
    }
    catch (e) {
        this.log.warn('init analytics failed', e);
    }
    this.log.info('Jibo is ready... awaiting launch command.');
    try {
        require('../hex-hitarea').patch(jibo);
    }
    catch (e) {
        this.log.warn('hex-hitarea patch failed', e);
    }
    
    // Apply dynamic skills patch to add custom skills from menuEntry.json files
    try {
        const mainMenuPatch = require('../menu/main-menu-patch');
        mainMenuPatch.applyPatch(this);
        mainMenuPatch.patchLoader(jibo);
        this.log.info('Dynamic skills patch applied');
    }
    catch (e) {
        this.log.warn('Dynamic skills patch failed (non-fatal):', e.message || e);
    }
    
    jibo.face.views.changeView({ removeAll: true, leaveEmpty: true }, () => {
        this.selectFirstSkill(this.launchFirstSkill.bind(this));
    });
};
