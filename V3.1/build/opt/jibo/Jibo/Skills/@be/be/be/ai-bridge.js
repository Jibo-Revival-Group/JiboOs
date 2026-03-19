"use strict";

// Modular AI bridge for Jibo BE.
// - TEXT mode: uses jetstream turn results (ASR text) and forwards to a server.
// - AUDIO mode: records a short WAV clip (arecord) and forwards to a server.
// Server is expected to return JSON: { reply: "..." }.

var http = require("http");
var https = require("https");
var urlLib = require("url");
var fs = require("fs");
var childProcess = require("child_process");
var spawn = childProcess.spawn;

var rlog = null;
try {
	rlog = require("./robot-logger");
} catch (e) {
	// ignore
}

var tunable = null;
try {
	// Optional: drives the :3333 panel
	tunable = require("jibo-tunable");
} catch (e) {
	// ignore
}

var beFramework = null;
try {
	beFramework = require("@be/be-framework");
} catch (e) {
	// ignore
}

// Many builds already have Tunables under the "Jibo Embodied Dialog" window.
// Keeping AI bridge controls there makes them easier to find.
var WIN = "Jibo Embodied Dialog";
var LABEL = {
	enabled: "AI Bridge: Enabled",
	input: "AI Bridge: Input",
	audioCheckbox: "AI Bridge: Audio input (off = text)",
	serverUrl: "AI Bridge: Server URL",
	recordSeconds: "AI Bridge: Record seconds",
	alsaDevice: "AI Bridge: ALSA device (arecord -D)",
	audioSampleRate: "AI Bridge: Audio sample rate",
	audioChannels: "AI Bridge: Audio channels",
	audioFormat: "AI Bridge: Audio format (arecord -f)",
	debugAudio: "AI Bridge: Debug audio capture",
	useDumpStateAudio: "AI Bridge: Use audio-service dump-state (fix mic busy)",
};

var InputMode = {
	TEXT: "TEXT",
	AUDIO: "AUDIO",
};

function httpJsonPost(urlString, payload, timeoutMs) {
	timeoutMs = typeof timeoutMs === "number" ? timeoutMs : 15000;

	var parsed = urlLib.parse(urlString);
	var isHttps = parsed.protocol === "https:";
	var bodyStr = JSON.stringify(payload || {});
	// Buffer.from is not available on some older Node builds
	var body = new Buffer(bodyStr, "utf8");

	var requestOptions = {
		protocol: parsed.protocol,
		hostname: parsed.hostname,
		port: parsed.port || (isHttps ? 443 : 80),
		path: parsed.path || "/",
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"Content-Length": body.length,
		},
		timeout: timeoutMs,
	};

	return new Promise(function (resolve, reject) {
		var req = (isHttps ? https : http).request(requestOptions, function (res) {
			var chunks = [];
			res.on("data", function (d) {
				chunks.push(d);
			});
			res.on("end", function () {
				var raw = Buffer.concat(chunks).toString("utf8");
				if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
					try {
						resolve(JSON.parse(raw));
					} catch (e) {
						reject(new Error("AI Bridge: bad JSON response (" + res.statusCode + "): " + raw));
					}
					return;
				}
				reject(new Error("AI Bridge: HTTP " + res.statusCode + ": " + raw));
			});
		});

		req.on("error", reject);
		req.on("timeout", function () {
			req.destroy(new Error("AI Bridge: request timeout"));
		});

		req.write(body);
		req.end();
	});
}

function recordWavWithArecord(durationSec, sampleRate, channels, device, format, debug) {
	durationSec = typeof durationSec === "number" ? durationSec : 5;
	sampleRate = typeof sampleRate === "number" ? sampleRate : 16000;
	channels = typeof channels === "number" ? channels : 1;
	device = typeof device === "string" ? device : "";
	format = typeof format === "string" ? format : "S16_LE";
	debug = !!debug;
	if (["S16_LE", "S32_LE"].indexOf(format) < 0) {
		format = "S16_LE";
	}
	// Uses `arecord` to capture a short wav to stdout.
	// Args chosen to be broadly compatible with embedded ALSA.
	var args = [
		// Quiet unless debugging; arecord prints useful device/rate info on stderr.
		// (When not quiet, we still only log stderr when debug=true.)
		// "-q",
		"-f",
		format,
		"-r",
		String(sampleRate),
		"-c",
		String(channels),
		"-d",
		String(durationSec),
		"-t",
		"wav",
	];

	if (!debug) {
		args.unshift("-q");
	}
	if (device && device.trim()) {
		args.unshift(device.trim());
		args.unshift("-D");
	}

	return new Promise(function (resolve, reject) {
		var child = spawn("arecord", args, { stdio: ["ignore", "pipe", "pipe"] });
		var stdout = [];
		var stderr = [];

		child.stdout.on("data", function (d) {
			stdout.push(d);
		});
		child.stderr.on("data", function (d) {
			stderr.push(d);
		});
		child.on("error", function (err) {
			reject(err);
		});
		child.on("close", function (code) {
			if (code !== 0) {
				var errText = Buffer.concat(stderr).toString("utf8");
				reject(new Error("arecord failed (" + code + "): " + errText));
				return;
			}
			if (debug && rlog) {
				try {
					var s = Buffer.concat(stderr).toString("utf8");
					if (s && s.trim()) {
						rlog.debug("ai-bridge", "arecord stderr", { text: s.slice(0, 500) });
					}
				} catch (e) {
					// ignore
				}
			}
			resolve(Buffer.concat(stdout));
		});
	});
}

function wavSignalStats16(wavBuffer, maxSamples) {
	// Best-effort parser for PCM 16-bit WAV emitted by arecord.
	// Returns { ok, samples, zeroFrac, rms, min, max } or { ok:false, err }.
	maxSamples = typeof maxSamples === "number" ? maxSamples : 16000;
	try {
		if (!wavBuffer || !Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
			return { ok: false, err: "no buffer" };
		}
		if (wavBuffer.toString("ascii", 0, 4) !== "RIFF" || wavBuffer.toString("ascii", 8, 12) !== "WAVE") {
			return { ok: false, err: "not wav" };
		}
		var offset = 12;
		var dataOffset = -1;
		var dataSize = 0;
		var bitsPerSample = null;
		while (offset + 8 <= wavBuffer.length) {
			var chunkId = wavBuffer.toString("ascii", offset, offset + 4);
			var chunkSize = wavBuffer.readUInt32LE(offset + 4);
			offset += 8;
			if (chunkId === "fmt ") {
				if (offset + 16 <= wavBuffer.length) {
					bitsPerSample = wavBuffer.readUInt16LE(offset + 14);
				}
			} else if (chunkId === "data") {
				dataOffset = offset;
				dataSize = chunkSize;
				break;
			}
			offset += chunkSize;
			if (chunkSize % 2 === 1) offset += 1; // padding
		}
		if (dataOffset < 0) return { ok: false, err: "no data chunk" };
		if (bitsPerSample !== 16) return { ok: false, err: "bitsPerSample=" + String(bitsPerSample) };

		var available = Math.min(dataSize, wavBuffer.length - dataOffset);
		var sampleCount = Math.floor(available / 2);
		sampleCount = Math.max(0, Math.min(sampleCount, maxSamples));
		if (sampleCount <= 0) return { ok: false, err: "no samples" };

		var zeros = 0;
		var min = 32767;
		var max = -32768;
		var sumSq = 0;
		for (var i = 0; i < sampleCount; i++) {
			var s = wavBuffer.readInt16LE(dataOffset + i * 2);
			if (s === 0) zeros += 1;
			if (s < min) min = s;
			if (s > max) max = s;
			sumSq += s * s;
		}
		var rms = Math.sqrt(sumSq / sampleCount);
		return {
			ok: true,
			samples: sampleCount,
			zeroFrac: zeros / sampleCount,
			rms: rms,
			min: min,
			max: max,
		};
	} catch (e) {
		return { ok: false, err: String(e && (e.stack || e.message || e)) };
	}
}

