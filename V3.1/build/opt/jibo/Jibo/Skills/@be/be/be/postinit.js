"use strict";
const jibo = require('jibo');

let rlog = null;
try {
    rlog = require('./robot-logger');
    if (rlog) global.__rlog = rlog;
} catch (e) {
    // ignore
}

const beApi = require('./be-api');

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

    // Start BE HTTP API for eye/lightring control (always attempt, even if error)
    try {
        beApi.setJiboRef(jibo, this.log, rlog);
        beApi.start();
        if (rlog && typeof rlog.raw === 'function') {
            rlog.raw('[BE-API] HTTP server started');
        } else {
            this.log.info('BE-API HTTP server started');
        }
    } catch (e) {
        if (rlog && typeof rlog.raw === 'function') {
            rlog.raw('[BE-API] HTTP server failed to start: ' + String(e && (e.stack || e.message || e)));
        }
        this.log.warn('BE-API HTTP server failed to start', e);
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
    
    jibo.face.views.changeView({ removeAll: true, leaveEmpty: true }, () => {
        this.selectFirstSkill(this.launchFirstSkill.bind(this));
    });
};
