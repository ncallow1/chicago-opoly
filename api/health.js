'use strict';
// GET /api/health -> { ok: true, store: bool, version }   (store:false => online play unavailable; local play still works)
module.exports = require('../server/lib/http').handlers().health;
