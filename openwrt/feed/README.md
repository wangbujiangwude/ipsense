# ipsense 签名软件源（OpenWrt 25.12 / apk-tools 3）

`ipsense.adb` 与 `packages.adb` 是同一份 ADB v3 索引，由
`apk.static mkndx --keys-dir /etc/apk/keys` 对两个正式签名包生成。
`packages.adb` 这个名字是为了让 `apk` 能按目录 URL 自动取到索引。

## 1. 导入公钥（必须，否则签名包会被判 UNTRUSTED）

```sh
# 从本仓库或 Release 资产取公钥
cp ipsense-signing.rsa.pub /etc/apk/keys/
chmod 644 /etc/apk/keys/ipsense-signing.rsa.pub
sha256sum /etc/apk/keys/ipsense-signing.rsa.pub   # 应等于 SHA256SUMS.txt 中的值
```

## 2. 添加源

```sh
echo 'https://raw.githubusercontent.com/wangbujiangwude/ipsense-fnos/main/openwrt/feed' >> /etc/apk/repositories
apk update
apk add ipsense-owrt-full     # 完整移植版，8097
apk add ipsense-owrt          # Rust 轻量版，8099
```

也可以完全离线：下载 Release 里的 `*-signed.apk`，直接 `apk add <文件>`
（**不需要** `--allow-untrusted`），随后补一次 `apk add <纯包名>` 解 `world` 钉住。

## 3. 校验

```sh
sha256sum -c SHA256SUMS.txt
apk.static verify --keys-dir /etc/apk/keys ipsense-owrt-full-0.3.0-r1-signed.apk
```

## 边界

- 索引只含 `25.12` / `aarch64_generic` 的 `.apk`；`24.10` 的 `.ipk` 走 `opkg install`，不在本源内。
- 私钥不入库、不上传设备；分发前已在本机 `~/.workbuddy/secrets/` 保存。
- 本源只提供安装，不做任何自动升级或自动处置。
