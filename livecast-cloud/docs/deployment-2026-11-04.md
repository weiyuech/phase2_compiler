# M1 测试网站部署记录与维护

日期：2026-11-04（Asia/Shanghai）。测试网站已部署到 **https://livecast.miaofei.cc/**，不依赖开发电脑运行。当前可注册、管理直播间与点位、查看各间独立语音设置页及使用私有 MP3 素材库；账号获平台开通 BYOK 后可自行保存各间配置。真实 TTS、设备播报和实时抖音采集尚未接通。

## 实际部署

| 项目 | 已部署值 |
| --- | --- |
| 主机 | `43.143.242.79`；SSH 为 `ubuntu` / 22 |
| 发布版本 | `20261104-m1-714dce4e1e13` |
| 应用镜像 | `miaofei-livecast:20261104-m1-714dce4e1e13`，运行于 Node.js 22 |
| 数据库 | PostgreSQL 17.11；迁移 `001`–`005` 已应用 |
| 独立目录 / Compose 项目 | `/opt/miaofei-cloud-staging` / `miaofei-cloud-staging` |
| 当前源码 | `/opt/miaofei-cloud-staging/current` 指向上述版本目录 |
| 运行配置 | `/opt/miaofei-cloud-staging/shared/runtime.env`，仅 root 可读写；独立随机数据库密码与加密主密钥 |
| 网站端口 | 容器 `4173`；宿主仅发布 `127.0.0.1:4180` |
| 数据库端口 | 不发布宿主端口；只接入内部 backend 网络 |
| HTTPS 代理 | 现有 `nginx-server` 新增独立虚拟主机，并接入 frontend 网络 |
| 可信代理 | frontend 网络中固定 `172.20.0.10`；网站只信任该地址的转发头 |
| 证书 | Let's Encrypt；本次证书到期日 `2027-02-02` |

本次只上传清单内的必需源码，排除本地数据库、日志、凭据和桌面用户资料。基础 Compose 叠加 `deploy/staging.compose.yaml`，限制网站和数据库资源，网站以受限角色连接数据库；迁移管理员进程已成功退出。

现有设备服务仍在 `http://livecast.miaofei.cc:8080/`。本次未向它发送绑定、播放、停止、重置或模拟设备连接请求。既有 Nginx 虚拟主机文件的哈希与部署前一致；新增文件为 `/root/nginx_data/conf/conf.d/livecast.miaofei.cc.conf`。未启用 HSTS，避免同域旧 HTTP / WebSocket 8080 链路被浏览器强制升级。

## 已完成的目标服务器验收

| 验收 | 结果与范围 |
| --- | --- |
| HTTPS 与登录 | 外部 HTTPS 访问、注册、登录、退出成功；会话 Cookie 带 Secure、HttpOnly 和 SameSite 属性 |
| 双账号隔离 | 两个临时客户各有房间、点位和 MP3；跨账号资料与音频请求被拒绝 |
| 客户权限 | 普通客户不能访问平台管理或自行开通 BYOK；默认平台模式不显示密钥输入表单 |
| 音频 | 私有上传、授权读取与 HTTP Range 通过；未向真机派发 |
| 持久化 | 重启本项目数据库和网站后，原登录与客户内容仍可验证；没有重启旧设备服务 |
| 备份恢复 | `pg_dump -Fc` 恢复到同一 PostgreSQL 实例中的独立临时库，对比迁移版本及账号、房间、点位、音频和分组配置内容一致；临时库已删除 |
| 真实浏览器 | Chrome 完成公网 HTTPS 注册、创建房间、默认设置、退出；桌面与移动宽度检查通过，无页面错误 |
| 测试清理 | 按精确 ID 与测试身份检查，删除本次 3 个临时账号及其数据；另生成清理后的数据库备份 |
| 既有服务 | 旧 8080 健康检查仍正常，报告 0 设备、0 控制台；不等于已验证实体设备 |

本地完整回归另有 48 项通过、0 跳过，包含真实 PostgreSQL 与 DOM fixture。远程 GitHub CI 尚未执行。上述验收没有调用真实付费 LLM/TTS，也没有验证 BYOK 明文凭据的实际模型调用。

服务器证据位于 `/opt/miaofei-cloud-staging/reports/`：`deployment.json`、`backup-restore.json`、`acceptance-cleanup.json`。本地浏览器截图位于 `livecast-cloud/.local/qa/deployed-*.png`。可重复运行 `node scripts/deployment-smoke.mjs https://livecast.miaofei.cc`；脚本会创建临时账号，并等待运维完成重启后输入 `continue`，不是无副作用的健康检查，测试数据须另外精确清理。

