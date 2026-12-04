#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ipsense 介绍页「动态数据」管理工具（本地运行，零 NAS 侧依赖）。

网站是纯静态站（nginx 只读 bind mount），动态数据只有两个 JSON 文件：

    site/stats.json     访问统计（总/今日访问、总/今日访客、近 7 日）
    site/sponsors.json  赞赏记录（昵称/金额/日期/标签）

本脚本全部在本机完成聚合与录入，NAS 只被动接收这两个文件。
不需要在 NAS 上装 Python、不需要改容器、不需要改 nginx 配置。
stats --remote 通过 OESP_PASS + sudo -S 只读拉取容器日志（SSH 用户不在 docker 组），
并在本机把 UTC 日志时间换算成 Asia/Shanghai 后再按天聚合。

用法：
    python tools/site_live.py check
    python tools/site_live.py stats --demo
    python tools/site_live.py stats --remote [--sync]
    python tools/site_live.py stats --log access.log [--sync]
    python tools/site_live.py add "张三" 30 [--tag 首赞] [--date "2026-11-28 15:03:12"]
                                  [--anonymous] [--sync]
    python tools/site_live.py list
    python tools/site_live.py undemo
    python tools/site_live.py sync [--what stats|sponsors|skill|all] [--pull-sponsors-first]

★ 授权边界：任何写入 NAS 的动作都必须显式带 --sync 或使用 sync 子命令。
  默认只改本地 site/ 下的文件，不会碰真机。
