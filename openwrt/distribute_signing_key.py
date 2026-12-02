# -*- coding: utf-8 -*-
"""正式公钥分发 + 签名信任链验收（用户 12-02「执行」授权）。

写入范围：仅 /etc/apk/keys/ipsense-signing.rsa.pub（新增一个公钥文件）。
其余全在 /tmp。可选 --reinstall 做「不带 --allow-untrusted」的卸载重装验收。

流程：
  1. 备份 /etc/apk/keys 现有清单与内容（可逐字节恢复）
  2. 上传公钥，chmod 644
  3. 用系统 keys 目录验证两个签名包 -> OK；未签名包 -> UNTRUSTED（对照组）
  4. 生成签名 feed 索引 ipsense.adb 并回拉到 openwrt/feed/
  5. 隔离 root 试装（证明公钥链可用，不动生产）
  6. --reinstall：apk del + apk add（不带 --allow-untrusted）+ world 解钉 + 服务/数据回归
"""
import datetime
import hashlib
import json
import pathlib
import sys
import time

import paramiko

ROOT = pathlib.Path(__file__).resolve().parent.parent
OW = ROOT / "openwrt"
BUILD = ROOT / "build"
DIST = OW / "dist"
FEED = OW / "feed"
PUB = OW / "keys" / "ipsense-signing.rsa.pub"
CRED = pathlib.Path.home() / ".workbuddy" / "secrets" / "openwrt_cred.txt"
CFG = dict(l.split("=", 1) for l in CRED.read_text(encoding="utf-8").splitlines() if "=" in l)
HOST, PORT = CFG["OPENWRT_HOST"], int(CFG["OPENWRT_PORT"])
USER, PASS = CFG["OPENWRT_USER"], CFG["OPENWRT_PASS"]

SIGNED = {
    "full": DIST / "ipsense-owrt-full-0.3.0-r1-signed.apk",
    "rust": DIST / "ipsense-owrt-0.2.0-r1-signed.apk",
}
UNSIGNED = DIST / "ipsense-owrt-full-0.3.0-r1.apk"
REMOTE_DIR = "/tmp/ipsense-signing"
REMOTE_APK_STATIC = "/tmp/apkstatic/sbin/apk.static"
REMOTE_KEY = "/etc/apk/keys/ipsense-signing.rsa.pub"
REINSTALL = "--reinstall" in sys.argv[1:]
TS = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")

cli = paramiko.SSHClient()
cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
cli.connect(HOST, port=PORT, username=USER, password=PASS, timeout=15,
            allow_agent=False, look_for_keys=False)

result = {"host": HOST, "ts": TS, "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
          "reinstall": REINSTALL, "steps": [], "assertions": {},
          "scope": "only /etc/apk/keys/ipsense-signing.rsa.pub added; all other work in /tmp"}


def run(cmd, timeout=300, label=None):
    _, o, e = cli.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    rc = o.channel.recv_exit_status()
    result["steps"].append({"label": label or cmd[:60], "cmd": cmd, "exit": rc,
                            "stdout": out[-1600:], "stderr": err[-500:]})
    print("[step] %-36s rc=%s" % (label or cmd[:36], rc))
    txt = (out + err).strip()
    if txt:
        print("       " + txt.replace("\n", "\n       ")[:600])
    return rc, out, err


def check(name, cond, detail=""):
    result["assertions"][name] = bool(cond)
    print("  %-48s %s" % (name, "PASS" if cond else "FAIL"))
    if detail:
        result["assertions"][name + "_detail"] = str(detail)[:400]


print("\n=== 0) 前置 ===")
run("mkdir -p %s" % REMOTE_DIR, 30, "mkdir remote work")
for p in list(SIGNED.values()) + [UNSIGNED, PUB]:
    if not p.exists():
        raise SystemExit("missing local file: %s" % p)
sftp = cli.open_sftp()
for key, p in SIGNED.items():
    sftp.put(str(p), "%s/%s" % (REMOTE_DIR, p.name))
    result["local_sha256_" + key] = hashlib.sha256(p.read_bytes()).hexdigest()
sftp.put(str(UNSIGNED), "%s/%s" % (REMOTE_DIR, UNSIGNED.name))
sftp.put(str(PUB), "%s/%s" % (REMOTE_DIR, PUB.name))
sftp.close()
for key, p in SIGNED.items():
    _, out, _ = run("sha256sum %s/%s | awk '{print $1}'" % (REMOTE_DIR, p.name), 30,
                    "sha256 " + key)
    check("upload_sha256_" + key, out.strip() == result["local_sha256_" + key])

print("\n=== 1) 备份 + 公钥分发 ===")
backup_dir = BUILD / ("_openwrt_keys_backup_" + TS)
backup_dir.mkdir(parents=True, exist_ok=True)
_, keys_before, _ = run("ls -1 /etc/apk/keys/ && echo '--- SHA ---' && sha256sum /etc/apk/keys/*", 30,
                        "keys before")
