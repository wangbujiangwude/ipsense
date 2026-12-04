#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""owrt_fw · ipsense-agent-bridge 的 OpenWrt 专用处置后端（2026-12-03 新增）。

为什么单独一份：
  * skill 原本的 fw.py 是 **fnOS 单通道**：只写 /usr/trim/etc/fw.conf 的
    allow:false 入站规则 + systemctl restart security_service。OpenWrt 上既没有
    /usr/trim，也没有 systemd/security_service，整条链路不可用。
  * OpenWrt 22.03 起默认 firewall4(fw4) + nftables，官方推荐的持久化界面是
    UCI /etc/config/firewall（LuCI「网络 → 防火墙」可见、重启保持）。
    这与 fnOS「写原生防火墙配置 + reload 服务 + UI 可审计」是同一语义。
  * 因此这里把 OpenWrt 的处置后端单独实现，fw.py 只在 platform=openwrt 时
    分派过来；fnOS 的 native 后端一个字节都不改。

两个后端：
  fw4   —— 默认。UCI config rule（name 前缀 ipsense-ban:、src=wan、
           src_ip=<ip>、proto=all、target=REJECT）+ uci commit +
           /etc/init.d/firewall reload。零额外安装、持久化、LuCI 可见。
           按官方 wiki：只给 src 不给 dest 的规则匹配 incoming/input 流量。
  banip —— 可选。banIP 的本地 /etc/banip/banip.blocklist + reload。
           适合大批量 IP；但 banIP 需用户自行 apk 安装，且该黑名单是共享文件：
           本工具只增删自己登记的 IP 行，原本就存在的条目绝不删除。

红线（与主包 / SKILL.md 一致）：
  * 本模块只在 agent 侧由用户标注后调用；主包不调用 fw、不读处置结果。
  * 不读 / 不写 orders.json，不碰 keyauth，不改用户其它防火墙规则。
  * 不直接执行 `nft add rule` 之类的易失命令（fnOS 上 iptables 重启即失的
    教训同样适用），也不做开机自启脚本 / 冗余加固。
  * 不下发 TTL 后台脚本：OpenWrt 无 systemd、setsid/python3 不保证可用，
    临时封禁一律由 rules.json 的 expires + fw status/list 惰性补删兜底。

本模块不 import mh / paramiko / fw，不自己建连接：所有远端命令都通过调用方
注入的 run(cmd, sudo=False, timeout=40) -> (rc, stdout, stderr) 执行，
便于离线自测完整替换成假 runner。

★ 真机环境（2026-12-04 修复）：iStoreOS / OpenWrt 默认以 root 登录且系统里
  没有 sudo 命令，因此本模块所有 run 调用都直连执行、不带提权；设备也没有
  base64，状态写盘改用 printf + 同目录 tmp + mv 原子替换，不依赖任何额外
  二进制。fnOS 侧 fw.py 的 native 链路仍走原来的提权与解码方式，零回归。
