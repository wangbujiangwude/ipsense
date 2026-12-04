# luci-app-ipsense

给 OpenWrt 移植版补 LuCI 菜单入口的独立小包（apk 架构 `noarch`）。它**不改主包**、不启服务、不改防火墙，只释放静态文件：

| 文件 | 作用 |
| --- | --- |
| `usr/share/luci/menu.d/luci-app-ipsense.json` | 「服务 → IP 动态感知」菜单，首个子项即完整版 8097 |
| `usr/share/rpcd/acl.d/luci-app-ipsense.json` | 菜单 ACL 组 |
| `www/luci-static/resources/view/ipsense/full.js` | 打开后跳 `http://<当前主机>:8097/` |
| `www/luci-static/resources/view/ipsense/lite.js` | 打开后跳 `http://<当前主机>:8099/` |
| `www/luci-static/resources/ipsense/logo.png` | 256×256 图标 |

## 为什么是独立包

- 主包 `ipsense-owrt-full` 0.3.1-r1 / `ipsense-owrt` 0.2.0-r1 已完成签名与真机验收，LuCI 菜单单独成包可避免重跑整条验收链、也不影响已装用户的数据目录。
- iStore 生态惯例就是 `luci-app-*` 单独成包（仓库目录 `bin/apks/all/nas_luci/`），包内 arch 必须是 `noarch`——apk-tools 3 不认 opkg 的 `all`，写成 `all` 会被判 `uninstallable`。
- 商店元数据用 `META_DEPENDS:=+ipsense-owrt-full +luci-app-ipsense` 一次装齐，`META_LUCI_ENTRY` 指向 `/cgi-bin/luci/admin/services/ipsense`。

## 端口与边界

- 8097 = Python 完整移植版（主包 UI、55 个 API），8099 = Rust 零依赖轻量版；两者数据目录隔离。
- 菜单 view 用 `window.location.replace` 整页跳转，**不用 iframe**，因此不受 `X-Frame-Options` / 同源策略影响；页面同时留一个手动链接兜底。
- 主包红线不变：只观测 · 不封禁 · 不改防火墙 · 不自动处置。
- 未注册 `/usr/share/linkease/apps.d/` 桌面清单：该规范由运行包持有且仍在迁移中，商店入口由 app-meta 的 `META_LUCI_ENTRY` 提供；后续按官方稳定规范再补。

## 构建与安装

```bash
python openwrt/build_luci_app_apk.py                          # 未签名（上架用）
python openwrt/build_luci_app_apk.py --sign-key <私钥路径>     # 正式签名（Release 用）
python openwrt/deploy_luci_app_apk.py                         # 真机安装 + 只读验收
```

私钥只在目标机 `/tmp` 参与 `mkpkg`，回拉后立即删除。
