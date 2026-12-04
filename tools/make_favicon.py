# -*- coding: utf-8 -*-
"""生成 ipsense 介绍页 favicon（SVG / PNG / ICO / webmanifest）并注入 index.html。

设计沿用站内 .brand 的雷达标识：深蓝圆形底 + 蓝色同心环 + 橙色扫描射线 +
蓝色中心点 + 橙色端点；针对 16px 标签页简化环数、加粗线条，并加一圈浅蓝外环
保证深色浏览器主题下也能勾出轮廓。

SVG 与 PNG 共用同一组 64 基准几何参数，视觉严格一致。
纯 Pillow + 标准库，无第三方 SVG 渲染器依赖。

用法：python tools/make_favicon.py
"""
import os
import re
import json
from urllib.parse import quote
from xml.etree import ElementTree
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(ROOT, "site")
HTML = os.path.join(SITE, "index.html")

# ---- 64 基准几何 / 配色（与 index.html .brand 同源）----
BG_TOP = (11, 18, 32)        # #0b1220
BG_BOTTOM = (23, 37, 60)     # #17253c
RING = (47, 143, 208)        # #2f8fd0
RAY = (237, 90, 26)          # #ed5a1a
CORE = (127, 212, 255)       # #7fd4ff
OUTER_R = 30.2
RINGS = (22.0, 14.5, 7.0)
RAY_END = (49.0, 15.0)
CORE_R, END_R = 4.2, 3.6

BEGIN = "<!-- FAVICON:BEGIN -->"
END = "<!-- FAVICON:END -->"


def svg_text():
    """favicon.svg 内容（单行、单引号属性，便于做 data URI）。"""
    return (
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>"
        "<defs><linearGradient id='g' x1='0' y1='0' x2='0' y2='1'>"
        "<stop offset='0' stop-color='#0b1220'/>"
        "<stop offset='1' stop-color='#17253c'/>"
        "</linearGradient></defs>"
        "<circle cx='32' cy='32' r='32' fill='url(#g)'/>"
        "<circle cx='32' cy='32' r='30.2' fill='none' stroke='#2f8fd0' "
        "stroke-width='1.5' opacity='.55'/>"
        "<g fill='none' stroke='#2f8fd0' stroke-width='2.6' opacity='.9'>"
        "<circle cx='32' cy='32' r='22'/>"
        "<circle cx='32' cy='32' r='14.5'/>"
        "<circle cx='32' cy='32' r='7'/>"
        "</g>"
        "<path d='M32 32 L49 15' fill='none' stroke='#ed5a1a' "
        "stroke-width='4.6' stroke-linecap='round'/>"
        "<circle cx='32' cy='32' r='4.2' fill='#7fd4ff'/>"
        "<circle cx='49' cy='15' r='3.6' fill='#ed5a1a'/>"
        "</svg>"
    )


def render(size):
    """按 64 基准超采样绘制，返回 RGBA Image（圆外透明）。"""
    ss = 8 if size <= 64 else (4 if size <= 192 else 2)
    n = size * ss
    k = n / 64.0

    def p(v):
        return v * k

    def box(cx, cy, r):
        return (p(cx - r), p(cy - r), p(cx + r), p(cy + r))

    # 背景：纵向渐变 + 圆形 alpha 蒙版
    bg = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    bd = ImageDraw.Draw(bg)
    for y in range(n):
        t = y / float(max(1, n - 1))
        c = tuple(int(BG_TOP[i] + (BG_BOTTOM[i] - BG_TOP[i]) * t)
                  for i in range(3)) + (255,)
        bd.line((0, y, n, y), fill=c)
    mask = Image.new("L", (n, n), 0)
    ImageDraw.Draw(mask).ellipse((p(0), p(0), p(64), p(64)), fill=255)
    bg.putalpha(mask)

    layer = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    # 外环（深色主题下勾轮廓）
    d.ellipse(box(32, 32, OUTER_R), outline=RING + (140,),
              width=max(1, int(round(p(1.5)))))
    # 三道雷达环
    for r in RINGS:
        d.ellipse(box(32, 32, r), outline=RING + (230,),
                  width=max(1, int(round(p(2.6)))))
    # 橙色扫描射线（两端补圆实现 round cap）
    x1, y1, x2, y2 = p(32), p(32), p(RAY_END[0]), p(RAY_END[1])
    w = max(1, int(round(p(4.6))))
    d.line((x1, y1, x2, y2), fill=RAY + (255,), width=w)
    for x, y in ((x1, y1), (x2, y2)):
        d.ellipse((x - w / 2, y - w / 2, x + w / 2, y + w / 2),
                  fill=RAY + (255,))
    # 中心点 / 射线端点
    d.ellipse(box(32, 32, CORE_R), fill=CORE + (255,))
    d.ellipse(box(RAY_END[0], RAY_END[1], END_R), fill=RAY + (255,))

    out = Image.alpha_composite(bg, layer)
    return out.resize((size, size), Image.LANCZOS).convert("RGBA")