function parseWavHeader(wavBuffer) {
	// Minimal WAV header parser (RIFF/WAVE + fmt/data). Used for logging/metadata only.
	try {
		if (!wavBuffer || !Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) return { ok: false, err: "short" };
		if (wavBuffer.toString("ascii", 0, 4) !== "RIFF" || wavBuffer.toString("ascii", 8, 12) !== "WAVE") return { ok: false, err: "not wav" };

		var offset = 12;
		var channels = null;
		var sampleRate = null;
		var bitsPerSample = null;
		var dataBytes = null;
		while (offset + 8 <= wavBuffer.length) {
			var chunkId = wavBuffer.toString("ascii", offset, offset + 4);
			var chunkSize = wavBuffer.readUInt32LE(offset + 4);
			offset += 8;
			if (chunkId === "fmt ") {
				if (offset + 16 <= wavBuffer.length) {
					channels = wavBuffer.readUInt16LE(offset + 2);
					sampleRate = wavBuffer.readUInt32LE(offset + 4);
					bitsPerSample = wavBuffer.readUInt16LE(offset + 14);
				}
			} else if (chunkId === "data") {
				dataBytes = chunkSize;
				break;
			}
			offset += chunkSize;
			if (chunkSize % 2 === 1) offset += 1;
		}

		return { ok: true, channels: channels, sampleRate: sampleRate, bitsPerSample: bitsPerSample, dataBytes: dataBytes };
	} catch (e) {
		return { ok: false, err: String(e && (e.stack || e.message || e)) };
	}
}

function runAudioDumpState(cwd, timeoutMs) {
	// Runs /usr/local/bin/jibo-audio-dump-state (on-robot) which emits sin.wav/sout.wav/etc.
	cwd = typeof cwd === "string" && cwd ? cwd : "/tmp";
	timeoutMs = typeof timeoutMs === "number" ? timeoutMs : 7000;

	var trimDir = function (d) {
		return String(d || "/tmp").replace(/\/+$/, "") || "/tmp";
	};
	var fileExistsNonEmpty = function (p) {
		try {
			var st = fs.statSync(p);
			return !!(st && st.isFile && st.isFile() && st.size > 0);
		} catch (e) {
			return false;
		}
	};
	// Audio service appears to write its state log as <log_directory>/audiolog.bin
	// (see strings in /usr/local/bin/jibo-audio-service).
	var dir = trimDir(cwd);
	// Some builds appear to write the log at an absolute path: /audiolog.bin.
	var candidates = [dir + "/audiolog.bin", "/tmp/audiolog.bin", "/opt/tmp/audiolog.bin", "/audiolog.bin"];
	var infile = null;
	for (var i = 0; i < candidates.length; i += 1) {
		if (fileExistsNonEmpty(candidates[i])) {
			infile = candidates[i];
			break;
		}
	}
	var args = [];
	if (infile) {
		args = ["--infile", infile];
	}

	return new Promise(function (resolve, reject) {
		var child;
		try {
			child = spawn("/usr/local/bin/jibo-audio-dump-state", args, { stdio: ["ignore", "pipe", "pipe"], cwd: cwd });
		} catch (e) {
			reject(e);
			return;
		}
		var out = [];
		var err = [];
		var killed = false;
		var timer = setTimeout(function () {
			killed = true;
			try {
				child.kill("SIGKILL");
			} catch (e) {
				// ignore
			}
		}, timeoutMs);

		child.stdout.on("data", function (d) {
			out.push(d);
		});
		child.stderr.on("data", function (d) {
			err.push(d);
		});
		child.on("error", function (e) {
			clearTimeout(timer);
			reject(e);
		});
		child.on("close", function (code) {
			clearTimeout(timer);
			resolve({
				code: code,
				timedOut: killed,
				infile: infile,
				stdout: Buffer.concat(out).toString("utf8"),
				stderr: Buffer.concat(err).toString("utf8"),
			});
		});
	});
}

function getAudioLogInfo(dir) {
	dir = typeof dir === "string" && dir ? dir : "/tmp";
	var base = dir.replace(/\/+$/, "");
	var candidates = [base + "/audiolog.bin", "/tmp/audiolog.bin", "/opt/tmp/audiolog.bin", "/audiolog.bin"];
	for (var i = 0; i < candidates.length; i += 1) {
		var p = candidates[i];
		try {
			var st = fs.statSync(p);
			if (st && st.isFile && st.isFile() && st.size > 0) {
				return { path: p, exists: true, bytes: st.size, mtimeMs: st.mtime ? st.mtime.getTime() : null };
			}
		} catch (e) {
			// ignore
		}
	}
	return { path: candidates[0], exists: false, candidates: candidates };
}

function httpTextGet(urlString, timeoutMs) {
	timeoutMs = typeof timeoutMs === "number" ? timeoutMs : 3000;
	var parsed = urlLib.parse(urlString);
	var isHttps = parsed.protocol === "https:";
	var requestOptions = {
		protocol: parsed.protocol,
		hostname: parsed.hostname,
		port: parsed.port || (isHttps ? 443 : 80),
		path: parsed.path || "/",
		method: "GET",
		headers: { Accept: "application/json,text/plain,*/*" },
		timeout: timeoutMs,
	};
	return new Promise(function (resolve, reject) {
		var req = (isHttps ? https : http).request(requestOptions, function (res) {
			var chunks = [];
			res.on("data", function (d) {
				chunks.push(d);
			});
			res.on("end", function () {
				var raw = Buffer.concat(chunks).toString("utf8");
				resolve({ statusCode: res.statusCode, headers: res.headers || {}, body: raw });
			});
		});
		req.on("error", reject);
		req.on("timeout", function () {
			req.destroy(new Error("GET timeout"));
		});
		req.end();
	});
}

function listTmpAudioFiles(dir) {
	dir = typeof dir === "string" && dir ? dir : "/tmp";
	try {
		var names = fs.readdirSync(dir);
		var out = [];
		names.forEach(function (n) {
			if (!/\.(raw|wav)$/i.test(n)) return;
			try {
				var p = dir.replace(/\/+$/, "") + "/" + n;
				var st = fs.statSync(p);
				if (!st || !st.isFile || !st.isFile()) return;
				out.push({ name: n, bytes: st.size, mtimeMs: st.mtime ? st.mtime.getTime() : null });
			} catch (e) {
				// ignore
			}
		});
		out.sort(function (a, b) {
			return (b.mtimeMs || 0) - (a.mtimeMs || 0);
		});
		return out;
	} catch (e) {
		return [];
	}
}

