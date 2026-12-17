# -*- coding: utf-8 -*-
"""
④ 附带：为 OpenWrt 24.10 及更早（opkg / .ipk）生成包。
纯 Python 构造 ar 归档，不依赖系统 ar/opkg（目标机 25.12 上这两者都缺失）。

.ipk（OpenWrt 24.10）= 外层 gzip tar，内含三个成员（顺序与官方包一致）：
  ./debian-binary   "2.0\n"
  ./data.tar.gz     ./usr/bin/ipsense-owrt ./usr/share/ipsense/ip2region_v4.xdb
                    ./etc/config/ipsense ./etc/init.d/ipsense
  ./control.tar.gz  ./control ./conffiles ./postinst ./prerm

⚠ 边界：本脚本只生成产物并做结构自检。
   ★ 24.10 真机验证（官方 24.10.4 / QEMU aarch64）发现的历史错误：
   旧实现按 Debian `ar` 归档生成（!<arch>），opkg 24.10 一律报
   "pkg_init_from_file: Malformed package file"。官方 24.10 的 .ipk
   实际是 gzip tar（对照包 464xlat_13_aarch64_generic.ipk 实测）。
   现已改为 gzip tar；复验由 build/verify_openwrt_2410_ipk.py 完成。
"""
import gzip
import hashlib
import io
import json
import pathlib
import tarfile
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
OW = ROOT / "openwrt"
DIST = OW / "dist"
BUILD = ROOT / "build"

NAME = "ipsense-owrt"
VERSION = "0.3.0-r1"
ARCH = "aarch64_generic"
OUT = DIST / ("%s_%s_%s.ipk" % (NAME, VERSION, ARCH))

BIN_SRC = OW / "ipsense-owrt" / "target" / "aarch64-unknown-linux-musl" / "release" / "ipsense-owrt"
XDB_SRC = ROOT / "src" / "app" / "server" / "data" / "ip2region_v4.xdb"
ROOTFS = OW / "rootfs"
LITE_LUCI = OW / "lite-luci"

CONTROL = """Package: ipsense-owrt
Version: 0.3.0-r1
Depends: libc
Section: net
Architecture: aarch64_generic
Installed-Size: 11670
Maintainer: laowang
Description: ipsense OpenWrt observe-only conntrack/logread/IP geo collector
 Only reads /proc/net/nf_conntrack and logread. No firewall writes,
 no blocking, no auto-action, no online lookups.
"""

CONFFILES = "/etc/config/ipsense\n"

POSTINST = """#!/bin/sh
# observe-only service: enable + start, never touches firewall
/etc/init.d/ipsense enable 2>/dev/null || true
/etc/init.d/ipsense start 2>/dev/null || true
# LuCI 入口随轻量包安装：清菜单缓存 + 重载 rpcd
rm -f /tmp/luci-indexcache.*.json 2>/dev/null
[ -x /etc/init.d/rpcd ] && /etc/init.d/rpcd reload >/dev/null 2>&1
exit 0
"""

PRERM = """#!/bin/sh
/etc/init.d/ipsense stop 2>/dev/null || true
/etc/init.d/ipsense disable 2>/dev/null || true
rm -f /tmp/luci-indexcache.*.json 2>/dev/null
[ -x /etc/init.d/rpcd ] && /etc/init.d/rpcd reload >/dev/null 2>&1
exit 0
"""


def make_targz(entries):
    """entries: list of (arcname, bytes|None, mode) -> gzip tar bytes（mtime 固定，可复现）。

    data 为 None 表示目录条目：opkg 的 tar 解压器不会自动创建父目录，
    缺目录条目会让 /usr/share/ipsense/ip2region_v4.xdb 写入失败（24.10 真机实测）。
    """
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.USTAR_FORMAT) as tf:
        for arcname, data, mode in entries:
            ti = tarfile.TarInfo(arcname)
            ti.mode = mode
            ti.mtime = 0
            ti.uid = ti.gid = 0
            ti.uname = ti.gname = "root"
            if data is None:
                ti.type = tarfile.DIRTYPE
                ti.size = 0
                tf.addfile(ti)
            else:
                ti.size = len(data)
                tf.addfile(ti, io.BytesIO(data))
    raw = buf.getvalue()
    out = io.BytesIO()
    with gzip.GzipFile(fileobj=out, mode="wb", mtime=0) as gz:
        gz.write(raw)
    return out.getvalue()


