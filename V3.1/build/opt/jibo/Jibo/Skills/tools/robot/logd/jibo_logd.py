#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""jibo_logd.py

Tiny logging daemon for old BusyBox environments.
- Python 2.7 compatible
- Listens on UDP (default 127.0.0.1:15140)
- Appends newline-delimited logs to a file (default /tmp/jibo-skills.log)
- Optional daemonize + pidfile

Protocol:
- UDP payload may be plain text (written as-is)
- OR JSON object with optional fields: tag, level, msg, data

Examples:
  echo '{"tag":"menu","level":"info","msg":"hello"}' | nc -u -w1 127.0.0.1 15140
"""

from __future__ import print_function

import argparse
import datetime
import errno
import json
import os
import signal
import socket
import sys
import time

DEFAULT_HOST = '127.0.0.1'
DEFAULT_PORT = 15140
DEFAULT_LOGFILE = '/tmp/jibo-skills.log'
DEFAULT_MAX_BYTES = 2 * 1024 * 1024
DEFAULT_BACKUPS = 3


class Logd(object):
    def __init__(self, host, port, logfile, max_bytes, backups, flush_every):
        self.host = host
        self.port = port
        self.logfile = logfile
        self.max_bytes = max_bytes
        self.backups = backups
        self.flush_every = flush_every

        self._sock = None
        self._stop = False
        self._line_count = 0

    def stop(self, *_args):
        self._stop = True

    def _ensure_parent_dir(self):
        parent = os.path.dirname(self.logfile)
        if parent and not os.path.isdir(parent):
            try:
                os.makedirs(parent)
            except OSError as e:
                if e.errno != errno.EEXIST:
                    raise

    def _rotate_if_needed(self):
        if self.max_bytes <= 0:
            return
        try:
            st = os.stat(self.logfile)
        except OSError:
            return
        if st.st_size < self.max_bytes:
            return

        # Rotate: logfile -> logfile.1 -> logfile.2 ...
        for i in range(self.backups, 0, -1):
            src = self.logfile + ('' if i == 0 else '.%d' % i)
            dst = self.logfile + '.%d' % (i + 1)
            if i == self.backups:
                # drop oldest
                try:
                    os.unlink(self.logfile + '.%d' % (i + 1))
                except OSError:
                    pass
            try:
                if os.path.exists(src):
                    os.rename(src, dst)
            except OSError:
                pass

        try:
            os.rename(self.logfile, self.logfile + '.1')
        except OSError:
            pass

    def _format_line(self, payload, addr):
        ts = datetime.datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S.%fZ')
        src = '%s:%s' % (addr[0], addr[1])

        txt = payload.strip()
        if not txt:
            return None

        if txt.startswith('{') and txt.endswith('}'):
            try:
                obj = json.loads(txt)
                tag = obj.get('tag', 'skill')
                level = obj.get('level', 'info')
                msg = obj.get('msg', '')
                data = obj.get('data', None)
                if data is not None:
                    try:
                        data_txt = json.dumps(data, separators=(',', ':'), sort_keys=True)
                    except Exception:
                        data_txt = repr(data)
                    return '%s [%s] %s %s %s\n' % (ts, level, tag, msg, data_txt)
                return '%s [%s] %s %s\n' % (ts, level, tag, msg)
            except Exception:
                # fall back to raw
                pass

        return '%s [info] raw %s %s\n' % (ts, src, txt)

    def serve_forever(self):
        self._ensure_parent_dir()

        self._sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind((self.host, self.port))
        self._sock.settimeout(0.5)

        f = None
        try:
            f = open(self.logfile, 'a')
            while not self._stop:
                try:
                    data, addr = self._sock.recvfrom(65535)
                except socket.timeout:
                    continue
                except socket.error:
                    continue

                try:
                    if isinstance(data, bytes):
                        try:
                            payload = data.decode('utf-8', 'replace')
                        except Exception:
                            payload = str(data)
                    else:
                        payload = str(data)
                except Exception:
                    continue

                line = self._format_line(payload, addr)
                if not line:
                    continue

                self._rotate_if_needed()
                try:
                    f.write(line)
                    self._line_count += 1
                    if self.flush_every > 0 and (self._line_count % self.flush_every) == 0:
                        try:
                            f.flush()
                            os.fsync(f.fileno())
                        except Exception:
                            pass
                except Exception:
                    # best effort: reopen file if it moved/rotated
                    try:
                        f.close()
                    except Exception:
                        pass
                    try:
                        f = open(self.logfile, 'a')
                    except Exception:
                        time.sleep(0.25)
        finally:
            try:
                if f:
                    f.flush()
                    f.close()
            except Exception:
                pass
            try:
                if self._sock:
                    self._sock.close()
            except Exception:
                pass


def daemonize(pidfile):
    # Double-fork daemonize (POSIX)
    try:
        pid = os.fork()
        if pid > 0:
            os._exit(0)
    except OSError:
        raise

    os.setsid()

    try:
        pid = os.fork()
        if pid > 0:
            os._exit(0)
    except OSError:
        raise

    # Redirect stdio
    sys.stdout.flush()
    sys.stderr.flush()
    si = open('/dev/null', 'r')
    so = open('/dev/null', 'a+')
    se = open('/dev/null', 'a+')
    os.dup2(si.fileno(), sys.stdin.fileno())
    os.dup2(so.fileno(), sys.stdout.fileno())
    os.dup2(se.fileno(), sys.stderr.fileno())

    if pidfile:
        try:
            with open(pidfile, 'w') as pf:
                pf.write(str(os.getpid()))
        except Exception:
            pass


def main(argv):
    ap = argparse.ArgumentParser(description='Jibo Skills UDP log daemon')
    ap.add_argument('--host', default=os.environ.get('JIBO_LOGD_HOST', DEFAULT_HOST))
    ap.add_argument('--port', type=int, default=int(os.environ.get('JIBO_LOGD_PORT', str(DEFAULT_PORT))))
    ap.add_argument('--logfile', default=os.environ.get('JIBO_LOGD_FILE', DEFAULT_LOGFILE))
    ap.add_argument('--max-bytes', type=int, default=int(os.environ.get('JIBO_LOGD_MAX_BYTES', str(DEFAULT_MAX_BYTES))))
    ap.add_argument('--backups', type=int, default=int(os.environ.get('JIBO_LOGD_BACKUPS', str(DEFAULT_BACKUPS))))
    ap.add_argument('--flush-every', type=int, default=int(os.environ.get('JIBO_LOGD_FLUSH_EVERY', '1')))
    ap.add_argument('--daemonize', action='store_true')
    ap.add_argument('--pidfile', default=os.environ.get('JIBO_LOGD_PIDFILE', '/tmp/jibo-skills-logd.pid'))

    args = ap.parse_args(argv)

    logd = Logd(args.host, args.port, args.logfile, args.max_bytes, args.backups, args.flush_every)

    signal.signal(signal.SIGTERM, logd.stop)
    signal.signal(signal.SIGINT, logd.stop)

    if args.daemonize:
        daemonize(args.pidfile)

    logd.serve_forever()
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
