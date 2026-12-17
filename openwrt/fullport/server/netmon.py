# -*- coding: utf-8 -*-
"""连接与流量观测（只读 · 零外部命令 · 零写操作到 /proc）。

主包红线：只观测 · 不封禁 · 不改防火墙 · 不自动处置。
本模块只做四件事：
  1. 读 /proc/net/nf_conntrack（host + 各容器 netns）拿连接与双向字节计数；
  2. 读 /proc/net/{tcp,tcp6,udp,udp6}（各 netns）把五元组映射到 socket inode；
  3. 扫 /proc/*/fd 把 inode 映射到进程，再读 comm / cgroup 认容器；
  4. 用相邻两次快照的字节差算实时速率，并把增量按 5 分钟桶累加进 netmon.db。

不执行任何系统命令、不写 /proc、不碰防火墙、不产生任何处置动作。
容器名只从 docker 根目录的 config.v2.json 只读解析，⛔ 不调 docker CLI。
「疑似异常 / 威胁」只复用 events 表已有的 scan / attack 判定做交叉，
⛔ 不做任何启发式猜测、不新增判定口径。

非 root / 读不到 conntrack 时降级为「按套接字推断」，接口照常返回 200，
并在 cap.reason 里写明降级原因，绝不 500。
"""
import os
import re
import time
import struct
import socket
import sqlite3
import threading

try:                                    # 非 POSIX 平台（本地自检 / Windows）降级
    import fcntl
except ImportError:                     # pragma: no cover
    fcntl = None

from geoip import is_private            # noqa: E402

SAMPLE_INTERVAL = 2.0                   # 采样间隔（秒）
BUCKET = 300                            # 用量落库桶宽（5 分钟）
IFACE_KIND = "__iface__"                # 网卡计数用量行（不进进程明细，只进总量柱图）
PROC_TTL = 30.0                         # 进程 / 容器名缓存有效期
IFACE_TTL = 30.0                        # 本机地址与网卡缓存有效期
VERDICT_TTL = 15.0                      # events 判定交叉的刷新间隔
VERDICT_WINDOW = 7 * 86400              # 判定交叉窗口：最近 7 天
MAX_ENTRIES = 6000                      # 单次快照的连接上限（防内存膨胀）
MAX_ROWS = 400                          # 单次返回的连接行上限
SIOCGIFADDR = 0x8915

WEB_PORTS = frozenset((80, 443, 8080, 8443, 8000, 8888))
DOCKER_ROOTS = ("/vol1/docker", "/var/lib/docker", "/var/lib/docker-ce",
                "/data/docker", "/mnt/docker")

# /proc/net/tcp 的 st 字段（十六进制）→ 状态名
TCP_STATE = {
    "01": "ESTABLISHED", "02": "SYN_SENT", "03": "SYN_RECV",
    "04": "FIN_WAIT1", "05": "FIN_WAIT2", "06": "TIME_WAIT",
    "07": "CLOSE", "08": "CLOSE_WAIT", "09": "LAST_ACK",
    "0A": "LISTEN", "0B": "CLOSING",
}
# conntrack 行里的 key=value，按出现顺序切原始方向 / 应答方向两组
CT_RE = re.compile(r"\b(src|dst|sport|dport|packets|bytes)=([^\s]+)")
# cgroup v2: 0::/system.slice/docker-<64hex>.scope
# cgroup v1: 9:devices:/docker/<64hex>
CID_RE = re.compile(r"(?:docker-|cri-containerd-|libpod-|/docker/|/kubepods[^/]*/[^/]*/)([0-9a-f]{64})")

RANGE_TABLE = {
    "1h": (3600, 300), "6h": (21600, 300), "24h": (86400, 3600),
    "today": (None, 3600), "7d": (7 * 86400, 21600), "30d": (30 * 86400, 86400),
}


def _norm6(ip):
    """把 ::ffff:1.2.3.4 归一成 1.2.3.4，方便与 conntrack 的 v4 五元组对上。"""
    if ip and ip.startswith("::ffff:") and ip.count(".") == 3:
        return ip[7:]
    return ip


def _hexip(h, v6):
    try:
        if v6:
            words = [int(h[i:i + 8], 16) for i in range(0, 32, 8)]
            raw = b"".join(struct.pack("<I", w) for w in words)
            return _norm6(socket.inet_ntop(socket.AF_INET6, raw))
        n = int(h, 16)
        return "%d.%d.%d.%d" % (n & 0xFF, (n >> 8) & 0xFF,
                                (n >> 16) & 0xFF, (n >> 24) & 0xFF)
    except Exception:
        return ""