function pickBestDumpWav(dir) {
	// Prefer multi-mic capture if present.
	dir = typeof dir === "string" && dir ? dir : "/tmp";
	var candidates = ["sin.wav", "sout.wav", "ref.wav", "rin.wav", "rout.wav"];
	for (var i = 0; i < candidates.length; i += 1) {
		var p = dir.replace(/\/+$/, "") + "/" + candidates[i];
		try {
			var st = fs.statSync(p);
			if (st && st.isFile && st.isFile() && st.size > 64) {
				return { path: p, wav: fs.readFileSync(p) };
			}
		} catch (e) {
			// ignore
		}
	}
	return null;
}

function extractAsrText(turnResult) {
	// Different builds/components surface listen results differently.
	// Prefer the "real" ASR transcript, but accept multiple shapes.
	try {
		if (!turnResult) return null;
		// Already a string
		if (typeof turnResult === "string") return turnResult;
		// jetstream global/local turn result (common)
		if (turnResult.result && turnResult.result.asr && typeof turnResult.result.asr.text === "string") {
			return turnResult.result.asr.text;
		}
		// Sometimes the payload is already the listen result
		if (turnResult.asr && typeof turnResult.asr.text === "string") {
			return turnResult.asr.text;
		}
		// Some command-library style payloads use Speech
		if (typeof turnResult.Speech === "string") {
			return turnResult.Speech;
		}
		// Some internal events embed options
		if (turnResult.options && turnResult.options.asr && typeof turnResult.options.asr.text === "string") {
			return turnResult.options.asr.text;
		}
		// Some events wrap details under `message`
		if (turnResult.message) {
			var msg = turnResult.message;
			// JSON string?
			if (typeof msg === "string") {
				var trimmed = msg.trim();
				if (trimmed && (trimmed[0] === "{" || trimmed[0] === "[")) {
					try {
						var parsed = JSON.parse(trimmed);
						var nested = extractAsrText(parsed);
						if (nested) return nested;
					} catch (e) {
						// ignore parse errors
					}
				}
				// Sometimes the message is literally the transcript
				if (trimmed) return trimmed;
			}
			if (typeof msg === "object") {
				var nested2 = extractAsrText(msg);
				if (nested2) return nested2;
			}
		}
		// Defensive last resort: asr.text
		if (turnResult.asr && typeof turnResult.asr === "object" && typeof turnResult.asr.text === "string") {
			return turnResult.asr.text;
		}
		return null;
	} catch (e) {
		return null;
	}
}

function safePreview(obj, limit) {
	limit = typeof limit === "number" ? limit : 400;
	try {
		var s = JSON.stringify(obj);
		if (typeof s !== "string") return null;
		if (s.length > limit) return s.slice(0, limit) + "...";
		return s;
	} catch (e) {
		return null;
	}
}

function normalizeServerBaseUrl(input) {
	if (typeof input !== "string") return null;
	var s = input.replace(/\s+/g, "").trim();
	if (!s) return null;

	// Common paste mistakes from the tunables UI (fires on each keystroke)
	// - http://http://...
	// - http://host/:8020
	s = s.replace(/^https?:\/\/https?:\/\//i, function (m) {
		// keep the first scheme only
		var scheme = m.toLowerCase().indexOf("https://") === 0 ? "https://" : "http://";
		return scheme;
	});
	if (!/^https?:\/\//i.test(s)) {
		s = "http://" + s;
	}
	// Fix "/:8020" after host
	s = s.replace(/\/:(\d{2,5})(\/|$)/, ":$1$2");
	// Remove any path; we only want scheme://host:port
	var m = s.match(/^(https?:\/\/[^\/]+)(\/.*)?$/i);
	if (m && m[1]) {
		s = m[1];
	}
	// Strip trailing slash
	s = s.replace(/\/+$/, "");

	// Validate very loosely: scheme://host[:port]
	if (!/^https?:\/\/[^\/:]+(:\d{2,5})?$/i.test(s)) {
		return null;
	}

	return s;
}

function isCloudAsrFailureText(text) {
	if (typeof text !== "string") return false;
	var s = text.trim();
	if (!s) return false;
	// Heuristics: avoid sending cloud connectivity errors as "ASR text".
	// Observed examples:
	//   CloudConnection::open (poco exception): Host not found: neo-hub.jibo.com
	if (/CloudConnection::open/i.test(s)) return true;
	if (/poco exception/i.test(s) && /Host not found/i.test(s)) return true;
	if (/neo-hub\.jibo\.com/i.test(s)) return true;
	return false;
}

function isMicBusyError(err) {
	var s = String(err || "");
	return /Device or resource busy/i.test(s) || /audio device is busy/i.test(s);
}

function looksLikeHeyJiboIntent(results) {
	try {
		if (!results || typeof results !== "object") return false;
		var nlu = results.nlu;
		if (!nlu || typeof nlu !== "object") return false;
		var intent = nlu.intent || nlu.intentName || nlu.topIntent;
		if (typeof intent !== "string") return false;
		return /heyjibo/i.test(intent);
	} catch (e) {
		return false;
	}
}


function AIBridge(skill, jibo) {
	this.skill = skill;
	this.jibo = jibo;

	this.enabled = true;
	// Default to TEXT because the built-in ASR pipeline already owns the mic
	// on many builds; AUDIO/arecord often fails with "Device or resource busy".
	this.mode = InputMode.TEXT;
	this.serverBaseUrl = "http://127.0.0.1:8020";
	this.recordSeconds = 5;
	this.arecordDevice = "";
	this.audioSampleRate = 16000;
	this.audioChannels = 1;
	this.audioFormat = "S16_LE";
	this.debugAudioCapture = false;
	// Prefer grabbing audio from the system audio service (avoids ALSA mic lock).
	this.useDumpStateAudio = true;
	this.dumpStateDir = "/tmp";

	this._inFlight = false;
	this._lastHJAt = 0;
	this._hjWindowMs = 15000;
	this._pendingTextFallback = false;
	this._allowAnyTextNoHJ = false;
	this._lastSentText = "";
	this._lastSentAt = 0;
	this._openHookInstalled = false;
	this._offlineAudioAttempts = 0;
	this._audioFallbackTimer = null;

	var self = this;
	this._onHJHeard = function () {
		return self._handleHJHeard();
	};
	this._onGlobalTurnResult = function (data) {
		return self._handleTurnResult(data, "globalTurnResult");
	};
	this._onLocalTurnResult = function (data) {
		return self._handleTurnResult(data, "localTurnResult");
	};
}

AIBridge.prototype._scheduleOfflineAudioFallback = function (reason, delayMs) {
	var self = this;
	if (!self.enabled) return;
	if (self._offlineAudioAttempts >= 2) return;
	if (!self._allowAnyTextNoHJ && Date.now() - self._lastHJAt > self._hjWindowMs) return;
	if (self._inFlight) return;

	if (self._audioFallbackTimer) {
		clearTimeout(self._audioFallbackTimer);
		self._audioFallbackTimer = null;
	}

	delayMs = typeof delayMs === "number" ? delayMs : 1200;
	if (rlog) {
		rlog.warn("ai-bridge", "scheduling offline audio fallback", { reason: String(reason || ""), delayMs: delayMs });
	}

	self._audioFallbackTimer = setTimeout(function () {
		self._audioFallbackTimer = null;
		self._offlineAudioAttempts += 1;
		self
			._captureAndSendAudio("offlineFallback:" + String(reason || ""))
			.catch(function (e) {
				if (rlog) {
					rlog.warn("ai-bridge", "offline audio fallback failed", { err: String(e && (e.stack || e.message || e)) });
				}
				// Common case: mic is still owned by the built-in pipeline. Retry once.
				if (isMicBusyError(String(e && (e.stack || e.message || e)))) {
					self._scheduleOfflineAudioFallback("retryMicBusy:" + String(reason || ""), 2400);
				}
			});
	}, delayMs);
};

