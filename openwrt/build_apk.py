# -*- coding: utf-8 -*-
"""
B 路线打包：把 Rust 交叉二进制 + xdb + procd 集成文件打成 OpenWrt 25.12 的 .apk (ADB v3)。

流程（只在目标机 /tmp/ipsense-build 下工作，不碰系统路径）：
  1. 本地组装 payload（build/_apk_staging）
  2. 生成 lib/apk/packages/<name>.list / .conffiles_static（sha256）
  3. SFTP 上传到目标机，chmod 修正权限（root:root）
  4. 调用 Alpine 静态 apk-tools 3.0.11 的 `apk mkpkg`（本机 apk 3.0.5 无此子命令）
  5. 远端 adbdump / verify 自检，回拉 .apk 到 openwrt/dist/
  6. 落证据 JSON

产物是未签名包，安装时用 `apk add --allow-untrusted <file>`。
"""
import hashlib
import json
import os
import pathlib
import posixpath
import shutil
import stat
import sys
import paramiko

ROOT = pathlib.Path(__file__).resolve().parent.parent          # ipsense/
OW = ROOT / "openwrt"
BUILD = ROOT / "build"
DIST = OW / "dist"
STAGE = BUILD / "_apk_staging"
CRED = pathlib.Path.home() / ".workbuddy" / "secrets" / "openwrt_cred.txt"
CFG = dict(l.split("=", 1) for l in CRED.read_text(encoding="utf-8").splitlines() if "=" in l)
HOST, PORT = CFG["OPENWRT_HOST"], int(CFG["OPENWRT_PORT"])
USER, PASS = CFG["OPENWRT_USER"], CFG["OPENWRT_PASS"]

NAME = "ipsense-owrt"
VERSION = "0.3.0-r1"
ARCH = "aarch64_generic"
REMOTE_ROOT = "/tmp/ipsense-build"
REMOTE_FS = REMOTE_ROOT + "/rootfs"
REMOTE_SCRIPTS = REMOTE_ROOT + "/scripts"
REMOTE_APK_STATIC = "/tmp/apkstatic/sbin/apk.static"
OUT_NAME = "%s-%s%s.apk" % (NAME, VERSION, "-signed" if "--sign-key" in sys.argv[1:] else "")
# 可选签名：python openwrt/build_apk.py --sign-key <本地 RSA 私钥>
# 私钥临时上传到目标机 /tmp 参与 mkpkg，打包结束即删除，绝不落 dist/ 或仓库。
SIGN_KEY_LOCAL = None
if "--sign-key" in sys.argv[1:]:
    _a = sys.argv[1:]
    SIGN_KEY_LOCAL = pathlib.Path(_a[_a.index("--sign-key") + 1])
REMOTE_SIGN_KEY = REMOTE_ROOT + "/signing.rsa"

BIN_SRC = OW / "ipsense-owrt" / "target" / "aarch64-unknown-linux-musl" / "release" / "ipsense-owrt"
XDB_SRC = ROOT / "src" / "app" / "server" / "data" / "ip2region_v4.xdb"
ROOTFS_SRC = OW / "rootfs"
SCRIPTS_SRC = OW / "scripts"
LITE_LUCI_SRC = OW / "lite-luci"

MODES = {
    "/usr/bin/ipsense-owrt": 0o755,
    "/etc/init.d/ipsense": 0o755,
}

result = {"name": NAME, "version": VERSION, "arch": ARCH, "host": HOST,
          "remote_work": REMOTE_ROOT, "steps": [], "files": []}


def sha256(b):
    h = hashlib.sha256()
    h.update(b)
    return h.hexdigest()


def log(msg):
    print(msg)