def main():
    DIST.mkdir(parents=True, exist_ok=True)
    missing = [str(p) for p in (BIN_SRC, XDB_SRC) if not p.exists()]
    if missing:
        raise SystemExit("missing inputs: %s" % missing)

    data_files = [
        ("./usr/bin/ipsense-owrt", BIN_SRC.read_bytes(), 0o755),
        ("./usr/share/ipsense/ip2region_v4.xdb", XDB_SRC.read_bytes(), 0o644),
    ]
    for p in sorted(ROOTFS.rglob("*")):
        if p.is_file():
            rel = "./" + p.relative_to(ROOTFS).as_posix()
            # apk 专有元数据不进 opkg 包（.list / .conffiles / .conffiles_static 由 opkg 自己管理）
            if rel.startswith("./lib/apk/"):
                continue
            mode = 0o755 if rel.endswith("etc/init.d/ipsense") else 0o644
            data_files.append((rel, p.read_bytes(), mode))
    # 轻量包自带 LuCI 菜单 / ACL / 服务控制页（管 ipsense，与完整包零路径冲突）
    if LITE_LUCI.is_dir():
        for p in sorted(LITE_LUCI.rglob("*")):
            if p.is_file():
                rel = "./" + p.relative_to(LITE_LUCI).as_posix()
                data_files.append((rel, p.read_bytes(), 0o644))

    # 目录条目：opkg 的 tar 解压器不会自动创建父目录，按文件路径补齐所有父目录
    dirs = {"./"}
    for rel, _, _ in data_files:
        d = rel.rsplit("/", 1)[0] + "/"
        while d not in dirs and d != "./":
            dirs.add(d)
            d = d.rsplit("/", 2)[0] + "/" if d.count("/") > 1 else "./"
    data_entries = [(d, None, 0o755) for d in sorted(dirs, key=lambda x: (x.count("/"), x))
                    if d != "./"] + [("./", None, 0o755)]
    data_entries += sorted(data_files, key=lambda x: x[0])

    control_entries = [
        ("./", None, 0o755),
        ("./control", CONTROL.encode("utf-8"), 0o644),
        ("./conffiles", CONFFILES.encode("utf-8"), 0o644),
        ("./postinst", POSTINST.encode("utf-8"), 0o755),
        ("./prerm", PRERM.encode("utf-8"), 0o755),
    ]

    control_gz = make_targz(control_entries)
    data_gz = make_targz(data_entries)

    blob = b"!<arch>\n"
    # 24.10 的 opkg 读的是 gzip tar（不是 ar）：外层三成员顺序照抄官方包。
    blob = make_targz([
        ("./debian-binary", b"2.0\n", 0o644),
        ("./data.tar.gz", data_gz, 0o644),
        ("./control.tar.gz", control_gz, 0o644),
    ])
    OUT.write_bytes(blob)

    # ---- 结构自检（不依赖系统 ar / opkg） ----
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tf:
        outer = {m.name: tf.extractfile(m).read() for m in tf.getmembers()}
    assert set(outer) == {"./debian-binary", "./data.tar.gz", "./control.tar.gz"}, list(outer)
    members = [(k[2:], v) for k, v in outer.items()]
    ctl = outer["./control.tar.gz"]
    dat = outer["./data.tar.gz"]

    def list_tar(b):
        with tarfile.open(fileobj=io.BytesIO(b), mode="r:gz") as tf:
            return [(m.name, m.size, oct(m.mode)) for m in tf.getmembers()]

    result = {
        "output": str(OUT),
        "output_bytes": len(blob),
        "sha256": hashlib.sha256(blob).hexdigest(),
        "ipk_format": "gzip-tar (OpenWrt 24.10 / opkg)",
        "ipk_members": [n for n, _ in members],
        "debian_binary": dict(members)["debian-binary"].decode("ascii").strip(),
        "control_files": list_tar(ctl),
        "data_files": list_tar(dat),
        "control_gz_bytes": len(ctl),
        "data_gz_bytes": len(dat),
        "validation": "见 build/_openwrt_2410_ipk_realverify.json（官方 24.10.4 / QEMU aarch64 真机 opkg install 复验）",
        "note": "24.10 真机发现 ar 格式被 opkg 判为 Malformed package file；已按官方 gzip-tar 格式重建，复验见证据 JSON。",
    }
    ev = BUILD / "_openwrt_ipk_build.json"
    ev.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print("IPK:", OUT, result["output_bytes"], "B", "sha256", result["sha256"])
    print("ipk members:", result["ipk_members"])
    print("control:", [x[0] for x in result["control_files"]])
    print("data:", [x[0] for x in result["data_files"]])
    print("EVIDENCE:", ev)


if __name__ == "__main__":
    main()
