"use strict";
const jibo = require('jibo');
const path = require('path');
const BeSkill = require('@be/be-framework');

exports.initAnalyticsContext = function () {
    let context = {
        ssm_version: "<not set>",
        be_version: "<not set>",
        platform_version: "<not set>",
        release_version: "<not set>"
    };
    this.log.debug('context', JSON.stringify(context));
    this.log.debug('calling jibo.versions');
    const versions = jibo.versions;
    this.log.debug('got jibo.versions', JSON.stringify(versions));
    if (versions) {
        context.platform_version = versions.platform;
        context.ssm_version = versions.ssm;
        context.release_version = versions.release;
    }
    this.log.debug('getting Be version');
    const dir = jibo.utils.PathUtils.findRoot(__dirname);
    const beVersion = require(path.resolve(dir, 'package.json')).version;
    this.log.debug('got version:', beVersion);
    context.be_version = beVersion;
    this.log.debug('version set on context');
    this.log.debug('setting context on BeSkill');
    this.log.debug(!!BeSkill.BeSkill);
    this.log.debug(!!BeSkill.BeSkill.plugins);
    this.log.debug(!!BeSkill.BeSkill.plugins && !!BeSkill.BeSkill.plugins.analytics);
    if (BeSkill.BeSkill && BeSkill.BeSkill.plugins && BeSkill.BeSkill.plugins.analytics) {
        BeSkill.BeSkill.plugins.analytics.context = context;
    }
    this.log.debug('context set on BeSkill analytics plugin');
};
