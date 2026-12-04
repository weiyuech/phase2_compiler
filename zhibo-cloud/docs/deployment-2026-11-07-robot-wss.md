# 机器人 WSS 接入验证与部署记录

日期：2026-11-07（Asia/Shanghai）  
地址：`wss://livecast.miaofei.cc/ws/livecast`  
线上镜像：`miaofei-livecast:20261107-robot-wss-r5`

## 本轮完成

- 核对最新接口速查和权威 v0.3.2 协议：正式环境使用域名 443 的 WSS；完整的 12 位设备 ID、设备码、独立设备令牌、客户端 UUID 和协议版本 1 必须匹配。旧 `:8080` 的公开共用调试令牌不用于多客户新站。
- 新站 Nginx 已转发 WebSocket Upgrade，应用仅信任实际 Nginx 前端网络地址，并把私有 `0600` 设备清单只读挂载进网站容器。设备清单由运维配置，不允许设备自己声明账号归属。
- 新增 `scripts/robot-wss-smoke.mjs`：从私有文件读取凭据，只发送 `hello`，检查顺序正确的 `hello_ack`、`points_sync`；不绑定、不请求音频，不打印令牌。针对真实 TLS/WSS 的本地模拟测试及现有网关协议测试共 5 项通过。
- 公网使用临时虚构设备实测 WSS 成功升级、鉴权并收到 `hello_ack(bound=false)` 与空 `points_sync`；无凭据握手返回 401，未签名音频返回 404，网站健康检查通过。
- 测试后删除虚构设备及其明文凭据，重启应用清除内存中的身份；清单目前为 `[]`，因此公网无凭据握手返回 403。没有分配或绑定实体机器人，旧 `:8080` 服务未改。
- 修复审计归档未启用时关闭流程调用空对象的问题；无归档关闭验证与审计测试 7 项通过。
- 最终 r5 正常重启且无关闭异常；`/healthz` 返回 `ok:true`。临时身份删除后无凭据 WSS 返回预期的 403；独立的旧 `:8080/healthz` 仍正常，复查时有一台设备在线旧服务。

## 真实设备接入仍需

1. 核对实体机器人完整的 ESP32-C6 STA MAC（12 位大写十六进制）、目标客户账号，以及硬件能否在 NVS 中单独写入 `wss://livecast.miaofei.cc/ws/livecast` 和每台独立令牌。不要把令牌放进网页或聊天。
2. 由运维在私有清单中登记该完整 ID 与客户账号，并把独立令牌通过受控方式写入对应机器人 NVS；重启网站服务加载清单。随后用户在「已连接设备」内将在线机器人绑定到目标直播间。
3. 现场验证机器人 `hello`、绑定后的同步、签名 MP3 下载、实体扬声器声音和对应 `audio_started` / `audio_finished` 回执。公网合成设备测试不等于真机播音通过。

## 回退与配置

- 本轮未改数据库结构。切换前的运行配置保存在 `/opt/miaofei-cloud-staging/shared/runtime.env.before-robot-wss-r4`；上一版 r3 镜像及发布目录保留。
- 当前私有空清单位于 `/opt/miaofei-cloud-staging/private/robot-wss/robots.json`。Compose 额外使用 `deploy/robot-gateway.compose.yaml`。修改清单后必须重启容器，因为进程启动时加载一次；仅运行不带重建的 `compose up -d` 不会刷新内存清单。
- 旧端口 `:8080` 独立运行，与新站 WSS 不是同一个设备会话或账号系统。
- 构建过程中的 r4 中间镜像、发布目录及临时上传文件已删除；保留 r3 作为上一稳定版。
