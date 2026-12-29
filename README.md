# r3g-campus-updates

这是 r3g-campus 控制中心的发布仓库，只包含可以在线更新的文件，由 `tools/publish_update.py` 自动生成。请勿手动修改。

- 每个 tag `vX.Y.Z` 对应一个不可变版本。
- `manifest.json` 列出每个文件的目标路径、权限、大小和 SHA-256。
- `files/` 按设备上的绝对路径组织。
- 设备端 `/usr/bin/campus-update` 通过 jsDelivr 读取版本列表、清单和文件，校验后安装。

不包含固件、Wi-Fi/校园网账号、管理密码或站点配置。私有仓库无法被 jsDelivr 读取。