AIBridge.prototype._captureAndSendAudio = function (source) {
	var self = this;
	if (!self.enabled) {
		return Promise.resolve();
	}
	if (self._inFlight) {
		return Promise.resolve();
	}
	self._inFlight = true;

	var t0 = Date.now();
	var rate = typeof self.audioSampleRate === "number" ? self.audioSampleRate : 16000;
	var ch = typeof self.audioChannels === "number" ? self.audioChannels : 1;
	var dev = typeof self.arecordDevice === "string" ? self.arecordDevice : "";
	var fmt = typeof self.audioFormat === "string" ? self.audioFormat : "S16_LE";
	if (["S16_LE", "S32_LE"].indexOf(fmt) < 0) fmt = "S16_LE";
	var dbg = !!self.debugAudioCapture;

	var dumpDir = typeof self.dumpStateDir === "string" && self.dumpStateDir ? self.dumpStateDir : "/tmp";

	var captureViaDumpState = function () {
		var tDump0 = Date.now();
		return runAudioDumpState(dumpDir, 7000).then(function (res) {
			if (rlog) {
				rlog.info("ai-bridge", "dump-state complete", {
					ms: Date.now() - tDump0,
					code: res.code,
					timedOut: res.timedOut,
							infile: res.infile || null,
					stdout: String(res.stdout || "").slice(0, 700),
					stderr: String(res.stderr || "").slice(0, 700),
				});
			}
			var picked = pickBestDumpWav(dumpDir);
			if (!picked || !picked.wav) {
						throw new Error(
							"dump-state produced no wavs; files=" +
								JSON.stringify(listTmpAudioFiles(dumpDir).slice(0, 12)) +
								" audiolog=" +
								JSON.stringify(getAudioLogInfo(dumpDir))
						);
			}
			var hdr = parseWavHeader(picked.wav);
			return { wav: picked.wav, meta: { method: "dump-state", path: picked.path, header: hdr } };
		});
	};

	var captureViaArecord = function () {
		return recordWavWithArecord(self.recordSeconds, rate, ch, dev, fmt, dbg).then(function (wav) {
			return { wav: wav, meta: { method: "arecord", device: dev || "(default)", rate: rate, ch: ch, format: fmt } };
		});
	};

	var capturePromise;
	if (self.useDumpStateAudio) {
		capturePromise = captureViaDumpState().catch(function (e) {
			if (rlog) {
				rlog.warn("ai-bridge", "dump-state capture failed; falling back to arecord", { err: String(e && (e.stack || e.message || e)) });
			}
			return captureViaArecord();
		});
	} else {
		capturePromise = captureViaArecord().catch(function (e) {
			if (isMicBusyError(String(e && (e.stack || e.message || e)))) {
				return captureViaDumpState();
			}
			throw e;
		});
	}

	return capturePromise
		.then(function (cap) {
			var wav = cap && cap.wav ? cap.wav : null;
			var meta = cap && cap.meta ? cap.meta : null;
			if (!wav) throw new Error("no audio captured");
			var url = self.serverBaseUrl.replace(/\/+$/, "") + "/v1/chat/audio";
			if (rlog) {
				rlog.info("ai-bridge", "audio captured", {
					bytes: wav.length,
					ms: Date.now() - t0,
					url: url,
					source: source || "audio",
					capture: meta || { method: "unknown" },
				});
			}
			var t1 = Date.now();
			return httpJsonPost(url, {
				wav_base64: wav.toString("base64"),
				source: source || "audio",
				capture: meta || null,
			}).then(function (resp) {
				if (rlog) {
					rlog.info("ai-bridge", "audio request complete", { ms: Date.now() - t1, ok: !!(resp && resp.reply), source: source || "audio" });
				}
				if (rlog && resp && typeof resp.text === "string") {
					rlog.info("ai-bridge", "server transcript", {
						chars: resp.text.length,
						text: resp.text.slice(0, 160),
					});
				}
				if (resp && resp.reply) {
					return self._speak(resp.reply);
				}
			});
		})
		.catch(function (e) {
			self.skill.log && self.skill.log.warn && self.skill.log.warn("AI Bridge audio capture error", e && (e.stack || e.message || e));
			if (rlog) {
				rlog.warn("ai-bridge", "audio capture error", { err: String(e && (e.stack || e.message || e)), source: source || "audio" });
			}
			throw e;
		})
		.then(
			function (v) {
				self._inFlight = false;
				return v;
			},
			function (e) {
				self._inFlight = false;
				throw e;
			}
		);
};

AIBridge.prototype._installOpenHook = function () {
	var self = this;
	if (self._openHookInstalled) return;
	self._openHookInstalled = true;

	if (!beFramework || !beFramework.BeSkill || typeof beFramework.BeSkill.registerOpenHook !== "function") {
		if (rlog) {
			rlog.warn("ai-bridge", "be-framework open hook unavailable; cannot intercept skill launches", {});
		}
		return;
	}

	try {
		beFramework.BeSkill.registerOpenHook(function (lastSkill, nextSkill, results) {
			return function (resolve) {
				try {
					if (!self.enabled) return resolve();
					if (self.mode !== InputMode.TEXT && !self._pendingTextFallback) return resolve();
					if (!self._allowAnyTextNoHJ && Date.now() - self._lastHJAt > self._hjWindowMs) return resolve();

					var text = extractAsrText(results);
					if (!text) {
						if (rlog) {
							rlog.debug("ai-bridge", "open hook saw no asr text", {
								nextSkill: String(nextSkill || ""),
								keys: results && typeof results === "object" ? Object.keys(results).slice(0, 25) : [],
								preview: safePreview(results, 320),
							});
						}
						// If cloud ASR is down, Hey-Jibo intents often have empty asr.text.
						// Try a one-shot offline audio fallback after the pipeline releases the mic.
						if (looksLikeHeyJiboIntent(results)) {
							self._scheduleOfflineAudioFallback("openHookNoText", 1400);
						}
						return resolve();
					}
					text = String(text);
					if (!text.trim()) return resolve();
					if (isCloudAsrFailureText(text)) {
						if (rlog) {
							rlog.warn("ai-bridge", "ignoring cloud ASR error text (open hook)", { text: text.slice(0, 200) });
						}
						self._scheduleOfflineAudioFallback("cloudAsrErrorText", 1400);
						return resolve();
					}

					if (rlog) {
						rlog.info("ai-bridge", "open hook asr", {
							nextSkill: String(nextSkill || ""),
							text: text.slice(0, 160),
						});
					}
					self._sendText(text, "openHook:" + String(nextSkill || ""));
					return resolve();
				} catch (e) {
					if (rlog) {
						rlog.warn("ai-bridge", "open hook error", { err: String(e && (e.stack || e.message || e)) });
					}
					return resolve();
				}
			};
		});

		if (rlog) {
			rlog.info("ai-bridge", "installed BeSkill open hook", {});
		}
	} catch (e) {
		if (rlog) {
			rlog.warn("ai-bridge", "failed to install open hook", { err: String(e && (e.stack || e.message || e)) });
		}
	}
};

