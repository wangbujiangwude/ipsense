# -*- coding: utf-8 -*-
"""重建目标机 /tmp 构建环境（重启后 tmpfs 会清空）。

只写 /tmp，不碰系统路径 / 已装包 / 运行中的服务。
从 Alpine edge 镜像取 apk-tools-static-3.0.11 的静态 apk.static（带 mkpkg / mkndx）。
"""
import hashlib
import json
import pathlib
import re
import time

import paramiko

ROOT = pathlib.Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
CRED = pathlib.Path.home() / ".workbuddy" / "secrets" / "openwrt_cred.txt"
CFG = dict(l.split("=", 1) for l in CRED.read_text(encoding="utf-8").splitlines() if "=" in l)
HOST, PORT = CFG["OPENWRT_HOST"], int(CFG["OPENWRT_PORT"])
USER, PASS = CFG["OPENWRT_USER"], CFG["OPENWRT_PASS"]
BASE = "https://mirrors.tuna.tsinghua.edu.cn/alpine/edge/main/aarch64/"
STATIC_DIR = "/tmp/apkstatic"
STATIC_BIN = STATIC_DIR + "/sbin/apk.static"

cli = paramiko.SSHClient()
cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
cli.connect(HOST, port=PORT, username=USER, password=PASS, timeout=15,
            allow_agent=False, look_for_keys=False)

result = {"host": HOST, "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
          "scope": "/tmp only, no system writes", "steps": []}


def run(cmd, timeout=180, label=None):
    _, o, e = cli.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    rc = o.channel.recv_exit_status()
    result["steps"].append({"label": label or cmd[:60], "cmd": cmd,
                            "exit": rc, "stdout": out[-1200:], "stderr": err[-400:]})
    print("[step] %-34s rc=%s" % (label or cmd[:34], rc))
    if out.strip():
        print("       " + out.strip().replace("\n", "\n       ")[:400])
    return rc, out, err


rc, out, _ = run("test -x %s && %s --version 2>&1 | head -1" % (STATIC_BIN, STATIC_BIN),
                 30, "check existing apk.static")
if rc == 0 and "apk-tools" in out:
    print("already present, skip download")
    result["reused"] = True
else:
    result["reused"] = False
    rc, idx, _ = run("curl -s --max-time 60 -o /tmp/alpine_index.html %s && wc -c /tmp/alpine_index.html" % BASE,
                     90, "fetch alpine index")
    if rc != 0:
        raise SystemExit("failed to fetch alpine index")
    names = sorted(set(re.findall(r"apk-tools-static-[0-9][^\"<> ]*?\.apk", idx)))
    # 从索引文件名解析，避免依赖本地缓存
    rc, html, _ = run("cat /tmp/alpine_index.html", 30, "read index")
    names = sorted(set(re.findall(r"apk-tools-static-[0-9][^\"<> ]*?\.apk", html))) or names
    if not names:
        raise SystemExit("no apk-tools-static candidate")
    pkg = names[-1]
    result["chosen"] = BASE + pkg
    rc, _, _ = run("curl -s --max-time 180 -o /tmp/apk-tools-static.apk %s && ls -l /tmp/apk-tools-static.apk" % (BASE + pkg),
                   240, "download static package")
    if rc != 0:
        raise SystemExit("download failed")
    run("rm -rf %s && mkdir -p %s/sbin && tar xzf /tmp/apk-tools-static.apk -C %s sbin/apk.static && chmod 755 %s && %s --version 2>&1 | head -1" %
        (STATIC_DIR, STATIC_DIR, STATIC_DIR, STATIC_BIN, STATIC_BIN),
        90, "extract apk.static")

rc, ver, _ = run("%s --version 2>&1 | head -1" % STATIC_BIN, 30, "final version")
result["apk_static_version"] = ver.strip()
result["ok"] = rc == 0 and "apk-tools" in ver
cli.close()
(BUILD / "_openwrt_prepare_sign_env.json").write_text(
    json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
print("OK" if result["ok"] else "FAILED")
raise SystemExit(0 if result["ok"] else 1)
