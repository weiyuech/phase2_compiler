# 播报位置与管理员直播控制发布记录

日期：2026-11-07（Asia/Shanghai）  
网站：https://livecast.miaofei.cc/  
版本：`miaofei-livecast:20261107-browser-output-r2`  
源码目录：`/opt/miaofei-cloud-staging/releases/20261107-browser-output-r2`（`current` 指向此目录）

## 本次交付

- 每间直播间分别选择“机器人”或“当前电脑”，默认机器人。切换会停止该间正在运行的播报和弹幕监听。
- 当前电脑必须在网页中主动接管声音；一个直播间同时只允许一个登录会话接管。音频在接管的浏览器播放，不在服务器扬声器播放。
- 定点与弹幕各有运行开关。浏览器输出时，定点 TTS 在句末让弹幕插入，定点 MP3 暂停后从原位置续播；关闭定点时清除暂停的曲目。
- 平台管理员自己的直播间与客户直播间都能进入直播控制，使用相同的播报位置、定点、弹幕控件。客户房间通过管理员作用域接口访问，并在服务端校验平台身份及房间归属。
- 三组配置测试仍使用原有 `function-tests` 模拟接口，只把音频返回给当前网页试听，不进入直播播放器、机器人或弹幕队列。测试结果改为精简的状态和小号详情步骤。

## 验证

- `npm run build` 通过。`npm test`：124 项，121 通过、0 失败、3 项按环境条件跳过。真实 PostgreSQL 独立测试集群不在本轮本机回归中；线上迁移由 PostgreSQL 17 执行成功。
- 新增 `test/browser-output.test.js`，覆盖管理员自有房间、管理员客户房间、普通客户和其他租户的权限边界；同一房间的网页接管互斥；播报命令与回执；MP3 被弹幕插入后续播。配置模拟测试再次通过。
- 本地 Chromium 实测管理员客户房间可选择并接管“当前电脑”，随后返回自有房间仍显示播报位置、定点和弹幕开关；无页面脚本错误。截图在 `.local/qa/browser-output-admin-client.png` 和 `.local/qa/browser-output-admin-own.png`。
- 线上 `GET /healthz` 返回 `ok:true`，首页引用新版 `index-CdBcNbQC.js`；旧 `:8080/healthz` 正常。线上网站容器镜像为 r2，PostgreSQL 容器仍健康。

## 数据与回退

- 迁移：`016_room_output_target.sql` 给 `rooms` 加 `output_target`，原有房间默认 `robot`；旧内容及三组连接配置未迁走。
- 迁移前备份：`/opt/miaofei-cloud-staging/backups/20261107-browser-output-r2-before.dump`，已用 `pg_restore -l` 校验，权限 `0600`。
- 上一版镜像 `miaofei-livecast:20261107-flows-bc57aea20f1b` 和原发布目录保留。运行配置备份为 `/opt/miaofei-cloud-staging/shared/runtime.env.before-browser-output-r2`。迁移只增加带默认值的列，旧版可读旧字段；若回退应用，可恢复上一版镜像与 `current` 指向后重新创建 `web`，不要删除数据库列或覆盖备份。
- 构建时产生但未上线的 r1 镜像/目录与上传的临时压缩包已清理。

## 现场边界

- 新站尚未登记机器人设备，网关当前禁用；旧 `:8080` 服务保持独立。真实机器人播报、WSS 设备鉴权与现场听感尚待设备方联调。
- 线上实时弹幕采集开关仍关闭。现有容器浏览器采集的运行隔离与网络出口需要单独验收后再开放；本次网页接管测试和三组功能试听不等于真实直播间弹幕已在线播报。
- 浏览器播报要保持接管网页打开；直播软件需要采集这台电脑的系统声音。手机浏览器的后台播放限制尚未现场验证。