AIBridge.prototype.setupTunables = function () {
		if (!tunable || !tunable.Tunable) {
			if (rlog && typeof rlog.raw === "function") {
				rlog.raw("[AI-BRIDGE] jibo-tunable not available; UI controls disabled");
			}
			return;
		}

		var self = this;
		var Tunable = tunable.Tunable;
		var safe = function (fn) {
			try {
				return fn();
			} catch (e) {
				if (rlog && typeof rlog.raw === "function") {
					rlog.raw("[AI-BRIDGE] Tunable registration failed: " + String(e && (e.stack || e.message || e)));
				}
				return null;
			}
		};

		safe(function () {
			return Tunable.getCheckboxField(LABEL.enabled, self.enabled, WIN).events.change.on(function (v) {
				self.enabled = !!v;
				if (rlog) {
					rlog.info("ai-bridge", "enabled changed", { enabled: self.enabled });
				}
			});
		});

		// Prefer dropdown if available; otherwise fallback to a checkbox.
		if (typeof Tunable.getDropdownField === "function") {
			safe(function () {
				return Tunable.getDropdownField(LABEL.input, [InputMode.AUDIO, InputMode.TEXT], 0, WIN).events.change.on(function (idxOrVal) {
					var options = [InputMode.AUDIO, InputMode.TEXT];
					self.mode = options[idxOrVal] || idxOrVal || InputMode.AUDIO;
					if (rlog) {
						rlog.info("ai-bridge", "mode changed", { mode: self.mode });
					}
				});
			});
		} else {
			safe(function () {
				return Tunable.getCheckboxField(LABEL.audioCheckbox, self.mode === InputMode.AUDIO, WIN).events.change.on(function (v) {
					self.mode = v ? InputMode.AUDIO : InputMode.TEXT;
					if (rlog) {
						rlog.info("ai-bridge", "mode changed", { mode: self.mode });
					}
				});
			});
		}

		safe(function () {
			return Tunable.getStringField(LABEL.serverUrl, self.serverBaseUrl, WIN).events.change.on(function (v) {
				var normalized = normalizeServerBaseUrl(v);
				if (normalized) {
					self.serverBaseUrl = normalized;
					if (rlog) {
						rlog.info("ai-bridge", "server url changed", { url: self.serverBaseUrl });
					}
				} else {
					if (rlog) {
						rlog.warn("ai-bridge", "ignored invalid server url", { url: String(v).slice(0, 120) });
					}
				}
			});
		});

		// Audio capture tuning for offline fallback and AUDIO mode.
		safe(function () {
			return Tunable.getStringField(LABEL.alsaDevice, self.arecordDevice, WIN).events.change.on(function (v) {
				self.arecordDevice = String(v || "").trim();
				if (rlog) {
					rlog.info("ai-bridge", "alsa device changed", { device: self.arecordDevice || "(default)" });
				}
			});
		});

		var setRate = function (v) {
			var n = Number(v);
			if (Number.isNaN(n)) return;
			self.audioSampleRate = Math.max(8000, Math.min(48000, Math.floor(n)));
			if (rlog) {
				rlog.info("ai-bridge", "audio sample rate changed", { hz: self.audioSampleRate });
			}
		};
		if (typeof Tunable.getNumberField === "function") {
			safe(function () {
				return Tunable.getNumberField(LABEL.audioSampleRate, self.audioSampleRate, 8000, 48000, 1000, WIN).events.change.on(setRate);
			});
		} else {
			safe(function () {
				return Tunable.getStringField(LABEL.audioSampleRate, String(self.audioSampleRate), WIN).events.change.on(setRate);
			});
		}

		var setCh = function (v) {
			var n = Number(v);
			if (Number.isNaN(n)) return;
			self.audioChannels = Math.max(1, Math.min(8, Math.floor(n)));
			if (rlog) {
				rlog.info("ai-bridge", "audio channels changed", { ch: self.audioChannels });
			}
		};
		if (typeof Tunable.getNumberField === "function") {
			safe(function () {
				return Tunable.getNumberField(LABEL.audioChannels, self.audioChannels, 1, 8, 1, WIN).events.change.on(setCh);
			});
		} else {
			safe(function () {
				return Tunable.getStringField(LABEL.audioChannels, String(self.audioChannels), WIN).events.change.on(setCh);
			});
		}

		// Sample format (default S16_LE). Keep it whitelisted.
		if (typeof Tunable.getDropdownField === "function") {
			safe(function () {
				var opts = ["S16_LE", "S32_LE"];
				var idx = Math.max(0, opts.indexOf(self.audioFormat));
				return Tunable.getDropdownField(LABEL.audioFormat, opts, idx, WIN).events.change.on(function (idxOrVal) {
					var v = opts[idxOrVal] || idxOrVal;
					v = String(v || "").trim();
					if (opts.indexOf(v) >= 0) {
						self.audioFormat = v;
						if (rlog) {
							rlog.info("ai-bridge", "audio format changed", { format: self.audioFormat });
						}
					}
				});
			});
		} else {
			safe(function () {
				return Tunable.getStringField(LABEL.audioFormat, String(self.audioFormat), WIN).events.change.on(function (v) {
					v = String(v || "").trim();
					if (["S16_LE", "S32_LE"].indexOf(v) >= 0) {
						self.audioFormat = v;
						if (rlog) {
							rlog.info("ai-bridge", "audio format changed", { format: self.audioFormat });
						}
					} else if (rlog) {
						rlog.warn("ai-bridge", "ignored invalid audio format", { format: String(v).slice(0, 32) });
					}
				});
			});
		}

		safe(function () {
			return Tunable.getCheckboxField(LABEL.debugAudio, self.debugAudioCapture, WIN).events.change.on(function (v) {
				self.debugAudioCapture = !!v;
				if (rlog) {
					rlog.info("ai-bridge", "debug audio capture changed", { enabled: self.debugAudioCapture });
				}
			});
		});

		// Prefer the system audio service's dump-state output over arecord (avoids mic busy).
		safe(function () {
			return Tunable.getCheckboxField(LABEL.useDumpStateAudio, self.useDumpStateAudio, WIN).events.change.on(function (v) {
				self.useDumpStateAudio = !!v;
				if (rlog) {
					rlog.info("ai-bridge", "use dump-state audio changed", { enabled: self.useDumpStateAudio });
				}
			});
		});

		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: Dump /tmp audio files", WIN).events.change.on(function () {
					try {
						var dir = typeof self.dumpStateDir === "string" && self.dumpStateDir ? self.dumpStateDir : "/tmp";
						var files = listTmpAudioFiles(dir);
						if (rlog) {
								rlog.info("ai-bridge", "tmp audio files", { dir: dir, files: files.slice(0, 60), audiolog: getAudioLogInfo(dir) });
						}
					} catch (e) {
						if (rlog) {
							rlog.warn("ai-bridge", "dump tmp audio files failed", { err: String(e && (e.stack || e.message || e)) });
						}
					}
				});
			});
		}

		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: Run audio dump-state now", WIN).events.change.on(function () {
					try {
						var dir = typeof self.dumpStateDir === "string" && self.dumpStateDir ? self.dumpStateDir : "/tmp";
						var t0 = Date.now();
						runAudioDumpState(dir, 8000)
							.then(function (res) {
								var picked = pickBestDumpWav(dir);
								if (rlog) {
									rlog.info("ai-bridge", "manual dump-state", {
										ms: Date.now() - t0,
										code: res.code,
										timedOut: res.timedOut,
											infile: res.infile || null,
										picked: picked ? picked.path : null,
										files: listTmpAudioFiles(dir).slice(0, 20),
											audiolog: getAudioLogInfo(dir),
										stderr: String(res.stderr || "").slice(0, 500),
									});
								}
							})
							.catch(function (e) {
								if (rlog) {
									rlog.warn("ai-bridge", "manual dump-state failed", { err: String(e && (e.stack || e.message || e)) });
								}
							});
					} catch (e) {
						if (rlog) {
							rlog.warn("ai-bridge", "manual dump-state crashed", { err: String(e && (e.stack || e.message || e)) });
						}
					}
				});
			});
		}

		// Dump hardware params for the currently-selected settings.
		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: Dump hw params", WIN).events.change.on(function () {
					try {
						var dev = (self.arecordDevice || "").trim();
						var rate = typeof self.audioSampleRate === "number" ? self.audioSampleRate : 16000;
						var ch = typeof self.audioChannels === "number" ? self.audioChannels : 1;
						var fmt = (self.audioFormat || "S16_LE").trim();
						if (["S16_LE", "S32_LE"].indexOf(fmt) < 0) fmt = "S16_LE";
						var args = ["--dump-hw-params", "-d", "1", "-t", "wav", "-f", fmt, "-r", String(rate), "-c", String(ch)];
						if (dev) {
							args.unshift(dev);
							args.unshift("-D");
						}
						args.push("/dev/null");
						var child = spawn("arecord", args, { stdio: ["ignore", "pipe", "pipe"] });
						var out = [];
						var err = [];
						child.stdout.on("data", function (d) {
							out.push(d);
						});
						child.stderr.on("data", function (d) {
							err.push(d);
						});
						child.on("close", function (code) {
							var o = Buffer.concat(out).toString("utf8");
							var e = Buffer.concat(err).toString("utf8");
							if (rlog) {
								rlog.info("ai-bridge", "arecord hw params", {
									code: code,
									device: dev || "(default)",
									rate: rate,
									ch: ch,
									format: fmt,
									stdout: (o || "").slice(0, 1400),
									stderr: (e || "").slice(0, 1400),
								});
							}
						});
					} catch (e) {
						if (rlog) {
							rlog.warn("ai-bridge", "dump hw params failed", { err: String(e && (e.stack || e.message || e)) });
						}
					}
				});
			});
		}

		// Quick probes for the built-in audio service HTTP API.
		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: AudioSvc stream_state", WIN).events.change.on(function () {
					try {
						var u = "http://127.0.0.1:8383/stream_state";
						var dir = typeof self.dumpStateDir === "string" && self.dumpStateDir ? self.dumpStateDir : "/tmp";
						httpTextGet(u, 2500)
							.then(function (res) {
								if (rlog) {
									rlog.info("ai-bridge", "audiosvc stream_state", {
										url: u,
										status: res.statusCode,
										body: String(res.body || "").slice(0, 1200),
										audiolog: getAudioLogInfo(dir),
									});
								}
							})
							.catch(function (e) {
								if (rlog) {
									rlog.warn("ai-bridge", "audiosvc stream_state failed", { err: String(e && (e.stack || e.message || e)) });
								}
							});
					} catch (e) {
						if (rlog) rlog.warn("ai-bridge", "audiosvc stream_state crashed", { err: String(e && (e.stack || e.message || e)) });
					}
				});
			});
		}

		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: AudioSvc log", WIN).events.change.on(function () {
					try {
						var u = "http://127.0.0.1:8383/log";
						var dir = typeof self.dumpStateDir === "string" && self.dumpStateDir ? self.dumpStateDir : "/tmp";
						httpTextGet(u, 2500)
							.then(function (res) {
								if (rlog) {
									rlog.info("ai-bridge", "audiosvc log", {
										url: u,
										status: res.statusCode,
										body: String(res.body || "").slice(0, 1200),
										audiolog: getAudioLogInfo(dir),
									});
								}
							})
							.catch(function (e) {
								if (rlog) {
									rlog.warn("ai-bridge", "audiosvc log failed", { err: String(e && (e.stack || e.message || e)) });
								}
							});
					} catch (e) {
						if (rlog) rlog.warn("ai-bridge", "audiosvc log crashed", { err: String(e && (e.stack || e.message || e)) });
					}
				});
			});
		}

		// Probe a few candidate devices to find a usable mic tap when the real ADC is busy.
		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: Probe audio devices", WIN).events.change.on(function () {
					try {
						if (self._inFlight) {
							if (rlog) rlog.warn("ai-bridge", "probe skipped; in flight", {});
							return;
						}
						var rate = typeof self.audioSampleRate === "number" ? self.audioSampleRate : 16000;
						var ch = typeof self.audioChannels === "number" ? self.audioChannels : 1;
						var fmt = typeof self.audioFormat === "string" ? self.audioFormat : "S16_LE";
						if (["S16_LE", "S32_LE"].indexOf(fmt) < 0) fmt = "S16_LE";
						// Signal stats helper only understands 16-bit PCM, so probe with S16_LE even if
						// the main audio capture is set to S32_LE.
						var probeFmt = "S16_LE";
						var devices = [];
						// 1) configured
						devices.push((self.arecordDevice || "").trim());
						// 2) default
						devices.push("");
						// 3) Try shareable plugin PCMs (may work even if hw is busy)
						devices.push("dsnoop");
						devices.push("dsnoop:CARD=ADC,DEV=0");
						devices.push("dsnoop:CARD=1,DEV=0");
						devices.push("plughw:1,0");
						devices.push("hw:1,0");
						// 4) ALSA Loopback common capture endpoints
						devices.push("plughw:2,0");
						devices.push("plughw:2,1");
						// 5) Dummy (should be silence)
						devices.push("plughw:3,0");
						// De-dupe
						var seen = {};
						devices = devices.filter(function (d) {
							d = String(d || "");
							if (seen[d]) return false;
							seen[d] = true;
							return true;
						});

						if (rlog) {
							rlog.info("ai-bridge", "probe starting", { rate: rate, ch: ch, format: fmt, probeFormat: probeFmt, devices: devices });
						}

						var p = Promise.resolve();
						devices.forEach(function (dev) {
							p = p.then(function () {
								return recordWavWithArecord(1, rate, ch, dev, probeFmt, true)
									.then(function (wav) {
										var stats = wavSignalStats16(wav, Math.max(8000, rate));
										if (rlog) {
											rlog.info("ai-bridge", "probe result", {
												device: dev || "(default)",
												bytes: wav.length,
												format: probeFmt,
												stats: stats,
											});
										}
									});
							}).catch(function (e) {
								if (rlog) {
									rlog.warn("ai-bridge", "probe error", { device: dev || "(default)", err: String(e && (e.stack || e.message || e)) });
								}
							});
						});

						p.then(function () {
							if (rlog) rlog.info("ai-bridge", "probe done", {});
						});
					} catch (e) {
						if (rlog) {
							rlog.warn("ai-bridge", "probe failed", { err: String(e && (e.stack || e.message || e)) });
						}
					}
				});
			});
		}

		// Helper for finding the right -D device string.
		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: Dump ALSA (arecord -l)", WIN).events.change.on(function () {
					try {
						var child = spawn("arecord", ["-l"], { stdio: ["ignore", "pipe", "pipe"] });
						var out = [];
						var err = [];
						child.stdout.on("data", function (d) {
							out.push(d);
						});
						child.stderr.on("data", function (d) {
							err.push(d);
						});
						child.on("close", function (code) {
							var o = Buffer.concat(out).toString("utf8");
							var e = Buffer.concat(err).toString("utf8");
							if (rlog) {
								rlog.info("ai-bridge", "arecord -l", { code: code, stdout: (o || "").slice(0, 2000), stderr: (e || "").slice(0, 500) });
							}
						});
					} catch (e) {
						if (rlog) {
							rlog.warn("ai-bridge", "arecord -l failed", { err: String(e && (e.stack || e.message || e)) });
						}
					}
				});
			});
		}

		// Helper for listing all ALSA PCMs (useful for discovering dsnoop/plug routes).
		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: Dump ALSA PCMs (arecord -L)", WIN).events.change.on(function () {
					try {
						var child = spawn("arecord", ["-L"], { stdio: ["ignore", "pipe", "pipe"] });
						var out = [];
						var err = [];
						child.stdout.on("data", function (d) {
							out.push(d);
						});
						child.stderr.on("data", function (d) {
							err.push(d);
						});
						child.on("close", function (code) {
							var o = Buffer.concat(out).toString("utf8");
							var e = Buffer.concat(err).toString("utf8");
							if (rlog) {
								rlog.info("ai-bridge", "arecord -L", { code: code, stdout: (o || "").slice(0, 4000), stderr: (e || "").slice(0, 500) });
							}
						});
					} catch (e) {
						if (rlog) {
							rlog.warn("ai-bridge", "arecord -L failed", { err: String(e && (e.stack || e.message || e)) });
						}
					}
				});
			});
		}

		// Dump who owns the Tobor ADC capture device, via /proc/asound and (if available) fuser.
		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: Dump ADC owner (/proc/asound)", WIN).events.change.on(function () {
					try {
						var fs = require("fs");
						function readText(path) {
							try {
								return fs.readFileSync(path, "utf8");
							} catch (e) {
								return "";
							}
						}

						var statusPath = "/proc/asound/card1/pcm0c/sub0/status";
						var hwParamsPath = "/proc/asound/card1/pcm0c/sub0/hw_params";
						var infoPath = "/proc/asound/card1/pcm0c/sub0/info";
						var pcmPath = "/proc/asound/pcm";
						var cardsPath = "/proc/asound/cards";
						var idPath = "/proc/asound/card1/id";

						var status = readText(statusPath);
						var hwParams = readText(hwParamsPath);
						var info = readText(infoPath);
						var pcm = readText(pcmPath);
						var cards = readText(cardsPath);
						var cardId = readText(idPath);

						// Extract owning PID if present.
						var pid = null;
						var m = (status || "").match(/owner_pid\s*:\s*(\d+)/);
						if (m && m[1]) pid = Number(m[1]);
						var cmdline = "";
						if (pid && pid > 0) {
							cmdline = readText("/proc/" + pid + "/cmdline").replace(/\u0000/g, " ").trim();
						}

						if (rlog) {
							rlog.info("ai-bridge", "adc owner", {
								cardId: (cardId || "").trim(),
								status: (status || "").trim().slice(0, 2000),
								hw_params: (hwParams || "").trim().slice(0, 2000),
								info: (info || "").trim().slice(0, 2000),
								pcm: (pcm || "").trim().slice(0, 2000),
								cards: (cards || "").trim().slice(0, 2000),
								owner_pid: pid || null,
								owner_cmdline: cmdline || "",
							});
						}
					} catch (e) {
						if (rlog) {
							rlog.warn("ai-bridge", "dump adc owner failed", { err: String(e && (e.stack || e.message || e)) });
						}
					}
				});
			});
		}

		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: Dump ADC owner (fuser)", WIN).events.change.on(function () {
					try {
						var devs = ["/dev/snd/pcmC1D0c", "/dev/snd/controlC1", "/dev/snd/timer"]; // best-effort
						var child = spawn("fuser", ["-v"].concat(devs), { stdio: ["ignore", "pipe", "pipe"] });
						var out = [];
						var err = [];
						child.stdout.on("data", function (d) {
							out.push(d);
						});
						child.stderr.on("data", function (d) {
							err.push(d);
						});
						child.on("close", function (code) {
							var o = Buffer.concat(out).toString("utf8");
							var e = Buffer.concat(err).toString("utf8");
							if (rlog) {
								rlog.info("ai-bridge", "fuser adc", { code: code, stdout: (o || "").slice(0, 2000), stderr: (e || "").slice(0, 2000) });
							}
						});
					} catch (e) {
						if (rlog) {
							rlog.warn("ai-bridge", "fuser failed", { err: String(e && (e.stack || e.message || e)) });
						}
					}
				});
			});
		}

		// Simple one-shot connectivity test.
		if (typeof Tunable.getButtonField === "function") {
			safe(function () {
				return Tunable.getButtonField("AI Bridge: Test server", WIN).events.change.on(function () {
					try {
						self._sendText("(test) hello from Jibo", "test");
					} catch (e) {
						if (rlog) {
							rlog.warn("ai-bridge", "test send failed", { err: String(e && (e.stack || e.message || e)) });
						}
					}
				});
			});
		}

		if (typeof Tunable.getNumberField === "function") {
			safe(function () {
				return Tunable.getNumberField(LABEL.recordSeconds, self.recordSeconds, 1, 15, 1, WIN).events.change.on(function (v) {
					var n = Number(v);
					if (!Number.isNaN(n)) {
						self.recordSeconds = Math.max(1, Math.min(15, Math.floor(n)));
						if (rlog) {
							rlog.info("ai-bridge", "record seconds changed", { seconds: self.recordSeconds });
						}
					}
				});
			});
		} else {
			safe(function () {
				return Tunable.getStringField(LABEL.recordSeconds, String(self.recordSeconds), WIN).events.change.on(function (v) {
					var n = Number(v);
					if (!Number.isNaN(n)) {
						self.recordSeconds = Math.max(1, Math.min(15, Math.floor(n)));
						if (rlog) {
							rlog.info("ai-bridge", "record seconds changed", { seconds: self.recordSeconds });
						}
					}
				});
			});
		}
	};