"""

import argparse
import hashlib
import json
import os
import re
import shlex
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
STATS = SITE / "stats.json"
SPONSORS = SITE / "sponsors.json"
SKILL_ZIP = SITE / "ipsense-agent-bridge.zip"
STATE = SITE / ".stats_state.json"

HOST = "192.168.3.5"
REMOTE_DIR = "/vol1/docker/ipsense-site"
CONTAINER = "ipsense-site"
CRED_FILE = Path.home() / ".workbuddy" / "secrets" / "oesp_cred.txt"

# nginx combined log（官方镜像默认 UTC +0000，见 parse_ts 的时区换算）:
# 192.168.3.10 - - [28/Nov/2026:15:03:12 +0000] "GET / HTTP/1.1" 200 333808 "-" "UA"
LOG_RE = re.compile(
    r'^(\S+)\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"(\S+)\s+(\S+)[^"]*"\s+(\d{3})\s'
)
STATIC_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".bmp",
    ".css", ".js", ".mjs", ".map", ".json", ".webmanifest", ".zip",
    ".woff", ".woff2", ".ttf", ".eot", ".otf", ".txt", ".pdf", ".mp4",
}
PAGE_PATHS = {"/", "/index.html", "/index.htm"}
KEEP_DAYS = 120          # 状态文件里保留的历史天数
CHART_DAYS = 7           # 输出给前端的柱状图天数
MAX_LOG_LINES = 200000   # docker logs 单次拉取上限，防止日志膨胀拖垮 SSH 传输
LOCAL_TZ = timezone(timedelta(hours=8))  # Asia/Shanghai；nginx 官方镜像日志默认 UTC


# ---------------------------------------------------------------- utilities
def read_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path, obj):
    """UTF-8 + 纯 LF + 2 空格缩进，保证与前端 / FPK 打包的换行约定一致。"""
    txt = json.dumps(obj, ensure_ascii=False, indent=2) + "\n"
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(txt)


def md5_bytes(b):
    return hashlib.md5(b).hexdigest()


def ip_hash(ip):
    """只存摘要，不把访客明文 IP 落到状态文件里。"""
    return hashlib.sha256(ip.encode("utf-8")).hexdigest()[:16]


def now_str():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def is_page(path, status):
    if not status.isdigit() or int(status) >= 400:
        return False
    p = path.split("?", 1)[0]
    if p in PAGE_PATHS or p.endswith((".html", ".htm")):
        return True
    ext = os.path.splitext(p)[1].lower()
    if ext in STATIC_EXT:
        return False
    # 没有扩展名的自定义路径（如 /home）也算页面
    return ext == ""


def parse_ts(raw):
    """把 nginx 日志时间统一换算成本地时间（Asia/Shanghai）。

    nginx 官方镜像日志时区是 UTC（+0000）。若直接取日志里的日期，
    北京时间每天 08:00 之前的访问会被算进前一天，今日数与柱状图整体左移。
    """
    raw = raw.strip()
    try:
        dt = datetime.strptime(raw, "%d/%b/%Y:%H:%M:%S %z")
    except ValueError:
        dt = datetime.strptime(raw.split()[0], "%d/%b/%Y:%H:%M:%S").replace(
            tzinfo=timezone.utc
        )
    return dt.astimezone(LOCAL_TZ).replace(tzinfo=None)


def fmt_amount(v):
    """30 / ¥30 / 6.66 -> '¥30' / '¥6.66'"""
    s = str(v).strip().replace("¥", "").replace("￥", "")
    try:
        n = float(s)
    except ValueError:
        raise SystemExit("金额不是数字：%r" % v)
    if n <= 0:
        raise SystemExit("金额必须大于 0：%r" % v)
    return "¥%d" % int(n) if n == int(n) else "¥%.2f" % n


def read_cred():
    if not CRED_FILE.exists():
        raise SystemExit("找不到 SSH 凭据：%s" % CRED_FILE)
    d = {}
    for line in CRED_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    for k in ("OESP_USER", "OESP_PASS"):
        if k not in d:
            raise SystemExit("凭据缺少 %s" % k)
    return d


def ssh_connect():
    try:
        import paramiko
    except ImportError:
        raise SystemExit("需要 paramiko：pip install paramiko")
    d = read_cred()
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, port=22, username=d["OESP_USER"], password=d["OESP_PASS"],
              timeout=20, allow_agent=False, look_for_keys=False)
    return c


def push(files):
    """files: [(local_path, remote_name)]，上传后做 MD5 回读校验。"""
    print("[sync] 目标：%s@%s:%s/" % (read_cred()["OESP_USER"], HOST, REMOTE_DIR))
    for lp, name in files:
        print("  -> %s (%d B)" % (name, lp.stat().st_size))
    c = ssh_connect()
    try:
        sftp = c.open_sftp()
        for lp, name in files:
            remote = REMOTE_DIR + "/" + name
            sftp.put(str(lp), remote)
            local_md5 = md5_bytes(lp.read_bytes())
            _, o, _ = c.exec_command("md5sum %s | awk '{print $1}'" % remote)
            remote_md5 = o.read().decode("utf-8", "replace").strip()
            ok = remote_md5 == local_md5
            print("  %-20s md5 %s  %s" % (name, local_md5[:12], "OK" if ok else "MISMATCH!"))
            if not ok:
                raise SystemExit("回传 MD5 不一致，已停止")
        sftp.close()
    finally:
        c.close()
    print("[sync] 完成，容器是只读 bind mount，无需重启 nginx。")



def pull_sponsors_first():
    """★ 同步前字节级回拉线上 sponsors.json，防止用本地旧快照抹掉真实打赏。

    线上文件由 192.168.3.5:8098 的旁路管理服务写入，可能比仓库本地副本更新。
    显式开关，默认不启用；写回时校验 JSON 结构与纯 LF，按字节原样落盘。
    """
    c = ssh_connect()
    try:
        sftp = c.open_sftp()
        raw = sftp.open(REMOTE_DIR + "/sponsors.json", "rb").read()
        sftp.close()
    finally:
        c.close()
    if b"\r\n" in raw:
        raise SystemExit("线上 sponsors.json 含 CRLF，拒绝回拉")
    obj = json.loads(raw.decode("utf-8"))
    if not isinstance(obj.get("items"), list):
        raise SystemExit("线上 sponsors.json 结构异常，拒绝回拉")
    local = SPONSORS.read_bytes()
    if raw == local:
        print("[pull] sponsors.json 线上与本地一致（%d B / %d 条），无需回拉"
              % (len(raw), len(obj["items"])))
        return False
    SPONSORS.write_bytes(raw)          # 字节级回拉，保持线上原样
    print("[pull] 已用线上 sponsors.json 覆盖本地：%d B / %d 条（原 %d B）"
          % (len(raw), len(obj["items"]), len(local)))
    return True

# ---------------------------------------------------------------- stats
DEMO_STATS = {
    "demo": True,
    "source": "nginx access log / local aggregate",
    "updated_at": "2026-11-28 15:00:00",
    "total": 12847,
    "today": 236,
    "uv_total": 3921,
    "uv_today": 88,
    "days": [
        {"date": "2026-11-22", "pv": 168, "uv": 61},
        {"date": "2026-11-23", "pv": 204, "uv": 74},
        {"date": "2026-11-24", "pv": 191, "uv": 69},
        {"date": "2026-11-25", "pv": 227, "uv": 82},
        {"date": "2026-11-26", "pv": 263, "uv": 95},
        {"date": "2026-11-27", "pv": 219, "uv": 79},
        {"date": "2026-11-28", "pv": 236, "uv": 88},
    ],
    "note": "示例数据。运行 tools/site_live.py stats --remote --sync 从 NAS 的 nginx 访问日志聚合真实数据后，demo 会自动置为 false；页面每 60 秒重新读取一次，数据只在本机聚合，不上传任何访客信息。",
}


def load_state():
    if STATE.exists():
        try:
            s = read_json(STATE)
            s.setdefault("seen", {})
            s.setdefault("days", {})
            s.setdefault("uv_all", [])
            return s
        except Exception:
            pass
    return {"seen": {}, "days": {}, "uv_all": []}


def save_state(s):
    cutoff = (datetime.now().date() - timedelta(days=KEEP_DAYS)).isoformat()
    s["seen"] = {k: v for k, v in s["seen"].items() if k[:10] >= cutoff}
    s["days"] = {k: v for k, v in s["days"].items() if k >= cutoff}
    write_json(STATE, s)


def aggregate(text):
    """解析 nginx 日志文本，按事件去重后累积到状态文件，返回统计结果。"""
    state = load_state()
    seen = state["seen"]
    days = state["days"]
    uv_all = set(state["uv_all"])
    added = 0
    for line in text.splitlines():
        m = LOG_RE.match(line.strip())
        if not m:
            continue
        ip, ts_raw, method, path, status = m.groups()
        if method.upper() not in ("GET", "HEAD", "POST"):
            continue
        if not is_page(path, status):
            continue
        try:
            ts = parse_ts(ts_raw)
        except ValueError:
            continue
        d = ts.date().isoformat()
        h = ip_hash(ip)
        # 事件去重键：同一秒 + 同一访客 + 同一路径视为同一次访问，
        # 保证反复拉取全量 docker logs 不会重复计数。
        key = "%s|%s|%s|%s" % (d, ts.strftime("%H:%M:%S"), h, path.split("?", 1)[0])
        if key in seen:
            continue
        seen[key] = 1
        day = days.setdefault(d, {"pv": 0, "uv": []})
        day["pv"] = int(day.get("pv", 0)) + 1
        uv = set(day.get("uv", []))
        uv.add(h)
        day["uv"] = sorted(uv)
        uv_all.add(h)
        added += 1
    state["uv_all"] = sorted(uv_all)
    save_state(state)

    today = datetime.now().date()
    total = sum(int(v.get("pv", 0)) for v in days.values())
    today_pv = int(days.get(today.isoformat(), {}).get("pv", 0))
    uv_today = len(days.get(today.isoformat(), {}).get("uv", []))
    chart = []
    for i in range(CHART_DAYS - 1, -1, -1):
        d = (today - timedelta(days=i)).isoformat()
        v = days.get(d, {})
        chart.append({"date": d, "pv": int(v.get("pv", 0)), "uv": len(v.get("uv", []))})
    return {
        "demo": False,
        "source": "nginx access log / local aggregate",
        "updated_at": now_str(),
        "total": total,
        "today": today_pv,
        "uv_total": len(uv_all),
        "uv_today": uv_today,
        "days": chart,
        "note": "由 tools/site_live.py 在本机从 nginx 访问日志聚合，按日期+秒+访客摘要+路径去重；仅记录数量与 IP 摘要，不上传任何访客信息。",
    }, added


def cmd_stats(a):
    if a.demo:
        write_json(STATS, DEMO_STATS)
        print("[stats] 已写入示例数据 -> %s" % STATS)
    elif a.log:
        p = Path(a.log)
        if not p.exists():
            raise SystemExit("日志文件不存在：%s" % p)
        text = p.read_text(encoding="utf-8", errors="replace")
        out, added = aggregate(text)
        write_json(STATS, out)
        print("[stats] 解析 %s，新增 %d 次访问" % (p, added))
    elif a.remote:
        # SSH 用户不在 docker 组，但可用 OESP_PASS + sudo -S 提权只读拉取日志。
        # 只取 stdout（access log），不用 2>&1 混入 nginx error log。
        cred = read_cred()
        inner = "docker logs --tail %d %s 2>/dev/null" % (MAX_LOG_LINES, CONTAINER)
        cmd = "echo %s | sudo -S -p '' bash -c %s" % (
            shlex.quote(cred["OESP_PASS"]), shlex.quote(inner)
        )
        c = ssh_connect()
        try:
            _, o, e = c.exec_command(cmd, timeout=180)
            text = o.read().decode("utf-8", "replace")
            err = e.read().decode("utf-8", "replace").strip()
        finally:
            c.close()
        if not text.strip():
            raise SystemExit("未读到容器日志：%s（%s）" %
                             (CONTAINER, err[:200] or "stdout 为空"))
        print("[stats] 读到 %d 行容器日志（%s，sudo 提权只读）" %
              (len(text.splitlines()), CONTAINER))
        out, added = aggregate(text)
        write_json(STATS, out)
        print("[stats] 读取 %s 容器日志，新增 %d 次访问" % (CONTAINER, added))
    else:
        raise SystemExit("stats 需要 --demo / --log PATH / --remote 之一")
    print("  total=%s today=%s uv_total=%s uv_today=%s" %
          (read_json(STATS)["total"], read_json(STATS)["today"],
           read_json(STATS)["uv_total"], read_json(STATS)["uv_today"]))
    if a.sync:
        push([(STATS, "stats.json")])


# ---------------------------------------------------------------- sponsors
def cmd_add(a):
    d = read_json(SPONSORS)
    items = d.setdefault("items", [])
    rec = {
        "amount": fmt_amount(a.amount),
        "date": a.date or now_str(),
        "tag": a.tag or "",
    }
    if a.anonymous:
        rec["anonymous"] = True
    else:
        rec["name"] = a.name.strip()
    items.insert(0, rec)
    d["demo"] = False
    d["updated_at"] = now_str()
    if a.goal is not None:
        d["goal"] = a.goal
    write_json(SPONSORS, d)
    label = "匿名朋友" if a.anonymous else rec["name"]
    print("[add] 已录入：%s  %s  %s  %s" %
          (label, rec["amount"], rec["date"], rec["tag"] or "-"))
    print("  sponsors.json 共 %d 条，demo 已置为 false" % len(items))
    if a.sync:
        push([(SPONSORS, "sponsors.json")])


def cmd_list(a):
    d = read_json(SPONSORS)
    items = d.get("items", [])
    print("demo=%s  goal=%s  updated_at=%s  共 %d 条" %
          (d.get("demo"), d.get("goal"), d.get("updated_at"), len(items)))
    total = 0.0
    for i, r in enumerate(items, 1):
        amt = str(r.get("amount", "0")).replace("¥", "").replace("￥", "")
        try:
            total += float(amt)
        except ValueError:
            pass
        who = "匿名朋友" if r.get("anonymous") else str(r.get("name", "?"))
        print("  %2d. %-12s %-9s %-20s %s" %
              (i, who, r.get("amount", ""), r.get("date", ""), r.get("tag", "")))
    print("  累计：¥%s" % (int(total) if total == int(total) else round(total, 2)))


def cmd_undemo(a):
    d = read_json(SPONSORS)
    d["demo"] = False
    d["updated_at"] = now_str()
    write_json(SPONSORS, d)
    print("[undemo] 示例标记已关闭")
    if a.sync:
        push([(SPONSORS, "sponsors.json")])


def cmd_sync(a):
    if getattr(a, "pull_sponsors_first", False):
        pull_sponsors_first()
    what = a.what
    files = []
    if what in ("stats", "all"):
        files.append((STATS, "stats.json"))
    if what in ("sponsors", "all"):
        files.append((SPONSORS, "sponsors.json"))
    if what in ("skill", "all"):
        if not SKILL_ZIP.is_file():
            raise SystemExit("缺少 %s" % SKILL_ZIP)
        files.append((SKILL_ZIP, "ipsense-agent-bridge.zip"))
    push(files)


def cmd_check(a):
    ok = True
    for p in (STATS, SPONSORS):
        if not p.exists():
            print("  MISSING %s" % p)
            ok = False
            continue
        raw = p.read_bytes()
        lf = b"\r\n" not in raw
        try:
            d = json.loads(raw.decode("utf-8"))
        except Exception as e:
            print("  BAD JSON %s: %s" % (p.name, e))
            ok = False
            continue
        print("  %-16s %6d B  LF=%s  keys=%s" %
              (p.name, len(raw), lf, ",".join(sorted(d.keys()))[:70]))
        ok = ok and lf
    s = read_json(STATS)
    for k in ("demo", "updated_at", "total", "today", "uv_total", "uv_today", "days"):
        if k not in s:
            print("  stats.json 缺字段 %s" % k)
            ok = False
    if len(s.get("days", [])) != CHART_DAYS:
        print("  stats.json days 应为 %d 天，实际 %d" % (CHART_DAYS, len(s.get("days", []))))
        ok = False
    d = read_json(SPONSORS)
    if not isinstance(d.get("items"), list):
        print("  sponsors.json items 必须是数组")
        ok = False
    else:
        for i, r in enumerate(d["items"]):
            if "amount" not in r or "date" not in r:
                print("  sponsors.json 第 %d 条缺 amount/date" % (i + 1))
                ok = False
    print("[check] %s" % ("PASS" if ok else "FAIL"))
    return 0 if ok else 1


# ---------------------------------------------------------------- cli
def main():
    ap = argparse.ArgumentParser(description="ipsense 介绍页动态数据管理")
    sub = ap.add_subparsers(dest="cmd")

    p = sub.add_parser("check", help="校验两个 JSON 的结构与换行")
    p.set_defaults(fn=cmd_check)

    p = sub.add_parser("stats", help="聚合访问统计")
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--demo", action="store_true", help="写入示例数据")
    g.add_argument("--log", metavar="PATH", help="从本地 nginx access.log 聚合")
    g.add_argument("--remote", action="store_true", help="SSH 读 NAS 容器日志聚合")
    p.add_argument("--sync", action="store_true", help="顺带上传 stats.json 到 NAS（写入授权）")
    p.set_defaults(fn=cmd_stats)

    p = sub.add_parser("add", help="录入一条赞赏记录")
    p.add_argument("name", help="昵称（--anonymous 时可任意填）")
    p.add_argument("amount", help="金额，如 30 / 6.66")
    p.add_argument("--tag", default="", help="标签，如 首赞")
    p.add_argument("--date", help="时间，默认当前")
    p.add_argument("--anonymous", action="store_true", help="记为匿名朋友")
    p.add_argument("--goal", type=float, help="顺带更新目标金额")
    p.add_argument("--sync", action="store_true", help="顺带上传 sponsors.json 到 NAS（写入授权）")
    p.set_defaults(fn=cmd_add)

    p = sub.add_parser("list", help="列出赞赏记录")
    p.set_defaults(fn=cmd_list)

    p = sub.add_parser("undemo", help="关闭示例数据标记")
    p.add_argument("--sync", action="store_true")
    p.set_defaults(fn=cmd_undemo)

    p = sub.add_parser("sync", help="上传数据文件到 NAS（写入授权）")
    p.add_argument("--what", choices=["stats", "sponsors", "skill", "all"],
                   default="all", help="skill = 只传 ipsense-agent-bridge.zip")
    p.add_argument("--pull-sponsors-first", action="store_true",
                   help="同步前先字节级回拉线上 sponsors.json（防止抹掉真实打赏）")
    p.set_defaults(fn=cmd_sync)

    a = ap.parse_args()
    if not getattr(a, "fn", None):
        ap.print_help()
        return 0
    return a.fn(a) or 0


if __name__ == "__main__":
    sys.exit(main())
