// Simple HTTP API for BE skill to control eye and lightring
// Usage: POST /be-eye { "action": "eye" | "lightring", "color": "blue" }

const http = require('http');

let jibo = null;
let beLogger = null;
let rlog = null;

function setJiboRef(jiboInstance, logger, robotLogger) {
    jibo = jiboInstance;
    beLogger = logger || null;
    try {
        if (!robotLogger) {
            robotLogger = require('./robot-logger');
        }
        rlog = robotLogger;
    } catch (e) {
        rlog = null;
    }
}

function forceEyeView() {
    if (rlog && typeof rlog.raw === 'function') rlog.raw('[BE-API] forceEyeView called');
    if (jibo && jibo.loader && typeof jibo.loader.load === 'function') {
        // This is the animation file loaded when "hey jibo" is triggered
        const animPath = '/opt/jibo/Jibo/Skills/@be/be/node_modules/jibo-anim-db-animations/animations/eye-globals/perceptual/hj-dsp-transition-to-pop-ns.keys';
        try {
            jibo.loader.load({
                id: animPath,
                cache: 'global',
                options: { cache: 'global', dofs: {} },
                data: null,
                src: animPath,
                upload: true,
                root: '/opt/jibo/Jibo/Skills/@be/be/node_modules/jibo-anim-db-animations',
                type: 'keys'
            });
            if (rlog && typeof rlog.raw === 'function') rlog.raw('[BE-API] forceEyeView animation loaded');
            return true;
        } catch (e) {
            if (rlog && typeof rlog.raw === 'function') rlog.raw('[BE-API] forceEyeView animation load failed: ' + String(e && (e.stack || e.message || e)));
            return false;
        }
    }
    if (rlog && typeof rlog.raw === 'function') rlog.raw('[BE-API] forceEyeView failed');
    return false;
}

// TODO: Implement lightring control if API is available
function setLightring(color) {
    // Placeholder: No direct API found
    return false;
}

const server = http.createServer((req, res) => {
    if (rlog && typeof rlog.raw === 'function') {
        rlog.raw('[BE-API] Incoming request ' + req.method + ' ' + req.url);
    } else if (beLogger && typeof beLogger.info === 'function') {
        beLogger.info('[BE-API] Incoming request', { method: req.method, url: req.url });
    } else {
        console.log('[BE-API] Incoming request', req.method, req.url);
    }
    if (req.method === 'POST' && req.url === '/be-eye') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                if (data.action === 'eye') {
                    const ok = forceEyeView();
                    res.writeHead(ok ? 200 : 500);
                    res.end(JSON.stringify({ ok }));
                } else if (data.action === 'lightring') {
                    const ok = setLightring(data.color);
                    res.writeHead(ok ? 200 : 501);
                    res.end(JSON.stringify({ ok, msg: ok ? 'ok' : 'not implemented' }));
                } else {
                    res.writeHead(400);
                    res.end(JSON.stringify({ error: 'invalid action' }));
                }
            } catch (e) {
                res.writeHead(400);
                res.end(JSON.stringify({ error: 'bad json' }));
            }
        });
    } else {
        res.writeHead(404);
        res.end();
    }
});

function start(port = 15141) {
    server.listen(port, () => {
        if (rlog && typeof rlog.raw === 'function') {
            rlog.raw('[BE-API] Listening on port ' + port);
        } else if (beLogger && typeof beLogger.info === 'function') {
            beLogger.info('[BE-API] Listening on port ' + port);
        } else {
            console.log('[BE-API] Listening on port', port);
        }
    });
}

module.exports = { setJiboRef, start };
