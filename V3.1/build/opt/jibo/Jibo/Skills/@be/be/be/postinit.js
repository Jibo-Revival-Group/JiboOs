"use strict";
const jibo = require('jibo');

let rlog = null;
try {
    rlog = require('./robot-logger');
} catch (e) {
    // ignore
}

exports.postInit = function (err) {
    this.log.debug('postInit !!');

    try {
        if (rlog && typeof rlog.raw === 'function') {
            rlog.raw('[BE] postInit starting');
        }
        if (rlog) {
            rlog.info('be', 'postInit starting');
        }
    } catch (e) {
        // ignore
    }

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

    // Optional: dynamically load skills referenced by modular menu entries.
    // This is the missing piece for “menu entry exists” => “skill is launchable”.
    try {
        const dynSkills = require('./dynamic-skills');
        const res = dynSkills.loadMissingSkillsFromMenuEntries(this);
        try {
            this.log.info('Dynamic skill load complete', {
                loaded: res && res.loaded ? res.loaded.length : 0,
                failed: res && res.failed ? res.failed.length : 0,
                skillsRoot: res && res.skillsRoot,
                providersDir: res && res.providersDir
            });
        } catch (e2) {
            // ignore
        }
    }
    catch (e) {
        this.log.warn('Dynamic skill loader failed (non-fatal):', e.message || e);
    }

    // Optional: AI Bridge (modular; can run models off-robot for now)
    try {
        if (rlog && typeof rlog.raw === 'function') {
            rlog.raw('[BE] initializing AI bridge');
        }
        require('./ai-bridge').initAIBridge(this, jibo);
        this.log.info('AI bridge initialized');
        if (rlog && typeof rlog.raw === 'function') {
            rlog.raw('[BE] AI bridge initialized');
        }
    }
    catch (e) {
        this.log.warn('AI bridge init failed (non-fatal):', e.message || e);
        try {
            if (rlog && typeof rlog.raw === 'function') {
                rlog.raw('[BE] AI bridge init failed: ' + String(e && (e.stack || e.message || e)));
            }
            if (rlog) {
                rlog.warn('be', 'ai bridge init failed', { err: String(e && (e.stack || e.message || e)) });
            }
        } catch (e2) {
            // ignore
        }
    }
    // Optional: rosbridge connector (connects to external rosbridge websocket)
    try {
        try {
            var rosbridge = require('./rosbridge');
            if (rosbridge && typeof rosbridge.init === 'function') {
                rosbridge.init(this, jibo);
                if (rlog && typeof rlog.raw === 'function') rlog.raw('[BE] rosbridge connector initialized');
                if (rlog && typeof rlog.info === 'function') rlog.info('be', 'rosbridge connector initialized');
                else this.log.info('rosbridge connector initialized');
            }
        } catch (e) {
            if (rlog && typeof rlog.raw === 'function') rlog.raw('[BE] rosbridge module not present or failed to init (ok)');
            else this.log.info('rosbridge module not present or failed to init (ok)');
        }
    } catch (e) {
        if (rlog && typeof rlog.raw === 'function') rlog.raw('[BE] rosbridge init failed: ' + String(e && (e.stack || e.message || e)));
        this.log.warn('rosbridge init failed (non-fatal):', e.message || e);
    }
    
    jibo.face.views.changeView({ removeAll: true, leaveEmpty: true }, () => {
        this.selectFirstSkill(this.launchFirstSkill.bind(this));
    });
};