"""
import json
import shlex
import time

BACKENDS = ("fw4", "banip")

NAME_PREFIX = "ipsense-ban:"
FW4_CONF = "/etc/config/firewall"
FW4_RELOAD = "/etc/init.d/firewall reload"
BANIP_BLOCKLIST = "/etc/banip/banip.blocklist"
BANIP_RELOAD = "/etc/init.d/banip reload"

STATE_DIR = "/etc/ipsense/data-full/fw"
STATE = STATE_DIR + "/rules.json"
FW4_BACKUP = STATE_DIR + "/firewall.bak"
BANIP_BACKUP = STATE_DIR + "/banip.blocklist.bak"

# uci show firewall 的行形如 firewall.@rule[20].name='ipsense-ban:1.2.3.4'
# 倒序删，避免删除时索引整体前移。
_SED_IDX = r"sed -E 's/^firewall\.@rule\[([0-9]+)\]\.name=.*/\1/' | sort -rn"


def rule_name(ip):
    return NAME_PREFIX + ip


def _script(lines):
    return "\n".join(lines)


def _drop_fw4(name):
    return ("IDX=$(uci show firewall 2>/dev/null | "
            "grep -F \".name='%s'\" | %s);\n"
            "for i in $IDX; do uci delete \"firewall.@rule[$i]\"; done" %
            (name, _SED_IDX))


# ---------------- 命令生成（可被自测直接断言） ----------------
def fw4_add_script(ip):
    """写一条 UCI input REJECT 规则；先按 name 精确删同 IP 旧规则，保证幂等。"""
    nm = rule_name(ip)
    return _script([
        "set -e",
        "mkdir -p %s" % shlex.quote(STATE_DIR),
        "[ -f %s ] || cp -a %s %s 2>/dev/null || true" %
        (shlex.quote(FW4_BACKUP), shlex.quote(FW4_CONF),
         shlex.quote(FW4_BACKUP)),
        _drop_fw4(nm),
        "uci add firewall rule >/dev/null",
        "uci set firewall.@rule[-1].name='%s'" % nm,
        "uci set firewall.@rule[-1].src='wan'",
        "uci set firewall.@rule[-1].src_ip=%s" % shlex.quote(ip),
        "uci set firewall.@rule[-1].proto='all'",
        "uci set firewall.@rule[-1].target='REJECT'",
        "uci commit firewall",
        "echo FW4_ADDED",
    ])


def fw4_del_script(ip):
    return _script([
        "set -e",
        _drop_fw4(rule_name(ip)),
        "if [ -z \"$IDX\" ]; then echo FW4_NOOP; "
        "else uci commit firewall; echo FW4_DELETED; fi",
    ])


def fw4_list_script():
    return ("uci show firewall 2>/dev/null | "
            "grep -F \".name='%s\" || true" % NAME_PREFIX)


def banip_add_script(ip):
    q = shlex.quote(ip)
    bl = shlex.quote(BANIP_BLOCKLIST)
    bk = shlex.quote(BANIP_BACKUP)
    return _script([
        "set -e",
        "mkdir -p %s /etc/banip" % shlex.quote(STATE_DIR),
        "if [ -f " + bl + " ]; then "
        "[ -f " + bk + " ] || cp -a " + bl + " " + bk + " 2>/dev/null || true; "
        "else : > " + bl + "; fi",
        "if grep -Fxq " + q + " " + bl + "; then echo BANIP_PREEXISTING; "
        "else printf '%s\\n' " + q + " >> " + bl + "; echo BANIP_ADDED; fi",
    ])


def banip_del_script(ip):
    q = shlex.quote(ip)
    bl = shlex.quote(BANIP_BLOCKLIST)
    return _script([
        "set -e",
        "if [ ! -f " + bl + " ]; then echo BANIP_NOOP; "
        "elif grep -Fxq " + q + " " + bl + "; then "
        "grep -Fxv " + q + " " + bl + " > " + bl + ".ipsense.tmp && "
        "mv -f " + bl + ".ipsense.tmp " + bl + " && chmod 644 " + bl + "; "
        "echo BANIP_DELETED; else echo BANIP_NOOP; fi",
    ])


def banip_list_script():
    return ("[ -f %s ] && cat %s || true" %
            (shlex.quote(BANIP_BLOCKLIST), shlex.quote(BANIP_BLOCKLIST)))


def reload_cmd(backend):
    return FW4_RELOAD if backend == "fw4" else BANIP_RELOAD


def probe_script(backend):
    if backend == "fw4":
        return ("command -v uci; echo ---; command -v fw4; echo ---; "
                "ls -l %s 2>/dev/null; echo ---; "
                "uci -q get firewall.@defaults[0].input 2>/dev/null; echo ---; "
                "ls -l %s 2>/dev/null" %
                (shlex.quote(FW4_CONF), shlex.quote(FW4_RELOAD.split()[0])))
    return ("ls -l %s 2>/dev/null; echo ---; "
            "ls -l %s 2>/dev/null; echo ---; "
            "%s status 2>/dev/null | head -6" %
            (shlex.quote(BANIP_RELOAD.split()[0]),
             shlex.quote(BANIP_BLOCKLIST),
             shlex.quote(BANIP_RELOAD.split()[0])))


def dry_plan(backend, ip, ttl):
    if backend == "fw4":
        plan = [
            "首次写入前备份 %s → %s" % (FW4_CONF, FW4_BACKUP),
            "按 name='%s' 精确删除同 IP 旧规则（幂等，不碰其它规则）" %
            rule_name(ip),
            "uci add firewall rule：src=wan / src_ip=%s / proto=all / "
            "target=REJECT（官方语义：只给 src 不给 dest = input 入站）" % ip,
            "uci commit firewall",
            "%s（调用 fw4 reload，即时生效且重启保持、LuCI 可见）" % FW4_RELOAD,
        ]
    else:
        plan = [
            "备份 %s → %s（仅首次）" % (BANIP_BLOCKLIST, BANIP_BACKUP),
            "把 %s 精确追加到 banIP 本地黑名单（已存在则不重复写）" % ip,
            "%s（重新加载 nftables Sets）" % BANIP_RELOAD,
        ]
    plan.append(
        ("登记 expires=%ds；OpenWrt 不下发 TTL 后台脚本，"
         "由 fw status / fw list 惰性补删兜底" % ttl) if ttl > 0
        else "登记为永久规则（无到期时间）")
    return plan


# ---------------- 结果解析 ----------------
def parse_fw4_list(out):
    res = []
    for line in (out or "").splitlines():
        line = line.strip()
        if ".name='" not in line or NAME_PREFIX not in line:
            continue
        val = line.split(".name='", 1)[1].rstrip("'")
        if val.startswith(NAME_PREFIX):
            res.append({"ip": val[len(NAME_PREFIX):], "raw": line})
    return res


def parse_banip_list(out, ip_set):
    res = []
    for line in (out or "").splitlines():
        v = line.strip()
        if v and not v.startswith("#") and v in ip_set:
            res.append({"ip": v, "raw": v})
    return res


def parse_probe(backend, out):
    o = out or ""
    if backend == "fw4":
        return {"uci": "uci" in o.split("---")[0],
                "fw4": "fw4" in (o.split("---")[1] if len(o.split("---")) > 1 else ""),
                "firewall_conf": FW4_CONF in o,
                "init_script": FW4_RELOAD.split()[0] in o,
                "note": "OpenWrt 默认 fw4/nftables，UCI 配置落盘、重启保持"}
    return {"banip_init": BANIP_RELOAD.split()[0] in o,
            "banip_blocklist": BANIP_BLOCKLIST in o,
            "banip_status": "active" in o.lower() or "banIP" in o,
            "note": "banIP 需用户自行 apk add luci-app-banip；未安装时 fw4 仍可用"}


# ---------------- 状态登记（落在设备 /etc/ipsense/data-full/fw/） ----------------
def load_state(run):
    rc, out, err = run("cat %s 2>/dev/null || echo '{}'" % shlex.quote(STATE))
    try:
        d = json.loads((out or "").strip() or "{}")
    except (ValueError, TypeError):
        d = {}
    d.setdefault("version", 1)
    d.setdefault("rules", [])
    return d


def save_state(run, st):
    """把登记写进 rules.json，不依赖设备上的 base64。

    2026-12-04 真机修复：iStoreOS / OpenWrt 没有 base64，原实现用
    `echo <b64> | base64 -d > rules.json`，命令失败时 `>` 已把原文件截成 0 B。
    这里改用 POSIX printf 的八进制转义（\\ooo）：把 JSON 的 UTF-8 字节逐个
    编成 \\ooo 放进格式串，格式串里没有 %、没有引号、没有会被 shell 或
    printf 二次解释的反斜杠，busybox ash / bash 都支持；写同目录 tmp 再
    mv 原子替换，写入失败也不会损坏已有登记。
    """
    text = json.dumps(st, ensure_ascii=False, separators=(",", ":"))
    payload = "".join("\\%03o" % b for b in (text + "\n").encode("utf-8"))
    tmp = STATE + ".tmp"
    cmd = ("mkdir -p %s && printf '%s' > %s && "
           "chmod 644 %s && mv -f %s %s" %
           (shlex.quote(STATE_DIR), payload, shlex.quote(tmp),
            shlex.quote(tmp), shlex.quote(tmp), shlex.quote(STATE)))
    rc, out, err = run(cmd)
    return rc == 0


# ---------------- 后端操作（run 由 fw.py 注入） ----------------
def add(run, backend, ip):
    if backend == "fw4":
        rc, out, err = run(fw4_add_script(ip), sudo=False, timeout=40)
        ok = rc == 0 and "FW4_ADDED" in (out or "")
        return {"ok": ok, "preexisting": False,
                "note": ("已写入 %s 的 input REJECT 规则 name=%s"
                         "（uci commit 已落盘）" % (FW4_CONF, rule_name(ip)))
                if ok else ("fw4 写入失败：" + (err or out or "").strip()[:160])}
    rc, out, err = run(banip_add_script(ip), sudo=False, timeout=40)
    pre = "BANIP_PREEXISTING" in (out or "")
    ok = rc == 0 and ("BANIP_ADDED" in (out or "") or pre)
    return {"ok": ok, "preexisting": pre,
            "note": ("该 IP 原本已在 %s，不重复写入、解封时也不删除" %
                     BANIP_BLOCKLIST) if pre else
            ("已追加 %s 到 %s" % (ip, BANIP_BLOCKLIST)) if ok else
            ("banIP 写入失败：" + (err or out or "").strip()[:160])}


def delete(run, backend, ip, preexisting=False):
    if backend == "banip" and preexisting:
        return {"ok": True, "changed": True,
                "note": "该 IP 原本就在 banIP 黑名单，保留不动；只清本工具登记"}
    if backend == "fw4":
        rc, out, err = run(fw4_del_script(ip), sudo=False, timeout=40)
        changed = rc == 0 and "FW4_DELETED" in (out or "")
        ok = rc == 0 and ("FW4_DELETED" in (out or "") or
                          "FW4_NOOP" in (out or ""))
        return {"ok": ok, "changed": changed,
                "note": ("已删除 %s 并 uci commit" % rule_name(ip)) if changed
                else ("fw4 无本工具规则" if ok else
                      "fw4 删除失败：" + (err or out or "").strip()[:160])}
    rc, out, err = run(banip_del_script(ip), sudo=False, timeout=40)
    changed = rc == 0 and "BANIP_DELETED" in (out or "")
    ok = rc == 0 and ("BANIP_DELETED" in (out or "") or
                      "BANIP_NOOP" in (out or ""))
    return {"ok": ok, "changed": changed,
            "note": ("已从 %s 精确移除 %s" % (BANIP_BLOCKLIST, ip)) if changed
            else ("banIP 黑名单无该行" if ok else
                  "banIP 删除失败：" + (err or out or "").strip()[:160])}


def list_rules(run, backend, st=None):
    if backend == "fw4":
        rc, out, err = run(fw4_list_script(), sudo=False, timeout=30)
        return parse_fw4_list(out)
    rc, out, err = run(banip_list_script(), sudo=False, timeout=30)
    ip_set = set(r.get("ip", "") for r in (st or {}).get("rules", []))
    return parse_banip_list(out, ip_set)


def reload(run, backend):
    try:
        rc, out, err = run(reload_cmd(backend), sudo=False, timeout=40)
        return {"ok": rc == 0,
                "note": ((out or "").strip() or "reload OK")[:160] if rc == 0
                else ("reload 失败：" + (err or out or "").strip()[:160])}
    except Exception as ex:
        return {"ok": False, "note": "reload 异常：" + repr(ex)}


def probe(run, backend):
    rc, out, err = run(probe_script(backend), sudo=False, timeout=30)
    return parse_probe(backend, out)


def prune_expired(run, backend, st):
    """TTL 惰性补删：OpenWrt 无后台脚本，靠 fw status/list 调用时补齐。"""
    now = time.time()
    keep, changed, need_reload = [], False, False
    for r in st["rules"]:
        if r.get("expires", 0) and r["expires"] <= now:
            d = delete(run, backend, r["ip"], bool(r.get("preexisting")))
            if d["ok"] and d["changed"]:
                need_reload = True
            changed = True
        else:
            keep.append(r)
    st["rules"] = keep
    if need_reload:
        reload(run, backend)
    return changed