AIBridge.prototype.start = function () {
		try {
			this.setupTunables();
		} catch (e) {
			if (rlog && typeof rlog.raw === "function") {
				rlog.raw("[AI-BRIDGE] setupTunables crashed: " + String(e && (e.stack || e.message || e)));
			}
		}
		try {
			var ev = this.jibo && this.jibo.jetstream && this.jibo.jetstream.events;
			if (ev && ev.hjHeard && typeof ev.hjHeard.on === "function") {
				ev.hjHeard.on(this._onHJHeard);
			}
			if (ev && ev.globalTurnResult && typeof ev.globalTurnResult.on === "function") {
				ev.globalTurnResult.on(this._onGlobalTurnResult);
			}
			if (ev && ev.localTurnResult && typeof ev.localTurnResult.on === "function") {
				ev.localTurnResult.on(this._onLocalTurnResult);
			}
			if (rlog) {
				rlog.info("ai-bridge", "started", { mode: this.mode, serverUrl: this.serverBaseUrl, recordSeconds: this.recordSeconds });
			}
			if (rlog && typeof rlog.raw === "function") {
				rlog.raw("[AI-BRIDGE] started mode=" + this.mode + " url=" + this.serverBaseUrl);
			}
			this._installOpenHook();
		} catch (e) {
			this.skill.log && this.skill.log.warn && this.skill.log.warn("AI Bridge failed to attach listeners", e);
			if (rlog) {
				rlog.error("ai-bridge", "failed to attach listeners", { err: String(e && (e.stack || e.message || e)) });
			}
			if (rlog && typeof rlog.raw === "function") {
				rlog.raw("[AI-BRIDGE] failed to attach listeners: " + String(e && (e.stack || e.message || e)));
			}
		}
	};