def build():
    svg = svg_text()
    ElementTree.fromstring(svg)  # SVG 合法性自检
    with open(os.path.join(SITE, "favicon.svg"), "w", encoding="utf-8",
              newline="\n") as f:
        f.write(svg + "\n")

    sizes = (16, 32, 48, 64, 180, 192, 512)
    imgs = {}
    for s in sizes:
        im = render(s)
        imgs[s] = im
        name = ("apple-touch-icon.png" if s == 180
                else "favicon-%dx%d.png" % (s, s))
        im.save(os.path.join(SITE, name), format="PNG")
        print("  %-24s %dx%d" % (name, s, s))

    # 多尺寸 ICO（传统路径 /favicon.ico 与旧浏览器兜底）
    ico = os.path.join(SITE, "favicon.ico")
    imgs[48].save(ico, format="ICO",
                  sizes=[(16, 16), (32, 32), (48, 48)],
                  append_images=[imgs[16], imgs[32], imgs[48]])
    print("  %-24s 16/32/48" % "favicon.ico")

    manifest = {
        "name": "IP 动态感知 ipsense",
        "short_name": "ipsense",
        "description": "把散落的日志收成一张地图 — 只观测，不封禁。",
        "icons": [
            {"src": "./favicon-192x192.png", "sizes": "192x192",
             "type": "image/png", "purpose": "any"},
            {"src": "./favicon-512x512.png", "sizes": "512x512",
             "type": "image/png", "purpose": "any"},
        ],
        "theme_color": "#e8e8e5",
        "background_color": "#e8e8e5",
    }
    with open(os.path.join(SITE, "site.webmanifest"), "w",
              encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print("  %-24s ok" % "site.webmanifest")

    # 内联 data URI：保证单文件 / file:// 离线打开时标签页依然有图标
    uri = "data:image/svg+xml," + quote(svg, safe="")
    block = "\n".join([
        BEGIN,
        '<link rel="icon" type="image/svg+xml" href="%s">' % uri,
        '<link rel="alternate icon" type="image/png" sizes="32x32" '
        'href="./favicon-32x32.png">',
        '<link rel="apple-touch-icon" sizes="180x180" '
        'href="./apple-touch-icon.png">',
        '<link rel="manifest" href="./site.webmanifest">',
        END,
    ])

    with open(HTML, "r", encoding="utf-8", newline="") as f:
        html = f.read()
    if BEGIN in html and END in html:
        html = re.sub(re.escape(BEGIN) + r".*?" + re.escape(END),
                      lambda _: block, html, count=1, flags=re.S)
        action = "updated"
    else:
        anchor = '<meta name="theme-color" content="#e8e8e5">'
        if anchor not in html:
            raise RuntimeError("找不到 theme-color 锚点，拒绝注入")
        html = html.replace(anchor, anchor + "\n" + block, 1)
        action = "inserted"
    with open(HTML, "w", encoding="utf-8", newline="\n") as f:
        f.write(html)
    print("  %-24s %s (data URI %d B)" % ("index.html", action, len(uri)))

    # 回读校验：幂等 / 纯 LF / 内联 URI 与源文件一致 / 外链齐全 / 尺寸正确
    raw = open(HTML, "rb").read()
    assert b"\r\n" not in raw, "index.html 必须是纯 LF"
    back = raw.decode("utf-8")
    assert back.count(BEGIN) == 1 and back.count(END) == 1
    assert back.count("<title>") == 1 and uri in back
    from urllib.parse import unquote
    assert unquote(uri.split(",", 1)[1]) == svg, "data URI 与 favicon.svg 不一致"
    blk = back.split(BEGIN)[1].split(END)[0]
    for rel in re.findall(r'href="(\./[^"]+)"', blk):
        assert os.path.isfile(os.path.join(SITE, rel)), "缺少外链文件: " + rel
    for s in sizes:
        nm = ("apple-touch-icon.png" if s == 180
              else "favicon-%dx%d.png" % (s, s))
        assert Image.open(os.path.join(SITE, nm)).size == (s, s)
    with open(ico, "rb") as f:
        assert f.read(4) == b"\x00\x00\x01\x00"
    assert sorted(Image.open(ico).info["sizes"]) == [(16, 16), (32, 32), (48, 48)]
    print("  verify: LF / svg / 7 png / ico(16,32,48) / manifest / "
          "dataURI==svg / 4 links / html  OK")


if __name__ == "__main__":
    build()
