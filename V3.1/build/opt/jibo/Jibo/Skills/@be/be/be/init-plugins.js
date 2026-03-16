"use strict";
const jibo = require('jibo');

exports.initPlugins = function (err) {
    if (err) {
        this.log.error('Error BeSkill plugins: ', err);
        this.initDoneCallback(err);
        return;
    }
    const tasks = [];
    for (let id in this.skills) {
        const skill = this.skills[id];
        this.log.debug(`About to push task for skill ${id}`);
        tasks.push((done) => {
            const startTime = Date.now();
            this.log.debug(`Calling postInit for skill ${id}`);
            skill.postInit.bind(skill)((err) => {
                if (err) {
                    this.log.error(`error during skill ${skill.assetPack} postinit call:`, err);
                }
                this.log.info(`loading - skill ${skill.assetPack} postinit call - ${Date.now() - startTime} MS`);
                done();
            });
        });
    }
    this.log.debug('calling jibo loader to load the skills');
    jibo.loader.load(tasks, this.postInit.bind(this));
};