AIBridge.prototype._speak = function (text) {
	var self = this;
	if (!text || !String(text).trim()) {
		return Promise.resolve();
	}

	// Keep TTS inputs conservative: some builds have fragile service-client JSON parsing
	// on long or multi-line payloads.
	try {
		text = String(text)
			.replace(/[\r\n\t]+/g, " ")
			.replace(/\s{2,}/g, " ")
			.trim();
		if (text.length > 280) {
			text = text.slice(0, 280);
		}
	} catch (e) {
		// ignore
	}

	try {
		if (rlog) {
			rlog.info("ai-bridge", "speaking", { chars: String(text).length });
		}
	} catch (e) {
		// ignore
	}

	var ret;
	try {
		ret = self.jibo.tts.speak(String(text), { mode: self.jibo.tts.TTSMode.TEXT });
	} catch (e) {
		self.skill.log && self.skill.log.warn && self.skill.log.warn("AI Bridge TTS error", e);
		if (rlog) {
			rlog.warn("ai-bridge", "tts error", { err: String(e && (e.stack || e.message || e)) });
		}
		return Promise.resolve();
	}

	return Promise.resolve(ret).catch(function (e) {
		self.skill.log && self.skill.log.warn && self.skill.log.warn("AI Bridge TTS error", e);
		if (rlog) {
			rlog.warn("ai-bridge", "tts error", { err: String(e && (e.stack || e.message || e)) });
		}
	});
};