result["keys_before"] = keys_before.strip()
sftp = cli.open_sftp()
for name in [l.strip() for l in keys_before.split("--- SHA ---")[0].splitlines() if l.strip()]:
    rp = "/etc/apk/keys/" + name
    try:
        sftp.get(rp, str(backup_dir / name))
    except IOError:
        pass
sftp.close()
result["keys_backup_dir"] = str(backup_dir.relative_to(ROOT)).replace("\\", "/")
rc, _, _ = run("cp %s/%s %s && chmod 644 %s && ls -l %s" %
               (REMOTE_DIR, PUB.name, REMOTE_KEY, REMOTE_KEY, REMOTE_KEY), 30,
               "install public key")
check("public_key_installed", rc == 0)
run("sha256sum /etc/apk/keys/*", 30, "keys after")
_, local_pub_sha, _ = run("sha256sum %s/%s | awk '{print $1}'" % (REMOTE_DIR, PUB.name), 30)
_, remote_pub_sha, _ = run("sha256sum %s | awk '{print $1}'" % REMOTE_KEY, 30)
check("public_key_byte_identical", local_pub_sha.strip() == remote_pub_sha.strip())

print("\n=== 2) 信任链验证（系统 keys 目录）===")
for key, p in SIGNED.items():
    rc, out, err = run("%s verify --keys-dir /etc/apk/keys %s/%s 2>&1; echo RC=$?" %
                       (REMOTE_APK_STATIC, REMOTE_DIR, p.name), 90, "verify signed " + key)
    check("signed_verify_" + key, ": OK" in out and "RC=0" in out, (out + err)[:200])
rc, out, err = run("%s verify --keys-dir /etc/apk/keys %s/%s 2>&1; echo RC=$?" %
                   (REMOTE_APK_STATIC, REMOTE_DIR, UNSIGNED.name), 90, "verify unsigned(control)")
check("unsigned_still_untrusted", "UNTRUSTED" in (out + err) or "RC=99" in out,
      (out + err)[:200])
run("%s adbdump %s/%s 2>&1 | grep -i '^# sig' | head -3" %
    (REMOTE_APK_STATIC, REMOTE_DIR, SIGNED["full"].name), 60, "signature section")

print("\n=== 3) 签名 feed 索引 ===")
FEED.mkdir(parents=True, exist_ok=True)
pkgs = " ".join("%s/%s" % (REMOTE_DIR, p.name) for p in SIGNED.values())
rc, out, err = run("%s mkndx --keys-dir /etc/apk/keys --output %s/ipsense.adb %s 2>&1; echo RC=$?" %
                   (REMOTE_APK_STATIC, REMOTE_DIR, pkgs), 120, "mkndx signed index")
check("signed_index_built", rc == 0 and "RC=0" in out, (out + err)[:200])
sftp = cli.open_sftp()
try:
    sftp.get(REMOTE_DIR + "/ipsense.adb", str(FEED / "ipsense.adb"))
    result["feed_index_bytes"] = (FEED / "ipsense.adb").stat().st_size
except IOError as ex:
    result["feed_index_error"] = str(ex)
sftp.close()
check("feed_index_pulled", result.get("feed_index_bytes", 0) > 0)

print("\n=== 4) 隔离 root 试装（不动生产）===")
testroot = "/tmp/ipsense-trustroot"
run("rm -rf %s && mkdir -p %s/etc/apk/keys %s/lib/apk/db && cp /etc/apk/keys/* %s/etc/apk/keys/ && "
    "cp /etc/apk/arch %s/etc/apk/arch 2>/dev/null; echo READY" %
    (testroot, testroot, testroot, testroot, testroot), 60, "prepare isolated root")
rc, out, err = run("%s add --force-non-repository --root %s --initdb --no-cache %s/%s 2>&1; echo RC=$?" %
                   (REMOTE_APK_STATIC, testroot, REMOTE_DIR, SIGNED["rust"].name),
                   180, "isolated install (no --allow-untrusted)")
result["isolated_install_output"] = (out + err)[-1000:]
rc2, out2, _ = run("test -x %s/usr/bin/ipsense-owrt && echo UNPACKED || echo MISSING" % testroot,
                   30, "isolated payload unpacked")
# 隔离 root 没有 /bin/sh，post-install hook 会报 127；这与签名无关，只看 apk 是否接受签名并解包
check("isolated_install_accepted_signature",
      "UNTRUSTED" not in (out + err) and "Installing ipsense-owrt" in out
      and "UNPACKED" in out2,
      (out + err)[:250])
run("cat %s/etc/apk/world 2>/dev/null" % testroot, 30, "isolated root world")

