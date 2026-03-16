"use strict";
// Core wrapper: expose the existing bundled Be export as a module
// This file intentionally keeps behavior identical to the bundle while
// providing a stable module boundary for further refactors.

const BeBundle = require('../index.js');

// The bundle exports the Be constructor as default or module.exports
module.exports = BeBundle;