AIBridge.prototype._handleHJHeard = function () {
	var self = this;
	self._lastHJAt = Date.now();
	// Clear any prior fallback request window.
	self._pendingTextFallback = false;
	self._offlineAudioAttempts = 0;
	if (self._audioFallbackTimer) {
		clearTimeout(self._audioFallbackTimer);
		self._audioFallbackTimer = null;
	}
	if (rlog) {
		rlog.debug("ai-bridge", "hjHeard", { mode: self.mode, enabled: self.enabled });
	}
	if (!self.enabled) {
		return;
	}
	if (self.mode !== InputMode.AUDIO) {
		return;
	}
	if (self._inFlight) {
		return;
	}

	return self._captureAndSendAudio("hjHeard")
		.then(function () {
			// done
		})
		.catch(function (e) {
			// _captureAndSendAudio already logs; keep compatibility with existing fallback behavior
			var msg = String(e && (e.stack || e.message || e));
			if (isMicBusyError(msg)) {
				self._scheduleOfflineAudioFallback("micBusyAfterHJ", 1600);
			}
			self._pendingTextFallback = true;
		});
};

AIBridge.prototype._handleTurnResult = function (data, eventName) {
	var self = this;
	if (!self.enabled) {
		return;
	}
	if (rlog) {
		try {
			rlog.debug("ai-bridge", "turn result", { event: eventName });
		} catch (e) {
			// ignore
		}
	}
	// Normal behavior: only send ASR in TEXT mode.
	// Fallback behavior: if AUDIO failed during this HJ window, allow a one-shot
	// ASR send even though the mode is AUDIO.
	if (self.mode !== InputMode.TEXT && !self._pendingTextFallback) {
		return;
	}
	if (!self._allowAnyTextNoHJ && Date.now() - self._lastHJAt > self._hjWindowMs) {
		return;
	}

	var text = extractAsrText(data);
	if (!text) {
		if (rlog) {
			try {
				var t = typeof data;
				var keys = data && typeof data === "object" ? Object.keys(data).slice(0, 25) : [];
				rlog.debug("ai-bridge", "turn result had no text", { event: eventName, type: t, keys: keys });
			} catch (e) {
				// ignore
			}
		}
		return;
	}
	text = String(text);
	if (!text.trim()) {
		return;
	}
	if (isCloudAsrFailureText(text)) {
		if (rlog) {
			rlog.warn("ai-bridge", "ignoring cloud ASR error text", { event: eventName, text: text.slice(0, 220) });
		}
		self._scheduleOfflineAudioFallback("cloudAsrErrorText:" + String(eventName || "turnResult"), 1400);
		return;
	}

	// Deduplicate rapid double-emits (some builds fire both local & global).
	var now = Date.now();
	if (self._lastSentText === text && now - self._lastSentAt < 2000) {
		if (rlog) {
			rlog.debug("ai-bridge", "deduped transcript", { event: eventName });
		}
		return;
	}
	self._lastSentText = text;
	self._lastSentAt = now;

	if (rlog) {
		rlog.info("ai-bridge", "asr text", { event: eventName, text: String(text).slice(0, 160) });
	}
	if (self._inFlight) {
		return;
	}

	return self._sendText(text, "asr:" + String(eventName || "turnResult"));
};

AIBridge.prototype._sendText = function (text, source) {
	var self = this;
	if (!text) {
		return Promise.resolve();
	}
	if (self._inFlight) {
		return Promise.resolve();
	}

	self._inFlight = true;
	self._pendingTextFallback = false;

	var t0 = Date.now();
	var url = self.serverBaseUrl.replace(/\/+$/, "") + "/v1/chat/text";
	if (rlog) {
		rlog.info("ai-bridge", "sending text", {
			source: source || "text",
			chars: String(text).length,
			url: url,
			text: String(text).slice(0, 160),
		});
	}

	return httpJsonPost(url, { text: text })
		.then(function (resp) {
			if (rlog) {
				rlog.info("ai-bridge", "text request complete", { ms: Date.now() - t0, ok: !!(resp && resp.reply) });
			}
			if (resp && resp.reply) {
				return self._speak(resp.reply);
			}
		})
		.catch(function (e) {
			self.skill.log && self.skill.log.warn && self.skill.log.warn("AI Bridge text mode error", e && (e.stack || e.message || e));
			if (rlog) {
				rlog.warn("ai-bridge", "text mode error", { err: String(e && (e.stack || e.message || e)) });
			}
		})
		.then(function () {
			self._inFlight = false;
		});
};

exports.InputMode = InputMode;
exports.AIBridge = AIBridge;

exports.initAIBridge = function initAIBridge(skill, jibo) {
	try {
		var bridge = new AIBridge(skill, jibo);
		bridge.start();
		return bridge;
	} catch (e) {
		skill && skill.log && skill.log.warn && skill.log.warn("AI Bridge init failed", e);
		return null;
	}
};