if REINSTALL:
    # 选 Rust 0.2.0-r1（8099）做真机信任链验收：轻量、可快速重启；
    # 8097 完整移植版保持不动，只作为「未受影响」的对照。
    print("\n=== 5) 真机卸载重装（不带 --allow-untrusted）===")
    name = "ipsense-owrt"
    signed_pkg = SIGNED["rust"]
    FULL_OK = ("curl -s --noproxy '*' --max-time 8 http://127.0.0.1:8097/api/status 2>&1 "
               "| grep -o '\"ok\": [a-z]*' | head -1")
    FULL_ROWS = ("python3 -c 'import sqlite3;print(sqlite3.connect("
                 "\"/etc/ipsense/data-full/events.db\").execute("
                 "\"select count(*) from events\").fetchone()[0])' 2>&1")
    FULL_PID = "netstat -lntp 2>/dev/null | grep 8097 | awk '{print $7}'"
    before = {
        # /api/status 的 total/uptime 是动态值，逐字节比对必然失败；只看健康位、行数与 PID
        "full_status": FULL_OK,
        "full_events_rows": FULL_ROWS,
        "full_pid": FULL_PID,
        "rust_status": "curl -s --noproxy '*' --max-time 8 http://127.0.0.1:8099/api/status 2>&1 | head -c 200",
        "rust_lines": "cat /etc/ipsense/data/*.jsonl 2>/dev/null | wc -l",
        "rust_files": "ls -1 /etc/ipsense/data/ 2>/dev/null | wc -l",
        "fw_norm": "nft list ruleset 2>/dev/null | sed -E 's/packets [0-9]+ bytes [0-9]+/packets N bytes N/g' | sha256sum | awk '{print $1}'",
        "world": "cat /etc/apk/world",
    }
    for k, cmd in before.items():
        _, out, _ = run(cmd, 90, "before:" + k)
        result["before_" + k] = out.strip()
    rc, out, err = run("apk del %s 2>&1; echo RC=$?" % name, 300, "apk del")
    check("del_ok", "RC=0" in out, (out + err)[-300:])
    rc, out, err = run("apk add %s/%s 2>&1; echo RC=$?" %
                       (REMOTE_DIR, signed_pkg.name), 600,
                       "apk add signed (trusted, no --allow-untrusted)")
    result["reinstall_add_output"] = (out + err)[-1200:]
    check("signed_add_without_allow_untrusted", "RC=0" in out and "UNTRUSTED" not in (out + err),
          (out + err)[-300:])
    run("apk add %s 2>&1; echo RC=$?" % name, 300, "unpin world (pure package name)")
    _, world_out, _ = run("cat /etc/apk/world", 30, "world after")
    result["after_world"] = world_out.strip()
    for k, cmd in {
        "rust_status": before["rust_status"],
        "full_status": FULL_OK,
        "full_events_rows": FULL_ROWS,
        "full_pid": FULL_PID,
        "rust_lines": before["rust_lines"],
        "rust_files": before["rust_files"],
        "fw_norm": before["fw_norm"],
        "ports": "netstat -lntp 2>/dev/null | grep -E '8097|8099'",
        "installed": "apk list -I 2>/dev/null | grep -i ipsense",
    }.items():
        _, out, _ = run(cmd, 120, "after:" + k)
        result["after_" + k] = out.strip()
    check("both_services_up", "8097" in result["after_ports"] and "8099" in result["after_ports"])
    check("full_version_untouched",
          result["after_full_status"] == result["before_full_status"]
          and result["after_full_pid"] == result["before_full_pid"],
          "ok=%s pid=%s" % (result["after_full_status"], result["after_full_pid"]))
    check("full_events_not_lost",
          result["after_full_events_rows"].isdigit()
          and result["before_full_events_rows"].isdigit()
          and int(result["after_full_events_rows"]) >= int(result["before_full_events_rows"]))
    check("rust_data_not_lost",
          result["after_rust_lines"].isdigit() and result["before_rust_lines"].isdigit()
          and int(result["after_rust_lines"]) >= int(result["before_rust_lines"])
          and result["after_rust_files"] == result["before_rust_files"])
    check("firewall_normalized_unchanged",
          result["after_fw_norm"] == result["before_fw_norm"])
    check("world_unpinned", name in result["after_world"] and "/" not in result["after_world"],
          result["after_world"][:200])

result["passed"] = sum(1 for k, v in result["assertions"].items()
                       if isinstance(v, bool) and v)
result["failed"] = [k for k, v in result["assertions"].items()
                    if isinstance(v, bool) and not v]
out_json = BUILD / ("_openwrt_signature_distribution%s.json" %
                    ("_reinstall" if REINSTALL else ""))
out_json.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
print("\nPASSED=%d FAILED=%s  EVIDENCE=%s" % (result["passed"], result["failed"], out_json))
cli.close()
raise SystemExit(0 if not result["failed"] else 1)
