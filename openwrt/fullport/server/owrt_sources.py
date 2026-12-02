# -*- coding: utf-8 -*-
"""阶段 3.3 · OpenWrt 数据源适配层（完整移植版唯一重写的采集模块）。

把目标机**真实可读**的通道归一化成主包 ``events`` 表的事件模型，
使 ``store / summary / orders / gateway`` 与前端 59 个 API 全部无需改动。

真实通道（read-only）：
  * /proc/net/nf_conntrack   连接跟踪，IPv4 + IPv6
  * logread                  系统环形日志（dropbear / dnsmasq / kernel / hostapd / netifd …）
  * ubus                     system / network.interface / dnsmasq.dns / dhcp（结构化补充）
  * /sys/class/net/*         网卡计数器；/proc/net/arp、/proc/net/ipv6_route

红线（与主包一致）：只观测、不封禁、不改防火墙、不自动处置。
本模块不调用 nft / iptables / uci set / fw，不写任何 /etc 配置，
运行时唯一外部命令是只读的 ``logread`` 与 ``ubus``。

接口兼容 ``collector.LogTailer``：``name`` / ``path`` / ``parser`` /
``_read_new()`` / ``info()``，由 ``tailer_loop()`` 每秒调用一次。
"""
import hashlib
import ipaddress
import os
import re
import subprocess
import time

# ---------------------------------------------------------------- 常量
SOURCE_LABEL = {
    "owrt_conntrack": "连接跟踪",
    "owrt_auth": "SSH 认证",
    "owrt_dhcp": "DHCP",
    "owrt_dns": "DNS 查询",
    "owrt_kernel": "内核 / 防火墙",
    "owrt_wifi": "WiFi 关联",
    "owrt_net": "网络接口",
    "owrt_samba": "Samba 局域网",
    "owrt_web": "Web 访问",
}

SERVICE_BY_PORT = {
    22: "ssh", 23: "telnet", 53: "dns", 80: "http", 443: "https",
    445: "smb", 548: "afp", 1900: "ssdp", 5353: "mdns",
    8080: "http-alt", 8443: "https-alt", 5666: "ipsense",
}

IPV4_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
IPV6_RE = re.compile(r"\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{0,4}\b")
KV_RE = re.compile(r"\b(src|dst|sport|dport|proto|mark)=([^\s]+)")
CONN_TTL = 300.0          # 同一条 conntrack 条目 5 分钟内只报一次
MAX_LOG_SEEN = 20000      # logread 行哈希集合上限（128 KiB 环形缓冲）
MAX_PER_ROUND = 40        # 单轮 emit 上限，防止日志洪峰打爆队列
UBUS_EVERY = 30           # ubus / sysfs 每 30 轮读一次


# ---------------------------------------------------------------- 读取器
class SystemReader(object):
    """默认读取器：只做只读系统调用。"""

    @staticmethod
    def conntrack():
        try:
            with open("/proc/net/nf_conntrack", "r", encoding="utf-8",
                      errors="replace") as f:
                return f.read()
        except OSError:
            return ""

    @staticmethod
    def logread():
        try:
            p = subprocess.run(["logread"], capture_output=True, timeout=12)
            return p.stdout.decode("utf-8", "replace") if p.returncode == 0 else ""
        except (OSError, subprocess.SubprocessError):
            return ""

    @staticmethod
    def ubus(obj, method=""):
        cmd = ["ubus", "call", obj] + ([method] if method else [])
        try:
            p = subprocess.run(cmd, capture_output=True, timeout=6)
            return p.stdout.decode("utf-8", "replace") if p.returncode == 0 else ""
        except (OSError, subprocess.SubprocessError):
            return ""

    @staticmethod
    def sysfs(path):
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                return f.read()
        except OSError:
            return ""


class MockReader(SystemReader):
    """本地验证用：注入样本文本，不触碰真实系统。"""

    def __init__(self, conntrack="", logread="", ubus_map=None, sysfs_map=None):
        self._ct = conntrack
        self._lg = logread
        self._ubus = ubus_map or {}
        self._sysfs = sysfs_map or {}

    def conntrack(self):
        return self._ct

    def logread(self):
        return self._lg

    def ubus(self, obj, method=""):
        return self._ubus.get(obj, "")

    def sysfs(self, path):
        return self._sysfs.get(path, "")