def _read(path):
    """读文本，失败返回 ("", 原因)。绝不抛异常。"""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read(), ""
    except Exception as e:
        return "", "%s: %s" % (type(e).__name__, e)


def _docker_root():
    for root in DOCKER_ROOTS:
        if os.path.isdir("%s/containers" % root):
            return root
    return ""


class NetMon(object):
    """连接 / 进程 / 流量观测。全部只读。"""

    def __init__(self, var_dir, geo=None, store=None, log=None, keep_days=30,
                 interval=SAMPLE_INTERVAL):
        self.var_dir = var_dir
        self.geo = geo
        self.store = store
        self.log = log or (lambda msg: None)
        self.keep_days = int(keep_days or 30)
        self.interval = float(interval or SAMPLE_INTERVAL)
        self.db_path = os.path.join(var_dir, "netmon.db")
        self.lock = threading.RLock()
        self.stop_evt = threading.Event()
        self._thread = None
        self.snap = None                    # 最近一次构建好的快照
        self.snap_ts = 0.0
        self._prev = {}                     # key -> (up, down)
        self._prev_ts = 0.0
        self._ifstat_prev = {}              # 网卡名 -> (rx_bytes, tx_bytes)，治本用量基准
        self._inode_pid = {}
        self._proc_cache = {}               # pid -> (ts, info)
        self._ct_cache = {}                 # cid -> (ts, (name, image))
        self._sock = {}                     # netns -> {五元组: (inode, state)}
        self._lip = set()
        self._lip_ts = 0.0
        self._ifaces = []
        self._iface_ts = 0.0
        self._vd = {}
        self._vd_ts = 0.0
        self._docker_root = ""
        self._docker_root_ts = 0.0
        self.cap = self._probe()
        self.errors = 0
        self.last_error = ""
        self._conn = None
        try:
            os.makedirs(var_dir, exist_ok=True)
            self._conn = sqlite3.connect(self.db_path, check_same_thread=False,
                                         timeout=15)
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
            self._init_db()
        except Exception as e:
            self.last_error = "netmon db: %s" % e
            self.log("netmon db error: %s" % e)

    # ---------------- 能力探测 ----------------
    def _probe(self):
        cap = {"conntrack": False, "sockets": False, "procs": False,
               "root": False, "reason": "", "conntrack_path": "",
               "docker_root": "", "euid": os.geteuid() if hasattr(os, "geteuid") else -1}
        ct, err = _read("/proc/net/nf_conntrack")
        if ct:
            cap["conntrack"] = True
            cap["conntrack_path"] = "/proc/net/nf_conntrack"
        else:
            cap["reason"] = "读不到 /proc/net/nf_conntrack（%s）" % (err or "文件不存在")
        tcp, err2 = _read("/proc/net/tcp")
        cap["sockets"] = bool(tcp)
        if not cap["sockets"]:
            cap["reason"] = (cap["reason"] + "；" if cap["reason"] else "") + \
                "读不到 /proc/net/tcp（%s）" % (err2 or "文件不存在")
        try:
            cap["procs"] = bool(os.listdir("/proc/1/fd"))
        except Exception:
            cap["procs"] = False
        cap["root"] = bool(cap["euid"] == 0)
        if not cap["conntrack"] and cap["sockets"]:
            cap["reason"] += "；已降级为「按套接字推断」，实时速率与流量用量不可用"
        return cap

    def _init_db(self):
        self._conn.executescript("""
        CREATE TABLE IF NOT EXISTS usage (
            bucket INTEGER NOT NULL,
            name   TEXT    NOT NULL,
            kind   TEXT    NOT NULL,
            up     INTEGER NOT NULL DEFAULT 0,
            down   INTEGER NOT NULL DEFAULT 0,
            conns  INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (bucket, name, kind)
        );
        CREATE INDEX IF NOT EXISTS idx_usage_bucket ON usage(bucket);
        """)

    # ---------------- 缓存型只读采集 ----------------
    def local_ips(self):
        now = time.time()
        if self._lip and now - self._lip_ts < IFACE_TTL:
            return self._lip
        ips = {"127.0.0.1", "::1"}
        if fcntl is not None:
            s = None
            try:
                s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                for _, name in socket.if_nameindex():
                    try:
                        req = struct.pack("256s", name[:15].encode("utf-8"))
                        res = fcntl.ioctl(s.fileno(), SIOCGIFADDR, req)
                        ips.add(socket.inet_ntoa(res[20:24]))
                    except Exception:
                        continue
            except Exception:
                pass
            finally:
                if s is not None:
                    try:
                        s.close()
                    except Exception:
                        pass
        text, _ = _read("/proc/net/if_inet6")
        for line in text.splitlines():
            p = line.split()
            if len(p) < 4:
                continue
            try:
                ips.add(_norm6(socket.inet_ntop(socket.AF_INET6,
                                                bytes.fromhex(p[0]))))
            except Exception:
                continue
        self._lip = ips
        self._lip_ts = now
        return ips

    def ifaces(self):
        now = time.time()
        if self._ifaces and now - self._iface_ts < IFACE_TTL:
            return self._ifaces
        out = []
        text, _ = _read("/proc/net/dev")
        for line in text.splitlines()[2:]:
            if ":" not in line:
                continue
            name, _, rest = line.partition(":")
            n = rest.split()
            if len(n) < 9:
                continue
            try:
                out.append({"name": name.strip(), "rx": int(n[0]), "tx": int(n[8])})
            except (TypeError, ValueError):
                continue
        self._ifaces = out
        self._iface_ts = now
        return out

    def docker_root(self):
        now = time.time()
        if now - self._docker_root_ts < 120:
            return self._docker_root
        self._docker_root = _docker_root()
        self._docker_root_ts = now
        return self._docker_root

    def container(self, cid):
        """只读 config.v2.json 拿容器名与镜像；⛔ 不调 docker CLI。"""
        now = time.time()
        hit = self._ct_cache.get(cid)
        if hit and now - hit[0] < PROC_TTL:
            return hit[1]
        root = self.docker_root()
        val = ("", "")
        if root:
            text, _ = _read("%s/containers/%s/config.v2.json" % (root, cid))
            if text:
                try:
                    import json
                    cfg = json.loads(text)
                    name = str((cfg.get("Name") or "")).lstrip("/")
                    image = str(((cfg.get("Config") or {}).get("Image")) or "")
                    val = (name, image)
                except Exception:
                    val = ("", "")
        self._ct_cache[cid] = (now, val)
        return val

    def proc_info(self, pid):
        now = time.time()
        hit = self._proc_cache.get(pid)
        if hit and now - hit[0] < PROC_TTL:
            return hit[1]
        comm, _ = _read("/proc/%d/comm" % pid)
        comm = comm.strip()
        cg, _ = _read("/proc/%d/cgroup" % pid)
        m = CID_RE.search(cg)
        cid = m.group(1) if m else ""
        name, image = self.container(cid) if cid else ("", "")
        info = {"pid": pid, "comm": comm, "cid": cid,
                "container": name, "image": image,
                "kind": "container" if name else "process",
                "name": name or comm or ("pid-%d" % pid)}
        self._proc_cache[pid] = (now, info)
        return info

    # ---------------- 一次性扫描 ----------------
    def _scan_procs(self):
        """扫 /proc/*/fd 建立 socket inode → pid，并按 netns 归类代表进程。"""
        inode_pid = {}
        netns_pid = {}
        try:
            names = os.listdir("/proc")
        except Exception:
            return inode_pid, netns_pid
        for name in names:
            if not name.isdigit():
                continue
            pid = int(name)
            try:
                ns = os.readlink("/proc/%s/ns/net" % name)
            except Exception:
                ns = ""
            if ns and ns not in netns_pid:
                netns_pid[ns] = pid
            fd_dir = "/proc/%s/fd" % name
            try:
                fds = os.listdir(fd_dir)
            except Exception:
                continue
            for fd in fds:
                try:
                    target = os.readlink(os.path.join(fd_dir, fd))
                except Exception:
                    continue
                if target.startswith("socket:[") and target.endswith("]"):
                    inode_pid[target[8:-1]] = pid
        return inode_pid, netns_pid

    def _parse_sock(self, text, proto, netns, table, listen):
        for line in text.splitlines()[1:]:
            p = line.split()
            if len(p) < 10:
                continue
            try:
                la, lp = p[1].split(":")
                ra, rp = p[2].split(":")
                st = p[3].upper()
                inode = p[9]
                lport, rport = int(lp, 16), int(rp, 16)
            except Exception:
                continue
            if not inode or inode == "0":
                continue
            v6 = proto.endswith("6")
            base = proto[:-1] if v6 else proto
            lip, rip = _hexip(la, v6), _hexip(ra, v6)
            if not lip:
                continue
            if st == "0A":
                listen.setdefault(netns, set()).add(lport)
                continue
            if not rip or rport == 0:
                continue
            table.setdefault(netns, {})[(base, lip, lport, rip, rport)] = (inode, st)

    def _parse_ct(self, text, netns, out):
        for line in text.splitlines():
            p = line.split()
            if len(p) < 5 or p[0] not in ("ipv4", "ipv6"):
                continue
            proto = p[2].lower()
            if proto not in ("tcp", "udp"):
                continue
            state = p[5] if len(p) > 5 and "=" not in p[5] else ""
            kv = CT_RE.findall(line)
            if len(kv) < 6:
                continue
            d0 = dict(kv[0:6])
            d1 = dict(kv[6:12]) if len(kv) >= 12 else {}
            try:
                osrc = _norm6(d0.get("src", ""))
                odst = _norm6(d0.get("dst", ""))
                osport = int(d0.get("sport", "0"))
                odport = int(d0.get("dport", "0"))
                ob = int(d0.get("bytes", "0"))
            except (TypeError, ValueError):
                continue
            if not osrc or not odst or not osport or not odport:
                continue
            try:
                rb = int(d1.get("bytes", "0")) if d1 else 0
                rsrc = _norm6(d1.get("src", "")) if d1 else ""
                rdst = _norm6(d1.get("dst", "")) if d1 else ""
                rsport = int(d1.get("sport", "0")) if d1 else 0
                rdport = int(d1.get("dport", "0")) if d1 else 0
            except (TypeError, ValueError):
                rb, rsrc, rdst, rsport, rdport = 0, "", "", 0, 0
            out.append({"netns": netns, "proto": proto, "state": state,
                        "osrc": osrc, "osport": osport,
                        "odst": odst, "odport": odport, "ob": ob,
                        "rsrc": rsrc, "rsport": rsport,
                        "rdst": rdst, "rdport": rdport, "rb": rb})
            if len(out) >= MAX_ENTRIES:
                return

    def _collect(self):
        """一次全量只读采集：conntrack + 套接字表 + 进程映射。"""
        inode_pid, netns_pid = self._scan_procs()
        self._inode_pid = inode_pid
        sock, listen, cts = {}, {}, []
        for ns, pid in netns_pid.items():
            base = "/proc/%d/net" % pid
            for fn, proto in (("tcp", "tcp"), ("tcp6", "tcp6"),
                              ("udp", "udp"), ("udp6", "udp6")):
                # 显式用正斜杠：/proc 路径在 Linux 上恒为 '/',不随平台分隔符变化
                text, _ = _read("%s/%s" % (base, fn))
                if text:
                    self._parse_sock(text, proto, ns, sock, listen)
            text, _ = _read("%s/nf_conntrack" % base)
            if text:
                self._parse_ct(text, ns, cts)
        self._sock = sock
        self._listen = listen
        return cts, sock, listen

    # ---------------- 进程归属 ----------------
    def _find_socket(self, netns, proto, lip, lport, rip, rport, e):
        """按原始 / 应答两组五元组双向尝试，容忍 SNAT / DNAT 造成的地址差。"""
        cands = [(lip, lport, rip, rport), (rip, rport, lip, lport)]
        if e["rsrc"]:
            cands.append((e["rsrc"], e["rsport"], e["rdst"], e["rdport"]))
            cands.append((e["rdst"], e["rdport"], e["rsrc"], e["rsport"]))
        tables = []
        own = self._sock.get(netns)
        if own:
            tables.append(own)
        for ns, t in self._sock.items():
            if ns != netns and t:
                tables.append(t)
        for t in tables:
            for c in cands:
                hit = t.get((proto, c[0], c[1], c[2], c[3]))
                if hit:
                    return hit
        return None

    def _attrib(self, inode):
        pid = self._inode_pid.get(inode)
        if not pid:
            return {"pid": 0, "comm": "", "cid": "", "container": "", "image": "",
                    "kind": "unknown", "name": "未知进程"}
        info = self.proc_info(pid)
        if not info.get("name"):
            info = dict(info)
            info["name"] = "未知进程"
            info["kind"] = "unknown"
        return info

    # ---------------- 快照构建 ----------------
    def sample(self):
        """采一次样并重建快照；返回是否成功。"""
        now = time.time()
        try:
            cts, sock, listen = self._collect()
            entries = self._from_conntrack(cts, now)
            if not entries and sock:
                entries = self._from_sockets(sock, listen, now)
            snap = self._build(entries, now)
        except Exception as e:
            self.errors += 1
            self.last_error = "%s: %s" % (type(e).__name__, e)
            self.log("netmon sample error: %s" % self.last_error)
            return False
        with self.lock:
            self._prev_ts = now
            self.snap = snap
            self.snap_ts = now
        self._accumulate(snap)
        self._accumulate_ifaces(now)
        return True

    def _from_conntrack(self, cts, now):
        # 「本机地址」= 网卡地址 ∪ 各 netns 套接字表里出现过的本地地址。
        # 只看网卡会漏掉容器 netns（172.18.0.x 之类），那些连接会被误判成转发。
        local = set(self.local_ips())
        for table in self._sock.values():
            for key in table:
                local.add(key[1])
        out = []
        dt = max(0.001, now - self._prev_ts) if self._prev_ts else 0.0
        prev = self._prev
        cur = {}
        for e in cts:
            if e["osrc"] in local:
                dirn, lip, lport, rip, rport = "out", e["osrc"], e["osport"], e["odst"], e["odport"]
                up, down = e["ob"], e["rb"]
            elif e["odst"] in local:
                dirn, lip, lport, rip, rport = "in", e["odst"], e["odport"], e["osrc"], e["osport"]
                up, down = e["rb"], e["ob"]
            else:
                dirn, lip, lport, rip, rport = "fwd", e["osrc"], e["osport"], e["odst"], e["odport"]
                up, down = e["ob"], e["rb"]
            key = (e["netns"], e["proto"], e["osrc"], e["osport"], e["odst"], e["odport"])
            cur[key] = (up, down)
            du = dd = 0
            if dt > 0 and key in prev:
                pu, pd = prev[key]
                if up >= pu and down >= pd:
                    du, dd = up - pu, down - pd
            hit = self._find_socket(e["netns"], e["proto"], lip, lport, rip, rport, e)
            inode, _st = hit if hit else ("", "")
            info = self._attrib(inode) if inode else self._attrib("")
            out.append({
                "proto": e["proto"], "dir": dirn, "basis": "conntrack",
                "lip": lip, "lport": lport, "rip": rip, "rport": rport,
                "state": e["state"] or "UNKNOWN",
                "up": up, "down": down,
                "du": du, "dd": dd,
                "up_rate": du / dt if dt > 0 else 0.0,
                "down_rate": dd / dt if dt > 0 else 0.0,
                "proc": info,
            })
        self._prev = cur
        return out

    def _from_sockets(self, sock, listen, now):
        """conntrack 不可读时的降级：只有连接与进程，没有字节与速率。"""
        out = []
        for ns, table in sock.items():
            ports = listen.get(ns, set())
            for (proto, lip, lport, rip, rport), (inode, st) in table.items():
                dirn = "in" if lport in ports else "out"
                out.append({
                    "proto": proto, "dir": dirn, "basis": "socket",
                    "lip": lip, "lport": lport, "rip": rip, "rport": rport,
                    "state": TCP_STATE.get(st, st),
                    "up": 0, "down": 0, "du": 0, "dd": 0,
                    "up_rate": 0.0, "down_rate": 0.0,
                    "proc": self._attrib(inode),
                })
                if len(out) >= MAX_ENTRIES:
                    return out
        return out

    def _verdicts(self, ips):
        now = time.time()
        if self.store is None:
            return {}
        if now - self._vd_ts >= VERDICT_TTL or not self._vd:
            try:
                self._vd = self.store.ip_verdicts(ips, now - VERDICT_WINDOW)
            except Exception as e:
                self.log("netmon verdict error: %s" % e)
                self._vd = {}
            self._vd_ts = now
        return self._vd

    def _build(self, entries, now):
        """把逐连接条目聚合成「谁在占流量」与「连接明细」两张表。"""
        ips = sorted({e["rip"] for e in entries if e["rip"] and not is_private(e["rip"])})
        vd = self._verdicts(ips)
        agg = {}
        procs = {}
        for e in entries:
            pr = e["proc"]
            pname, pkind, pid = pr["name"], pr["kind"], pr["pid"]
            rate = e["up_rate"] + e["down_rate"]
            pk = (pname, pkind)
            pg = procs.setdefault(pk, {"name": pname, "kind": pkind, "pid": pid,
                                       "comm": pr["comm"], "container": pr["container"],
                                       "image": pr["image"], "conns": 0,
                                       "up_rate": 0.0, "down_rate": 0.0,
                                       "up": 0, "down": 0})
            pg["conns"] += 1
            pg["up_rate"] += e["up_rate"]
            pg["down_rate"] += e["down_rate"]
            pg["up"] += e["up"]
            pg["down"] += e["down"]
            if not pg["pid"] and pid:
                pg["pid"] = pid
            dirn = "lan" if is_private(e["rip"]) else e["dir"]
            ck = (e["proto"], dirn, e["rip"], e["rport"], pname, pkind)
            row = agg.get(ck)
            if row is None:
                verdict = vd.get(e["rip"], "")
                row = agg[ck] = {
                    "proto": e["proto"], "dir": dirn, "basis": e["basis"],
                    "lip": e["lip"], "lport": e["lport"],
                    "rip": e["rip"], "rport": e["rport"],
                    "state": e["state"], "conns": 0,
                    "up": 0, "down": 0, "du": 0, "dd": 0,
                    "up_rate": 0.0, "down_rate": 0.0, "rate": 0.0,
                    "proc": pname, "pid": pid, "kind": pkind,
                    "comm": pr["comm"], "container": pr["container"],
                    "image": pr["image"],
                    "verdict": verdict,
                    "scope": "", "geo": "",
                }
            row["conns"] += 1
            row["up"] += e["up"]
            row["down"] += e["down"]
            row["du"] += e["du"]
            row["dd"] += e["dd"]
            row["up_rate"] += e["up_rate"]
            row["down_rate"] += e["down_rate"]
            if rate >= row["rate"]:
                row["rate"] = rate
                row["lip"], row["lport"] = e["lip"], e["lport"]
                row["state"] = e["state"]
        rows = []
        for row in agg.values():
            row["rate"] = row["up_rate"] + row["down_rate"]
            row["active"] = row["rate"] > 0
            row["category"] = "Web" if (row["rport"] in WEB_PORTS or
                                        row["lport"] in WEB_PORTS) else "其他"
            row["laddr"] = "%s:%d" % (row["lip"], row["lport"])
            row["raddr"] = "%s:%d" % (row["rip"], row["rport"])
            g = self.geo.lookup(row["rip"]) if self.geo is not None else None
            if g:
                row["scope"] = g.get("scope") or ""
                row["geo"] = "局域网" if g.get("scope") == "private" else (g.get("label") or "")
            else:
                row["geo"] = "局域网" if is_private(row["rip"]) else ""
            row["up_rate"] = round(row["up_rate"], 1)
            row["down_rate"] = round(row["down_rate"], 1)
            row["rate"] = round(row["rate"], 1)
            rows.append(row)
        rows.sort(key=lambda r: (-r["rate"], -r["conns"], r["raddr"]))
        plist = []
        for pg in procs.values():
            pg["rate"] = round(pg["up_rate"] + pg["down_rate"], 1)
            pg["up_rate"] = round(pg["up_rate"], 1)
            pg["down_rate"] = round(pg["down_rate"], 1)
            pg["idle"] = pg["rate"] <= 0
            plist.append(pg)
        plist.sort(key=lambda p: (-p["rate"], -p["conns"], p["name"]))
        total_rate = sum(p["rate"] for p in plist) or 0.0
        for p in plist:
            p["share"] = round(p["rate"] / total_rate, 4) if total_rate > 0 else 0.0
        counts = {
            "all": len(rows),
            "active": sum(1 for r in rows if r["active"]),
            "suspect": sum(1 for r in rows if r["verdict"] == "scan"),
            "threat": sum(1 for r in rows if r["verdict"] == "attack"),
            "conns": sum(r["conns"] for r in rows),
        }
        return {
            "ts": now, "rows": rows, "procs": plist, "counts": counts,
            "total_rate": round(total_rate, 1),
            "total_up_rate": round(sum(p["up_rate"] for p in plist), 1),
            "total_down_rate": round(sum(p["down_rate"] for p in plist), 1),
            "cap": dict(self.cap),
            "ifaces": self.ifaces(),
            "verdict_window_days": VERDICT_WINDOW // 86400,
        }

    # ---------------- 用量落库 ----------------
    def _accumulate(self, snap):
        if self._conn is None or not self.cap.get("conntrack"):
            return
        bucket = int(snap["ts"] // BUCKET) * BUCKET
        rows = []
        # 逐连接增量按进程汇总后写入，避免把累计字节重复计入
        acc = {}
        for r in snap["rows"]:
            if not r["du"] and not r["dd"]:
                continue
            key = (r["proc"], r["kind"])
            a = acc.setdefault(key, [0, 0, 0])
            a[0] += r["du"]
            a[1] += r["dd"]
            a[2] += r["conns"]
        for (name, kind), (du, dd, n) in acc.items():
            rows.append((bucket, name, kind, du, dd, n))
        if not rows:
            return
        try:
            with self.lock:
                try:
                    self._conn.executemany(
                        "INSERT INTO usage(bucket,name,kind,up,down,conns) "
                        "VALUES(?,?,?,?,?,?) ON CONFLICT(bucket,name,kind) DO UPDATE SET "
                        "up=up+excluded.up, down=down+excluded.down, conns=excluded.conns",
                        rows)
                except sqlite3.OperationalError:
                    # 老版本 SQLite 没有 upsert：退回「读改写」
                    for b, name, kind, du, dd, n in rows:
                        cur = self._conn.execute(
                            "SELECT up,down FROM usage WHERE bucket=? AND name=? AND kind=?",
                            (b, name, kind)).fetchone()
                        if cur:
                            self._conn.execute(
                                "UPDATE usage SET up=?,down=?,conns=? "
                                "WHERE bucket=? AND name=? AND kind=?",
                                (cur[0] + du, cur[1] + dd, n, b, name, kind))
                        else:
                            self._conn.execute(
                                "INSERT INTO usage(bucket,name,kind,up,down,conns) "
                                "VALUES(?,?,?,?,?,?)", (b, name, kind, du, dd, n))
                self._conn.commit()
        except Exception as e:
            self.last_error = "netmon usage: %s" % e
            self.log("netmon usage error: %s" % e)
        self._cleanup()

    def _cleanup(self):
        if self._conn is None:
            return
        try:
            cut = int(time.time()) - self.keep_days * 86400
            with self.lock:
                self._conn.execute("DELETE FROM usage WHERE bucket < ?", (cut,))
                self._conn.commit()
        except Exception:
            pass

    # ---------------- 网卡计数用量（治本：不依赖 conntrack acct） ----------------
    def _read_ifstat(self):
        """读每张物理网卡的累计收发字节；/sys 比 /proc/net/dev 字段更稳定。"""
        out = {}
        try:
            names = os.listdir("/sys/class/net")
        except OSError:
            return out
        for name in names:
            # 回环、docker 网桥、veth、虚拟口都不算「设备进出口流量」，
            # 只统计物理网卡（end0/enp*/eth*/ens*）与常见的 wan 口。
            if name == "lo" or name.startswith(("veth", "br-", "docker", "ovs",
                                                 "virbr", "natpierce")):
                continue
            base = "/sys/class/net/%s/statistics" % name
            rt, _ = _read(base + "/rx_bytes")
            tt, _ = _read(base + "/tx_bytes")
            try:
                out[name] = (int(rt.strip()), int(tt.strip()))
            except (TypeError, ValueError):
                continue
        return out

    def _accumulate_ifaces(self, now):
        """按网卡计数差值累加流量到 usage(kind=__iface__)。

        与 conntrack 的 per-process 累计互补：内核 nf_conntrack_acct 关闭时，
        conntrack 行没有 bytes 字段，per-process 增量为 0，但网卡计数始终在涨。

        计数回绕/网卡重建导致新值小于旧值时跳过该次差值（不写负增量）。
        """
        if self._conn is None:
            return
        cur = self._read_ifstat()
        if not cur:
            return
        prev = self._ifstat_prev
        if not prev:
            self._ifstat_prev = cur          # 首次只建基准
            return
        rows = []
        for name, (rx, tx) in cur.items():
            if name not in prev:
                continue                      # 新出现的网卡先建基准
            prx, ptx = prev[name]
            if rx >= prx and tx >= ptx:
                du, dd = rx - prx, tx - ptx   # rx=下行, tx=上行
                if du or dd:
                    rows.append((int(now // BUCKET) * BUCKET,
                                 name, IFACE_KIND, dd, du, 0))
        self._ifstat_prev = cur
        if not rows:
            return
        try:
            with self.lock:
                self._conn.executemany(
                    "INSERT INTO usage(bucket,name,kind,up,down,conns) "
                    "VALUES(?,?,?,?,?,?) ON CONFLICT(bucket,name,kind) DO UPDATE SET "
                    "up=up+excluded.up, down=down+excluded.down, conns=excluded.conns",
                    rows)
                self._conn.commit()
        except Exception as e:
            self.last_error = "netmon iface usage: %s" % e
            self.log("netmon iface usage error: %s" % e)

    # ---------------- 线程 ----------------
    def start(self):
        if self._thread is not None and self._thread.is_alive():
            return
        self.stop_evt.clear()

        def run():
            # 首次采样只建基线，第二次才有速率
            while not self.stop_evt.is_set():
                t0 = time.time()
                self.sample()
                wait = max(0.4, self.interval - (time.time() - t0))
                self.stop_evt.wait(wait)

        self._thread = threading.Thread(target=run, name="ipsense-netmon",
                                        daemon=True)
        self._thread.start()

    def stop(self):
        self.stop_evt.set()
        t = self._thread
        if t is not None and t.is_alive():
            t.join(timeout=3)
        self._thread = None

    def close(self):
        self.stop()
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None

    # ---------------- 查询 ----------------
    def _snapshot(self):
        """取快照；没有或过期就地补采一次（同一时刻只允许一个线程采）。"""
        with self.lock:
            snap = self.snap
            fresh = self.snap_ts and (time.time() - self.snap_ts) < self.interval * 2.5
        if snap is not None and fresh:
            return snap
        self.sample()
        with self.lock:
            return self.snap or {"ts": 0, "rows": [], "procs": [], "counts":
                                 {"all": 0, "active": 0, "suspect": 0, "threat": 0,
                                  "conns": 0},
                                 "total_rate": 0.0, "total_up_rate": 0.0,
                                 "total_down_rate": 0.0, "cap": dict(self.cap),
                                 "ifaces": [], "verdict_window_days":
                                 VERDICT_WINDOW // 86400}

    def status(self):
        s = self._snapshot()
        return {
            "ready": bool(s.get("ts")),
            "ts": s.get("ts", 0),
            "interval": self.interval,
            "cap": s.get("cap", dict(self.cap)),
            "counts": s.get("counts", {}),
            "total_rate": s.get("total_rate", 0.0),
            "total_up_rate": s.get("total_up_rate", 0.0),
            "total_down_rate": s.get("total_down_rate", 0.0),
            "ifaces": s.get("ifaces", []),
            "procs": len(s.get("procs", [])),
            "errors": self.errors,
            "last_error": self.last_error,
            "verdict_window_days": s.get("verdict_window_days", 7),
            "keep_days": self.keep_days,
            "bucket": BUCKET,
        }

    def procs(self, limit=50):
        s = self._snapshot()
        return {"ts": s.get("ts", 0), "total_rate": s.get("total_rate", 0.0),
                "rows": s.get("procs", [])[:max(1, min(200, int(limit or 50)))]}

    def conns(self, tab="all", limit=MAX_ROWS):
        s = self._snapshot()
        rows = s.get("rows", [])
        if tab == "active":
            rows = [r for r in rows if r["active"]]
        elif tab == "suspect":
            rows = [r for r in rows if r["verdict"] == "scan"]
        elif tab == "threat":
            rows = [r for r in rows if r["verdict"] == "attack"]
        elif tab != "all":
            tab = "all"
        lim = max(1, min(MAX_ROWS, int(limit or MAX_ROWS)))
        return {"ts": s.get("ts", 0), "tab": tab, "counts": s.get("counts", {}),
                "total": len(rows), "rows": rows[:lim],
                "cap": s.get("cap", dict(self.cap))}

    def usage(self, rng="24h", limit=12):
        sec, bucket = RANGE_TABLE.get(rng, RANGE_TABLE["24h"])
        now = time.time()
        if rng == "today":
            import datetime
            start = time.mktime(datetime.date.today().timetuple())
        else:
            start = now - sec
        # 治本：网卡计数不依赖 conntrack acct，数据库可用即视为可用。
        # conntrack 关闭时只是没有 per-process 明细，总量柱图仍由网卡计数产出。
        # 历史口径「读不到连接跟踪，流量用量不可用」已被网卡累计取代：
        # 无 conntrack 时总量照常显示，只是进程明细为空。
        empty = {"range": rng, "bucket": bucket, "start": start, "end": now,
                 "points": [], "total": {"up": 0, "down": 0, "all": 0},
                 "procs": [], "available": self._conn is not None,
                 "reason": "" if self._conn is not None else "用量数据库不可用"}
        if not empty["available"]:
            return empty
        try:
            with self.lock:
                pts = self._conn.execute(
                    "SELECT CAST(bucket/? AS INTEGER)*? AS b, SUM(up), SUM(down) "
                    "FROM usage WHERE bucket>=? GROUP BY b ORDER BY b",
                    (bucket, bucket, int(start // BUCKET) * BUCKET)).fetchall()
                tops = self._conn.execute(
                    "SELECT name, kind, SUM(up), SUM(down), SUM(conns) FROM usage "
                    "WHERE bucket>=? AND kind<>? GROUP BY name, kind "
                    "ORDER BY (SUM(up)+SUM(down)) DESC LIMIT ?",
                    (int(start // BUCKET) * BUCKET, IFACE_KIND,
                     max(1, min(50, int(limit or 12))))).fetchall()
        except Exception as e:
            self.last_error = "netmon usage query: %s" % e
            empty["reason"] = str(e)
            return empty
        got = {int(r[0]): (int(r[1] or 0), int(r[2] or 0)) for r in pts}
        b0 = int(start // bucket) * bucket
        points = []
        b = b0
        while b <= now:
            up, down = got.get(b, (0, 0))
            points.append({"t": b, "up": up, "down": down})
            b += bucket
        tu = sum(p["up"] for p in points)
        td = sum(p["down"] for p in points)
        procs = []
        for r in tops:
            up, down = int(r[2] or 0), int(r[3] or 0)
            procs.append({"name": r[0], "kind": r[1], "up": up, "down": down,
                          "all": up + down, "conns": int(r[4] or 0),
                          "share": round((up + down) / float(tu + td), 4)
                          if (tu + td) else 0.0})
        return {"range": rng, "bucket": bucket, "start": start, "end": now,
                "points": points,
                "total": {"up": tu, "down": td, "all": tu + td},
                "procs": procs, "available": True, "reason": ""}
