# 厂商服务内的机器人播放桥

此模块和厂商 `livecast_mock_server.py` 在同一个进程运行。网站通过 Unix socket 查询已经完成 hello、已在厂商端绑定的连接，并向指定的设备与会话发送播放或停止指令。桥接器只记录板子实际返回的 `audio_started` 和 `audio_finished`。新连接须使用新会话标识。

## 安装

1. 保存当前 systemd 服务的完整启动命令及 drop-in 配置。把同目录的 `livecast_bridge.py` 和 `run_with_livecast.py` 安装到 `/opt/livecast-mock/`，使用厂商已有的 Python 3.12 和 aiohttp 虚拟环境。
2. 为厂商服务增加独立的 systemd drop-in。保留原有可执行文件和所有参数，只把命令中的脚本路径 `/opt/livecast-mock/livecast_mock_server.py` 改成 `/opt/livecast-mock/run_with_livecast.py`。覆盖 `ExecStart` 前先使用空的 `ExecStart=` 清除原指令。
3. 在该 drop-in 的 `[Service]` 中加入以下配置。

```ini
RuntimeDirectory=livecast-vendor
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
Environment=LIVECAST_BRIDGE_SOCKET=/run/livecast-vendor/playback.sock
Environment=LIVECAST_BRIDGE_MEDIA_ORIGIN=https://livecast.miaofei.cc
```

4. 执行 `systemctl daemon-reload` 并重启厂商服务。这会断开原有板子连接，待固件按原地址重连。服务创建的 socket 权限为 0600。网站容器须使用与厂商服务相同的宿主 UID（当前为 1000），以只读 bind mount 挂载整个 `/run/livecast-vendor` 目录，并设置 `VENDOR_ROBOT_PLAYBACK_SOCKET=/run/livecast-vendor/playback.sock`。保留目录可让容器在厂商服务重启后看到新 socket。
5. 以服务 UID 运行 `curl --fail --unix-socket /run/livecast-vendor/playback.sock http://localhost/v1/state` 核对在线编号和会话。空的 devices 数组代表当前没有符合条件的连接。播放时，网站提供带签名的短期媒体链接，桥接器向同一 HTTPS 站点发送 HEAD 校验授权及有效期后再向板子下发。网站和板子都需要能访问媒体站点。厂商原有控制台仍可停止播放。

轮询接口接收上一次的整数 cursor，首次不传。服务重启或超过最近 512 条回执窗口时，接口返回新的快照和 `reset: true`。应用应作废旧播放状态。HTTP 播放响应只确认已写入连接，出声需结合板子的播放回执和现场扬声器核对。

## 回退

先移除网站的 socket 配置和目录挂载并重新创建网站容器，再删除本次添加的厂商服务 drop-in。执行 `systemctl daemon-reload` 并重启该服务。原厂商 Python 文件、设备令牌、板子固件和 WSS 地址均沿用原配置。
