'use strict';
// GET /api/open -> { ok: true, games: [{ code, hostName, seats, max }] }   lobbies whose host is online, newest first
module.exports = require('../server/lib/http').handlers().open;
