# luci-app-ipsense（兼容入口包，非必需）

> **完整包与轻量包现在各自自带 LuCI 入口**：
> - `ipsense-owrt-full` 自带「服务 → IP 动态感知（完整版）」，管理 `ipsense-full`（8097）
> - `ipsense-owrt` 自带「服务 → IP 动态感知（轻量版）」，管理 `ipsense`（8099）
>
> **装哪个主包就得到哪套菜单与服务控制页，本包不再是必需项**，仅保留给已装旧版的设备做兼容。

本包（apk 架构 `noarch`）**不改主包**、不启服务、不改防火墙，只释放静态文件：

| 文件 | 作用 |
| --- | --- |
| `usr/share/luci/menu.d/luci-app-ipsense.json` | 「服务 → IP 动态感知（旧入口）」，两个子项指向 8097 / 8099 |
| `usr/share/rpcd/acl.d/luci-app-ipsense.json` | 菜单 ACL 组 |
| `www/luci-static/resources/view/ipsense/full.js` | 8097 快捷入口页（只给链接 + 指向完整版服务控制页） |
| `www/luci-static/resources/view/ipsense/lite.js` | 8099 快捷入口页（只给链接 + 指向轻量版服务控制页） |
| `www/luci-static/resources/ipsense/logo.png` | 256×256 图标 |

## 与主包自带入口的关系

- 两包**路径零冲突**（主包各自用 `ipsense-owrt-full.*` / `ipsense-owrt-lite.*`，本包用 `luci-app-ipsense.*`），可共存。
- 同时安装时会出现三个菜单项：完整版、轻量版（主包自带服务控制页）与本包的「旧入口」。
- 建议：新装用户按配置只装 `ipsense-owrt-full` 或 `ipsense-owrt` 之一（或两者并装），无需本包；
  已装本包的用户可 `apk del luci-app-ipsense`。

## 为什么曾经是独立包

- 早期主包不带菜单，LuCI 菜单单独成包可避免重跑整条验收链。
- iStore 生态惯例就是 `luci-app-*` 单独成包（仓库目录 `bin/apks/all/nas_luci/`），包内 arch 必须是 `noarch`——apk-tools 3 不认 opkg 的 `all`，写成 `all` 会被判 `uninstallable`。
- 现在完整包与轻量包都已自带菜单 / ACL / 服务控制页，本包退为纯兼容入口。

## 端口与边界

- 8097 = Python 完整移植版（主包 UI、61 个 API），8099 = Rust 零依赖轻量版；两者数据目录隔离。
- 两个 view 都**不自动跳转**：只在页面上给普通链接（新标签页打开）与对应服务控制页入口。
- 主包红线不变：只观测 · 不封禁 · 不改防火墙 · 不自动处置。

## 构建与安装

```bash
python openwrt/build_luci_app_apk.py                          # 未签名
python openwrt/build_luci_app_apk.py --sign-key <私钥路径>     # 正式签名
python openwrt/deploy_luci_app_apk.py                         # 真机安装 + 只读验收
```

私钥只在目标机 `/tmp` 参与 `mkpkg`，回拉后立即删除。