def main():
    DIST.mkdir(parents=True, exist_ok=True)
    if not BIN_SRC.exists():
        raise SystemExit("binary missing: %s (run cargo build --release --offline first)" % BIN_SRC)
    if not XDB_SRC.exists():
        raise SystemExit("xdb missing: %s" % XDB_SRC)

    # ---------- 1) 本地组装 payload ----------
    if STAGE.exists():
        shutil.rmtree(STAGE)
    STAGE.mkdir(parents=True)

    def put(rel, data, mode=0o644):
        p = STAGE / rel.lstrip("/")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        os.chmod(p, mode)
        return "/" + rel.lstrip("/")

    bin_b = BIN_SRC.read_bytes()
    xdb_b = XDB_SRC.read_bytes()
    put("usr/bin/ipsense-owrt", bin_b, 0o755)
    put("usr/share/ipsense/ip2region_v4.xdb", xdb_b, 0o644)
    for p in sorted(ROOTFS_SRC.rglob("*")):
        if p.is_file():
            rel = p.relative_to(ROOTFS_SRC).as_posix()
            put(rel, p.read_bytes(), 0o755 if rel == "etc/init.d/ipsense" else 0o644)

    # ---- LuCI 入口随轻量包一起发（菜单 / ACL / 服务控制页，管 ipsense）----
    # 文件名用 ipsense-owrt-lite.*，菜单路径 admin/services/ipsense-lite，
    # 与完整包 ipsense-owrt-full.* / ipsense-full 零路径冲突，两包可单独或并存安装。
    luci_files = 0
    if LITE_LUCI_SRC.is_dir():
        for p in sorted(LITE_LUCI_SRC.rglob("*")):
            if p.is_file():
                rel = p.relative_to(LITE_LUCI_SRC).as_posix()
                put(rel, p.read_bytes(), 0o644)
                luci_files += 1
    result["luci_files"] = luci_files
    assert luci_files >= 3, "轻量版 LuCI 入口文件缺失（menu.d / acl.d / view）"

    # ---------- 2) apk 元数据 ----------
    meta_dir = STAGE / "lib" / "apk" / "packages"
    meta_dir.mkdir(parents=True, exist_ok=True)
    conf_path = "/etc/config/ipsense"
    conf_hash = sha256((STAGE / "etc/config/ipsense").read_bytes())
    (meta_dir / (NAME + ".conffiles_static")).write_text(
        "%s %s\n" % (conf_path, conf_hash), encoding="utf-8")
    # .list 含除自身外的所有文件（与 OpenWrt include/package-pack.mk 一致）
    all_files = sorted("/" + p.relative_to(STAGE).as_posix()
                       for p in STAGE.rglob("*") if p.is_file()
                       and p.relative_to(STAGE).as_posix() != "lib/apk/packages/%s.list" % NAME)
    (meta_dir / (NAME + ".list")).write_text("\n".join(all_files) + "\n", encoding="utf-8")

    file_records = []
    for p in sorted(STAGE.rglob("*")):
        if not p.is_file():
            continue
        rel = "/" + p.relative_to(STAGE).as_posix()
        b = p.read_bytes()
        file_records.append({"path": rel, "size": len(b), "sha256": sha256(b),
                             "mode": oct(stat.S_IMODE(p.stat().st_mode))})
    result["files"] = file_records
    log("payload: %d files, %.2f MiB" % (len(file_records), sum(f["size"] for f in file_records) / 1048576))

    # ---------- 3) 上传 ----------
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, port=PORT, username=USER, password=PASS, timeout=15,
              allow_agent=False, look_for_keys=False)

    def run(cmd, timeout=180):
        _, o, e = c.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        rc = o.channel.recv_exit_status()
        result["steps"].append({"cmd": cmd[:200], "exit": rc, "stdout": out[-900:], "stderr": err[-500:]})
        return rc, out, err

    run("rm -rf %s && mkdir -p %s %s" % (REMOTE_ROOT, REMOTE_FS, REMOTE_SCRIPTS))
    sftp = c.open_sftp()

    def ensure_remote_dir(d):
        try:
            sftp.stat(d)
        except IOError:
            parts = d.strip("/").split("/")
            cur = ""
            for part in parts:
                cur += "/" + part
                try:
                    sftp.stat(cur)
                except IOError:
                    sftp.mkdir(cur)

    for rec in file_records:
        rel = rec["path"].lstrip("/")
        local = STAGE / rel
        remote = REMOTE_FS + "/" + rel
        ensure_remote_dir(posixpath.dirname(remote))
        sftp.put(str(local), remote)
        sftp.chmod(remote, MODES.get(rec["path"], 0o644))
    for p in sorted(SCRIPTS_SRC.iterdir()):
        if p.is_file():
            remote = REMOTE_SCRIPTS + "/" + p.name
            sftp.put(str(p), remote)
            sftp.chmod(remote, 0o755)
    if SIGN_KEY_LOCAL:
        if not SIGN_KEY_LOCAL.exists():
            raise SystemExit("sign key missing: %s" % SIGN_KEY_LOCAL)
        sftp.put(str(SIGN_KEY_LOCAL), REMOTE_SIGN_KEY)
        sftp.chmod(REMOTE_SIGN_KEY, 0o600)
    sftp.close()
    log("uploaded payload + scripts to %s%s" %
        (REMOTE_FS, " (+tmp signing key)" if SIGN_KEY_LOCAL else ""))

    # ---------- 4) mkpkg ----------
    info = [
        ("name", NAME), ("version", VERSION),
        ("description", "ipsense OpenWrt observe-only conntrack/logread/IP geo collector"),
        ("arch", ARCH), ("license", "MIT"), ("origin", "ipsense-openwrt-port"),
        ("url", "https://github.com/wangbujiangwude/ipsense"),
        ("maintainer", "laowang"),
    ]
    info_args = " ".join('--info "%s:%s"' % (k, v) for k, v in info)
    scripts = [
        ("post-install", "post-install"),
        ("post-upgrade", "post-upgrade"),
        ("pre-deinstall", "pre-deinstall"),
    ]
    script_args = " ".join('--script "%s:%s/%s"' % (hook, REMOTE_SCRIPTS, f) for hook, f in scripts)
    out_remote = REMOTE_ROOT + "/" + OUT_NAME
    sign_arg = ('--sign-key "%s"' % REMOTE_SIGN_KEY) if SIGN_KEY_LOCAL else ""
    mk = ("cd %s && SOURCE_DATE_EPOCH=0 %s mkpkg %s %s %s "
          "--files \"%s\" --output \"%s\" 2>&1") % (
              REMOTE_ROOT, REMOTE_APK_STATIC, info_args, sign_arg, script_args,
              REMOTE_FS, out_remote)
    rc, out, err = run(mk, 240)
    log("mkpkg exit=%s\n%s" % (rc, (out or err)[-1500:]))
    if rc != 0:
        raise SystemExit("mkpkg failed")

    # ---------- 5) 远端自检 ----------
    checks = {
        "ls": "ls -l %s" % out_remote,
        "adbdump": "apk adbdump %s 2>&1 | head -40" % out_remote,
        "verify": "apk verify --allow-untrusted %s 2>&1 | head -20" % out_remote,
        "filecount": "apk adbdump %s 2>&1 | grep -c 'path:'" % out_remote,
    }
    for k, cmd in checks.items():
        rc, out, err = run(cmd, 120)
        result["check_" + k] = (out or err).strip()[-1600:]
        log("--- %s ---\n%s" % (k, result["check_" + k][-700:]))

    # ---------- 6) 回拉 ----------
    local_out = DIST / OUT_NAME
    sftp = c.open_sftp()
    sftp.get(out_remote, str(local_out))
    sftp.close()
    if SIGN_KEY_LOCAL:
        run("rm -f %s" % REMOTE_SIGN_KEY)
    c.close()
    b = local_out.read_bytes()
    result["signed"] = bool(SIGN_KEY_LOCAL)
    result["output"] = str(local_out)
    result["output_bytes"] = len(b)
    result["output_sha256"] = sha256(b)
    result["output_head_hex"] = b[:16].hex()
    log("APK: %s (%d B, sha256=%s)" % (local_out, len(b), result["output_sha256"]))

    ev = BUILD / "_openwrt_apk_build.json"
    ev.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    log("EVIDENCE: %s" % ev)


if __name__ == "__main__":
    main()
