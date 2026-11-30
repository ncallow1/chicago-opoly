'use strict';
// POST /api/room { op: 'create'|'join'|'lobby'|'act'|'say'|'leave', ... }   and   GET /api/room?code&cid&since[&seen=1][&full=1]
// See server/lib/rooms.js for the protocol.
module.exports = require('../server/lib/http').handlers().room;