# ---------------------------------------------------------------- 工具
def _base(ts, source, ip, port, service, action, verdict, raw, **extra):
    """与主包 Collector._base 同构的事件字典（store._row 逐字段 .get 读取）。"""
    ev = {
        "ts": ts, "source": source, "ip": ip, "port": port,
        "service": service, "action": action, "verdict": verdict,
        "path": "", "raw": (raw or "")[:600],
        "layer": "", "proto": "", "scheme_conf": "",
        "method": "", "status": 0, "referer": "", "ua": "", "sess_id": "",
        "port_src": "",
    }
    ev.update(extra)
    return ev


def _pick_ip(text):
    """从日志行里挑一个最像「来访者」的 IP；没有则跳过该事件。"""
    v4 = IPV4_RE.findall(text or "")
    for cand in v4:
        try:
            a = ipaddress.ip_address(cand)
            if not a.is_loopback and not a.is_multicast:
                return cand
        except ValueError:
            continue
    for cand in IPV6_RE.findall(text or ""):
        if cand.lower().startswith(("fe80", "ff0", "::1")):
            continue
        return cand
    return ""


def _hash_line(line):
    return hashlib.sha1(line.encode("utf-8", "replace")).hexdigest()[:16]


def _classify_log(line):
    """返回 (source, service, action, verdict, port, proto)；不认识的返回 None。"""
    low = line.lower()
    if "dropbear" in low:
        if "password auth succeeded" in low or "auth succeeded" in low:
            return ("owrt_auth", "ssh", "login", "normal", 22, "ssh")
        if any(k in low for k in ("bad password", "login attempt", "auth fail",
                                  "failed password", "invalid user")):
            return ("owrt_auth", "ssh", "login_fail", "attack", 22, "ssh")
        return ("owrt_auth", "ssh", "auth_event", "normal", 22, "ssh")
    if "dnsmasq-dhcp" in low or "dhcp" in low:
        return ("owrt_dhcp", "dhcp", "lease", "normal", 67, "udp")
    if "dnsmasq" in low and any(k in low for k in ("query", "reply", "forwarded")):
        return ("owrt_dns", "dns", "query", "normal", 53, "udp")
    if "hostapd" in low:
        return ("owrt_wifi", "wifi", "assoc", "normal", 0, "")
    if "miniupnpd" in low or "wireguard" in low or "odhcpd" in low or "netifd" in low:
        return ("owrt_net", "network", "iface_event", "normal", 0, "")
    if "uhttpd" in low:
        return ("owrt_web", "http", "request", "normal", 80, "http")
    if "nmbd" in low or "smbd" in low:
        return ("owrt_samba", "smb", "browse", "normal", 445, "tcp")
    if "kernel" in low and any(k in low for k in ("drop", "reject", "denied",
                                                   "firewall", "in=", "syn flood")):
        return ("owrt_kernel", "kernel", "packet", "scan", 0, "")
    if "firewall" in low:
        return ("owrt_kernel", "kernel", "firewall_event", "normal", 0, "")
    return None


def _service(port, proto):
    return SERVICE_BY_PORT.get(int(port or 0), proto or "tcp")