## 备份与证书

已有备份均为服务器本机文件，仅 root 可访问：

- `/opt/miaofei-cloud-staging/backups/20261104-m1-acceptance.dump`：含本次恢复演练的两个虚构测试账号，已验证恢复内容。
- `/opt/miaofei-cloud-staging/backups/20261104-m1-clean.dump`：测试数据清理后的快照。
- `/opt/miaofei-cloud-staging/backups/nginx-conf-before/`：添加新网站前的代理配置副本。

这不是异机灾备，尚未配置定时数据库备份或异地加密副本。正式试用前，需将数据库备份和原始 `CREDENTIALS_KEY` 分开、安全地保存在服务器以外，并完成新环境恢复演练；只保存数据库不能恢复已有加密 API 凭据。

Certbot 续期计时器已启用。`/etc/letsencrypt/renewal-hooks/deploy/50-miaofei-livecast.sh` 只处理该域名，将更新后的证书复制到代理的只读挂载目录，再运行 `nginx -t` 并 reload。使用现有证书手动执行部署 hook 已通过；本次没有执行完整 ACME 续期 dry run。

## 日常检查与重启

以下命令在服务器上执行，不显示环境变量内容：

```sh
sudo docker compose -p miaofei-cloud-staging \
  --env-file /opt/miaofei-cloud-staging/shared/runtime.env \
  -f /opt/miaofei-cloud-staging/current/livecast-cloud/compose.yaml \
  -f /opt/miaofei-cloud-staging/current/livecast-cloud/deploy/staging.compose.yaml ps

curl --fail --max-time 10 https://livecast.miaofei.cc/healthz
curl --fail --max-time 10 http://127.0.0.1:8080/healthz
```

只重启网站，可将上述 Compose 命令最后的 `ps` 替换为 `restart web`。日常操作不使用 `down -v`，不打印完整 `docker compose config` 或 `docker inspect` 输出，以免删除数据或暴露展开后的凭据。网页健康接口只表明应用响应，不代表模型、设备和采集任务健康。

现有代理是另一个项目的容器。常规容器重启保留已接网络；如果维护者重新创建 `nginx-server`，应执行：

```sh
sudo /opt/miaofei-cloud-staging/shared/ensure-proxy-network.py
```

该脚本按记录的固定地址重新接入 frontend，校验 Nginx 配置并 reload；发现已有地址不符会停止。代理不接入数据库 backend。若维护者更改代理名称、网段或接入 CDN，需同步核对可信来源，不能直接扩大信任范围。

## 更新与回退

1. 更新前备份数据库并记录当前镜像、源码版本及迁移版本。使用新的版本目录和镜像标签，保留已有发布包。
2. 涉及数据库升级时先确认兼容性，在约定窗口停止本项目网站，再单独运行迁移；确认成功后启动新网站并验收。不要让旧进程继续执行已经失效的权限逻辑。
3. 当前是首个部署版本，尚无上一版服务器网站可切回。需要撤回时，先备份本次新增的 `livecast.miaofei.cc.conf`，保留域名、TLS 和 ACME 验证路径，将该域名的网站代理路由改为返回维护状态 `503`；执行 `docker exec nginx-server nginx -t`，通过后 reload，核对 HTTPS 返回维护状态，再停止本项目 `web`。不要简单移除虚拟主机，否则该域名可能回落到其他业务的默认站点。保留数据库卷、运行配置、证书与发布目录，不修改旧 8080 服务。
4. 后续应用回退仅限兼容数据库的版本；不兼容时应在独立环境恢复备份并验收后安排切换。停止网站、回退镜像与恢复数据库是三项不同操作，不能互相替代。

## 下一阶段

- 确认真实平台运营账号后授予平台管理员；不自动提升首个注册者，不新增客户申请流程。
- 配置服务端平台模型供给的受保护挂载、额度与并发限制。当前未配置平台服务凭据，默认客户还不能执行实际模型改写；保存 TTS 设置也不等于已有语音合成。
- 按[网关审查](gateway-readiness-2026-11-04.md)实现可信设备归属、动态签名音频、精确停止与受控事件接口，再接 TTS 和真实播放。现有免鉴权调试控制台不能直接暴露给客户。
- 抖音服务器探测结果另见[采集探测记录](douyin-server-probe-2026-11-04.md)。真实采集未通过前，不展示为已连接。
- 正式试用前补齐异机备份、监控、账号恢复和运行额度；真机验收需要一台已确认的测试设备与现场听音反馈。

完整开发顺序继续参照[下一阶段计划](next-steps-2026-11-04.md)的 M2–M5。
