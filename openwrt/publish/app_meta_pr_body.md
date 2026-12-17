# 新增应用元数据：app-meta-ipsense（IP 动态感知）

## 应用

- 名称：IP 动态感知 / IP Sense
- 开源仓库：https://github.com/wangbujiangwude/ipsense （MIT）
- 官网：https://ipsense.de5.net
- 定位：**只观测 · 不封禁 · 不改防火墙 · 不自动处置**。离线 IP 归属地、事件时间线、提交单与预警；处置交给外部流程。
- 完整版：`ipsense-owrt-full` 2.0.2（8097，Python 完整移植版，主包 2.0.2 UI + 61 个 API）
- 轻量版：`ipsense-owrt` 0.3.0-r1（8099，Rust 零依赖单二进制 + 内嵌页）
- 兼容入口：`luci-app-ipsense` 0.1.1-r1（noarch，旧安装的兼容快捷入口，非必需）

## 元数据说明

- `META_DEPENDS` 第一项为主包 `ipsense-owrt-full`（版本更新依据），另带轻量版 `ipsense-owrt`；两个包已各自自带 LuCI 菜单，不再依赖 `luci-app-ipsense`，卸载应用时两者一起清理。
- `META_LUCI_ENTRY` 指向 `/cgi-bin/luci/admin/services/ipsense-full`，点击后打开完整版服务控制页（含跳转 8097 界面）；轻量版菜单在同级 `/cgi-bin/luci/admin/services/ipsense-lite`。
- `META_ARCH:=aarch64`：当前只提供 `aarch64_generic` 的 apk。
- `logo.png`：256×256、3,610 B，符合 ≤256px / ≤50KB 要求。

## 真机验证（OpenWrt 25.12 / iStoreOS，aarch64）

- 三个包实装成功，`apk info` 可查：`ipsense-owrt-full 2.0.2` / `ipsense-owrt 0.3.0-r1` / `luci-app-ipsense 0.1.1-r1` 并存；部署回归 54 项断言全绿（post 37/37 PASS）。
- LuCI 菜单树含 `ipsense-owrt-full.json` / `ipsense-owrt-lite.json` / `luci-app-ipsense.json` 三套菜单与 ACL，
  标题分别为「IP 动态感知（完整版）」「IP 动态感知（轻量版）」「IP 动态感知（旧入口）」。
- 菜单 view 静态资源可取（`service.js` / `service-lite.js` / `full.js` / `lite.js`）。
- 安装前后双服务 8097 / 8099 均 HTTP 200、防火墙归一化哈希不变；`/api/health` 返回 `VERSION = "2.0.2"`。
- 主包此前已完成 55 API / 15 个 POST-only 真实写入回归（33/33）与 24.10 `.ipk` 实装（16/16）；
  0.3.1-r1 新增 `/api/dirs` 与 `/api/dirs/create`（共 57），2.0.2 新增 `/api/net/{status,procs,conns,usage}` 四个只读接口（共 61）。

## 相关

- 软件包仓库 PR（目标分支 `pending`）：istoreos/istore-repo#`869`
- Release 与签名版产物：https://github.com/wangbujiangwude/ipsense/releases/tag/v2.0.2
