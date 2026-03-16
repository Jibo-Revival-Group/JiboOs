"use strict";

// Minimal UDP logger client for old robot environments.
// Safe to require from any module; if logd is not running, it will just no-op.

const dgram = require("dgram");

const DEFAULT_HOST = process.env.JIBO_LOGD_HOST || "127.0.0.1";
const DEFAULT_PORT = parseInt(process.env.JIBO_LOGD_PORT || "15140", 10);

let _socket = null;

function getSocket() {
    if (_socket) return _socket;
    try {
        _socket = dgram.createSocket("udp4");
        _socket.unref();
        return _socket;
    } catch (e) {
        return null;
    }
}

function send(obj) {
    const sock = getSocket();
    if (!sock) return;

    let payload;
    try {
        payload = Buffer.from(JSON.stringify(obj));
    } catch (e) {
        return;
    }

    try {
        sock.send(payload, 0, payload.length, DEFAULT_PORT, DEFAULT_HOST, function () { });
    } catch (e) {
        // ignore
    }
}

function mk(tag, level, msg, data) {
    const o = { tag: tag || "skill", level: level || "info", msg: String(msg || "") };
    if (typeof data !== "undefined") o.data = data;
    return o;
}

exports.info = function (tag, msg, data) { send(mk(tag, "info", msg, data)); };
exports.warn = function (tag, msg, data) { send(mk(tag, "warn", msg, data)); };
exports.error = function (tag, msg, data) { send(mk(tag, "error", msg, data)); };
exports.debug = function (tag, msg, data) { send(mk(tag, "debug", msg, data)); };

exports.raw = function (line) {
    const sock = getSocket();
    if (!sock) return;
    const payload = Buffer.from(String(line || ""));
    try {
        sock.send(payload, 0, payload.length, DEFAULT_PORT, DEFAULT_HOST, function () { });
    } catch (e) { }
};
