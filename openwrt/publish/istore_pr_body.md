感谢提交！

请完成以下表格：
* [x] 文件已经上传
* [x] 确认PR的目标分支是`pending`
* [x] 如果[元数据仓库](https://github.com/linkease/openwrt-app-meta/pulls)已经PR了请提供PR链接：`https://github.com/istoreos/openwrt-app-meta/pull/759`

如果是全新软件：
* [x] 是否开源软件？是（MIT）
* [x] 代码仓库或者官方网站：https://github.com/wangbujiangwude/ipsense-fnos / https://ipsense.de5.net

---

## 应用：IP 动态感知（ipsense）

**只观测 · 不封禁 · 不改防火墙 · 不自动处置**。离线 IP 归属地、事件时间线、提交单与预警；处置交给外部流程。软件本身不修改任何防火墙规则。

- 主包 `ipsense-owrt-full` 0.3.0-r1：8097，Python 完整移植版（主包 UI + 55 个 API）
- 轻量版 `ipsense-owrt` 0.2.0-r1：8099，Rust 零依赖单二进制 + 内嵌页
- 菜单包 `luci-app-ipsense` 0.1.0-r1：noarch，服务 → IP 动态感知

## 本次上传文件

| 路径 | 说明 | 字节 |
| --- | --- | --- |
| `bin/apks/all/nas_luci/luci-app-ipsense-0.1.0-r1.apk` | LuCI 菜单包（包内 arch `noarch`） | 5,046 |
| `bin/apks/aarch64_generic/nas/ipsense-owrt-full-0.3.0-r1.apk` | 完整版主包 | 4,660,094 |
| `bin/apks/aarch64_generic/nas/ipsense-owrt-0.2.0-r1.apk` | Rust 轻量版 | 4,572,687 |

- 文件名均带版本号、与本仓库既有文件不重名；三个包都是 `aarch64_generic` / `noarch`，符合仓库架构约定。
- 上传的是**未签名**构建，由本仓库索引（`istore-apk.pem`）签名后分发，避免用户设备没有我方公钥时报 `UNTRUSTED`。正式签名版、公钥与 `SHA256SUMS.txt` 见 https://github.com/wangbujiangwude/ipsense-fnos/releases/tag/openwrt-0.3.0-r1
- 本软件不在 OpenWrt 官方仓库中；源码为自有构建脚本（`openwrt/build_apk.py` / `build_full_apk.py` / `build_luci_app_apk.py`），非 `openwrt-app-actions` CI 产物。

## 验证

- iStoreOS 25.12.6（QEMU aarch64、apk-tools 3.0.5、纯 apk 无 opkg）三个包实装成功。
- 菜单包 24/24 验收断言全绿：LuCI 合并菜单树 `admin/services/ipsense` 节点 `satisfied=true`、两个子菜单可用、view 资源可取、登录态路由 HTTP 200。
- 双服务 8097 / 8099 均 HTTP 200，安装前后 PID、数据文件数、防火墙归一化哈希不变。
- 主包另经 15 个 POST-only 端点真实写入回归（33/33）、正式签名公钥分发（18/18）、24.10 `.ipk` 实装（16/16）。

## 相关

- 元数据 PR：`https://github.com/istoreos/openwrt-app-meta/pull/759`
- 源码与文档：https://github.com/wangbujiangwude/ipsense-fnos/tree/main/openwrt