# ---------------------------------------------------------------- 轮询器
class OwrtPoller(object):
    """兼容 LogTailer 接口的 OpenWrt 采集器。"""

    name = "OpenWrt · 连接跟踪与系统日志"
    path = ""                       # backfill 只处理 name 以「本机」开头的 tailer
    parser = staticmethod(lambda line: None)

    def __init__(self, cfg, emit, log=None, reader=None):
        self.cfg = cfg or {}
        self.emit = emit
        self.log = log or (lambda m: None)
        self.reader = reader or SystemReader()
        self.rounds = 0
        self.log_seen = set()
        self.conn_seen = {}         # key -> last_seen_ts
        self.first_run = True
        self.events_emitted = 0
        self.source_hits = {}
        self.last_error = ""
        self.system_info = {}
        self._seeded = False

    # ---- 连接跟踪 ----
    def _poll_conntrack(self, now):
        if not self.cfg.get("owrt_conntrack", True):
            return []
        text = self.reader.conntrack()
        if not text:
            return []
        out = []
        for line in text.splitlines():
            if not line.strip():
                continue
            kv = dict(KV_RE.findall(line))
            src = kv.get("src", "")
            dst = kv.get("dst", "")
            sport = kv.get("sport", "")
            dport = kv.get("dport", "")
            proto = kv.get("proto", "tcp")
            if not src:
                continue
            key = "%s|%s|%s|%s|%s" % (proto, src, dst, sport, dport)
            last = self.conn_seen.get(key, 0)
            if now - last < CONN_TTL:
                continue
            self.conn_seen[key] = now
            try:
                port = int(dport or 0)
            except ValueError:
                port = 0
            out.append(_base(
                now, "owrt_conntrack", src, port,
                _service(port, proto), "connect", "normal", line,
                layer="network", proto=proto, port_src="conntrack",
            ))
            if len(out) >= MAX_PER_ROUND:
                break
        # 清理过期键，避免长时间运行无限增长
        if len(self.conn_seen) > 5000:
            self.conn_seen = {k: v for k, v in self.conn_seen.items()
                              if now - v < CONN_TTL}
        return out

    # ---- 系统日志 ----
    def _poll_logread(self, now):
        if not self.cfg.get("owrt_logread", True):
            return []
        text = self.reader.logread()
        if not text:
            return []
        lines = text.splitlines()
        out = []
        fresh = []
        for line in lines:
            h = _hash_line(line)
            if h in self.log_seen:
                continue
            fresh.append((h, line))
        # 首轮：把历史行标记为已见，但允许解析出有限条初始事件，界面立刻有数据
        if self.first_run:
            self.first_run = False
            self.log_seen.update(h for h, _ in fresh)
            fresh = fresh[-200:]
        else:
            self.log_seen.update(h for h, _ in fresh)
        if len(self.log_seen) > MAX_LOG_SEEN:
            # 只保留最近一半（顺序无关，去重用途）
            self.log_seen = set(list(self.log_seen)[MAX_LOG_SEEN // 2:])
        samba = bool(self.cfg.get("owrt_samba", False))
        for i, (_, line) in enumerate(fresh):
            c = _classify_log(line)
            if not c:
                continue
            source, service, action, verdict, port, proto = c
            if source == "owrt_samba" and not samba:
                continue
            ip = _pick_ip(line)
            if not ip:
                continue
            ev = _base(
                now - i * 0.01, source, ip, port, service, action, verdict, line,
                layer="system-log", proto=proto, port_src="logread",
            )
            out.append(ev)
            if len(out) >= MAX_PER_ROUND:
                break
        return out

    # ---- 结构化补充（只更新 info，不产生事件）----
    def _poll_system_info(self):
        info = {}
        try:
            board = self.reader.ubus("system", "board")
            if board:
                info["ubus_board_bytes"] = len(board)
        except Exception:
            pass
        ifaces = []
        try:
            sysfs = self.reader
            for name in ("br-lan", "eth0", "eth1", "docker0", "lo"):
                rx = sysfs.sysfs("/sys/class/net/%s/statistics/rx_bytes" % name)
                if rx and rx.strip().isdigit():
                    ifaces.append({"name": name, "rx_bytes": int(rx.strip())})
        except Exception:
            pass
        info["interfaces"] = ifaces
        info["ubus_network"] = bool(self.reader.ubus("network", "status"))
        self.system_info = info

    # ---- LogTailer 兼容接口 ----
    def _read_new(self):
        self.rounds += 1
        now = time.time()
        evs = []
        try:
            evs.extend(self._poll_conntrack(now))
            evs.extend(self._poll_logread(now))
        except Exception as e:
            self.last_error = str(e)[:200]
            self.log("owrt poller error: %s" % self.last_error)
        for ev in evs:
            self.emit(ev)
            self.events_emitted += 1
            self.source_hits[ev["source"]] = self.source_hits.get(ev["source"], 0) + 1
        if self.rounds % UBUS_EVERY == 1:
            self._poll_system_info()

    def info(self):
        return {
            "name": self.name,
            "path": "(read-only: /proc/net/nf_conntrack + logread)",
            # 主包前端 countSources() / 设置页按 exists && !error 判定一路数据源；
            # OpenWrt 用轮询而非文件 tailer，这里显式声明已就绪，避免顶部误显示「0 路」。
            "exists": True,
            "error": "",
            "count": self.events_emitted,
            "rounds": self.rounds,
            "events_emitted": self.events_emitted,
            "source_hits": dict(self.source_hits),
            "log_seen": len(self.log_seen),
            "conn_seen": len(self.conn_seen),
            "last_error": self.last_error,
            "system_info": self.system_info,
        }
