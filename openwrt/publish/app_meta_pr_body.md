# 新增应用元数据：app-meta-ipsense（IP 动态感知）

## 应用

- 名称：IP 动态感知 / IP Sense
- 开源仓库：https://github.com/wangbujiangwude/ipsense （MIT）
- 官网：https://ipsense.de5.net
- 定位：**只观测 · 不封禁 · 不改防火墙 · 不自动处置**。离线 IP 归属地、事件时间线、提交单与预警；处置交给外部流程。
- 主包：`ipsense-owrt-full` 0.3.1-r1（8097，Python 完整移植版，主包 UI + 57 个 API）
- 轻量版：`ipsense-owrt` 0.2.0-r1（8099，Rust 零依赖单二进制 + 内嵌页）
- 菜单包：`luci-app-ipsense` 0.1.0-r1（noarch，服务 → IP 动态感知）

## 元数据说明

- `META_DEPENDS` 第一项为主包 `ipsense-owrt-full`（版本更新依据），另带轻量版与 LuCI 菜单包；卸载应用时三者一起清理。
- `META_LUCI_ENTRY` 指向 `/cgi-bin/luci/admin/services/ipsense`，点击后打开 8097 完整版界面；同级子菜单另有 8099 轻量版。
- `META_ARCH:=aarch64`：当前只提供 `aarch64_generic` 的 apk。
- `logo.png`：256×256、3,610 B，符合 ≤256px / ≤50KB 要求。

## 真机验证（iStoreOS 25.12.6 / QEMU aarch64 / apk-tools 3.0.5）

- 签名菜单包不带 `--allow-untrusted` 安装成功，`apk info` 可查；24/24 验收断言全绿。
- LuCI 合并菜单树 `/tmp/luci-indexcache.*.json` 中 `admin/services/ipsense` 节点 `satisfied=true`，标题「IP 动态感知」，含「完整版 · 8097」「轻量版 · 8099」两个子项。
- 菜单 view 静态资源可取（含跳转端口）、登录态菜单路由 HTTP 200。
- 安装前后双服务 PID 不变、8097/8099 均 HTTP 200、数据文件数不变、防火墙归一化哈希不变。
- 主包此前已完成 55 API / 15 个 POST-only 真实写入回归（33/33）与 24.10 `.ipk` 实装（16/16）；0.3.1-r1 新增 `/api/dirs` 与 `/api/dirs/create` 两个目录浏览 API（共 57）。

## 相关

- 软件包仓库 PR（目标分支 `pending`）：istoreos/istore-repo#`869`
- Release 与签名版产物：https://github.com/wangbujiangwude/ipsense/releases/tag/openwrt-0.3.1-r1
