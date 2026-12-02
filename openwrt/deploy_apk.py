# -*- coding: utf-8 -*-
"""
在目标机安装 B 路线 .apk 并做完整只读验收（安装本身是用户授权的开工动作）。
验收项：包数据库、文件落位与权限、procd 服务、自检、HTTP 四个接口、页面、
        日志、以及「不改防火墙」证据（安装前后 nft ruleset 全文归一化比对）。
"""
import hashlib
import json
import pathlib
import paramiko

ROOT = pathlib.Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
CRED = pathlib.Path.home() / ".workbuddy" / "secrets" / "openwrt_cred.txt"
CFG = dict(l.split("=", 1) for l in CRED.read_text(encoding="utf-8").splitlines() if "=" in l)
HOST, PORT = CFG["OPENWRT_HOST"], int(CFG["OPENWRT_PORT"])
USER, PASS = CFG["OPENWRT_USER"], CFG["OPENWRT_PASS"]
APK_LOCAL = ROOT / "openwrt" / "dist" / "ipsense-owrt-0.2.0-r1.apk"
APK_REMOTE = "/tmp/ipsense-owrt-0.2.0-r1.apk"

c = paramiko.SSHClient()
c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
c.connect(HOST, port=PORT, username=USER, password=PASS, timeout=15,
          allow_agent=False, look_for_keys=False)
result = {"host": HOST, "apk": str(APK_LOCAL), "steps": {}}


def run(cmd, timeout=120, key=None):
    _, o, e = c.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    rc = o.channel.recv_exit_status()
    rec = {"cmd": cmd, "exit": rc, "stdout": out[-3000:], "stderr": err[-800:]}
    if key:
        result["steps"][key] = rec
    return rc, out, err


def show(key, rc, out, err, tail=900):
    print("\n===== %s (exit=%s) =====" % (key, rc))
    print((out or err).rstrip()[-tail:])


# 0) 安装前防火墙全文（回拉到本地做归一化比对，避免 nft counter 递增造成误判）
rc, fw_before, _ = run("nft list ruleset 2>/dev/null", key="fw_before")
result["fw_before"] = fw_before.strip()
show("firewall before", rc, "nft lines=%d" % len(fw_before.splitlines()), "")

# 1) 上传并核对 sha256
b = APK_LOCAL.read_bytes()
sha = hashlib.sha256(b).hexdigest()
sftp = c.open_sftp()
sftp.put(str(APK_LOCAL), APK_REMOTE)
sftp.close()
rc, out, err = run("sha256sum %s; ls -l %s" % (APK_REMOTE, APK_REMOTE), key="upload")
show("upload", rc, out, err)

# 2) 安装
rc, out, err = run("apk add --allow-untrusted %s 2>&1" % APK_REMOTE, 240, key="apk_add")
show("apk add", rc, out, err, 1600)
if rc != 0:
    print("!!! apk add failed, aborting")
    c.close()
    p = BUILD / "_openwrt_apk_deploy.json"
    p.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    raise SystemExit(1)

# 3) 包数据库 / 文件落位
checks = [
    ("pkg_info", "apk info ipsense-owrt 2>&1 | head -30"),
    ("pkg_list", "apk list --installed ipsense-owrt 2>&1 | head -5"),
    ("files", "ls -l /usr/bin/ipsense-owrt /etc/init.d/ipsense /etc/config/ipsense /usr/share/ipsense/ip2region_v4.xdb 2>&1"),
    ("rcd", "ls -l /etc/rc.d/ 2>/dev/null | grep -i ipsense || echo '(no rc.d link)'"),
    ("uci", "uci show ipsense 2>&1"),
    ("world", "cat /etc/apk/world 2>/dev/null | grep -i ipsense || echo '(not pinned)'"),
    ("procd", "ps 2>/dev/null | grep -i '[i]psense-owrt' || echo '(no process)'"),
    ("selfcheck", "/usr/bin/ipsense-owrt --check --xdb /usr/share/ipsense/ip2region_v4.xdb --data /tmp/ipsense-check 2>&1"),
    ("logread", "logread -e ipsense 2>/dev/null | tail -15"),
]
for k, cmd in checks:
    rc, out, err = run(cmd, 90, key=k)
    show(k, rc, out, err, 1400 if k in ("selfcheck", "pkg_info") else 700)

# 4) HTTP 验收（本机回环，避开代理）
http = [
    ("health", "curl -s --noproxy '*' --max-time 8 http://127.0.0.1:8099/health 2>&1"),
    ("status", "curl -s --noproxy '*' --max-time 8 http://127.0.0.1:8099/api/status 2>&1"),
    ("events", "curl -s --noproxy '*' --max-time 8 'http://127.0.0.1:8099/api/events?limit=5' 2>&1"),
    ("geo_8888", "curl -s --noproxy '*' --max-time 8 'http://127.0.0.1:8099/api/geo?ip=8.8.8.8' 2>&1"),
    ("geo_cn", "curl -s --noproxy '*' --max-time 8 'http://127.0.0.1:8099/api/geo?ip=223.5.5.5' 2>&1"),
    ("geo_private", "curl -s --noproxy '*' --max-time 8 'http://127.0.0.1:8099/api/geo?ip=192.168.3.1' 2>&1"),
    ("index", "curl -s --noproxy '*' --max-time 8 -o /dev/null -w 'HTTP=%{http_code} bytes=%{size_download}' http://127.0.0.1:8099/ 2>&1"),
    ("404", "curl -s --noproxy '*' --max-time 8 -o /dev/null -w 'HTTP=%{http_code}' http://127.0.0.1:8099/nope 2>&1"),
]
for k, cmd in http:
    rc, out, err = run(cmd, 60, key="http_" + k)
    show("http " + k, rc, out, err, 700)

# 5) 安装后防火墙全文（与 before 归一化比对）
rc, fw_after, _ = run("nft list ruleset 2>/dev/null", key="fw_after")
result["fw_after"] = fw_after.strip()
show("firewall after", rc, "nft lines=%d" % len(fw_after.splitlines()), "")
import re
norm = lambda t: re.sub(r"packets \d+ bytes \d+", "packets N bytes N", t)
result["firewall_raw_sha_equal"] = (
    hashlib.sha256(result["fw_before"].encode()).hexdigest()
    == hashlib.sha256(result["fw_after"].encode()).hexdigest())
result["firewall_unchanged"] = norm(result["fw_before"]) == norm(result["fw_after"])
result["firewall_note"] = ("raw sha 会因 nftables 动态 counter（packets/bytes）递增而变化，"
                           "不等于规则被改；屏蔽计数后的归一化全文比对才是规则结构判据。")

# 6) 数据文件
rc, out, err = run("ls -l /etc/ipsense/data/ 2>&1; echo '--- head ---'; head -2 /etc/ipsense/data/events-*.jsonl 2>/dev/null", key="data_files")
show("data files", rc, out, err, 900)

c.close()
p = BUILD / "_openwrt_apk_deploy.json"
p.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
print("\nEVIDENCE:", p)
print("FIREWALL UNCHANGED (normalized):", result["firewall_unchanged"])
print("FIREWALL RAW SHA EQUAL:", result["firewall_raw_sha_equal"], "(raw 差异通常只是动态 counter 递增)")
print("NOTE:", result["firewall_note"])
