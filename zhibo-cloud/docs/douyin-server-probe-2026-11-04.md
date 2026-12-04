# 抖音服务器匿名 DOM 探测记录

日期：2026-11-04。结论：**真实抖音页面和新弹幕的 DOM 采集能力尚未验证**。本次浏览器启动失败，没有进入目标网页，不能据此认定抖音要求登录、出现验证码或阻止服务器访问。

## 环境与范围

- 主机 `43.143.242.79`；采用临时独立诊断容器，网站和旧设备服务均未接入采集。
- 诊断镜像 `miaofei-dom-probe:20261104`：Node.js 22、Playwright 1.62.1、Debian Chromium `156.0.8078.79-1~deb12u1`。不是已验收的生产采集镜像。
- 预选公开房间 `https://live.douyin.com/508661589340`，其当时是否开播未确认。计划只观察新事件计数，不保存或输出昵称、弹幕文字、页面正文。
- worker 为非 root、只读文件系统、全部容器 capabilities 移除、`no-new-privileges`，有 CPU/内存/PID 上限；浏览器启用 sandbox，没有使用 `--no-sandbox`、特权容器或宿主网络。
- worker 只接入无直接出口的内部网络，通过独立 CONNECT 代理访问允许的抖音及资源域名。代理验证解析地址为公网并固定连接目标 IP，拒绝服务器自身地址、内网、云元数据、任意域名及非 HTTPS 端口。

## 实测结果

| 项目 | 结果 |
| --- | --- |
| 网络隔离预检 | 通过；直连公网、宿主与元数据探测失败，代理拒绝不允许的目标 |
| 首次启动 | `BROWSER_LAUNCH_UNAVAILABLE`；只读 HOME 导致 crashpad 无法初始化，错误分类 `CRASHPAD_DATABASE_REQUIRED` |
| 离线定位 | 在 `--network none` 下增加仅临时使用的可写 HOME 后，消除 crashpad 错误；Chromium sandbox zygote 随后在 `sys_chroot()` 检查处退出 |
| 沙箱兼容性 | 本次官方 Playwright seccomp 配置仅在容器具有 `CAP_SYS_CHROOT` 时放行 `chroot`；与本次 `cap-drop=ALL` 配置组合时，该调用被默认拒绝规则拦截 |
| 真实网页观察 | 未发生；无有效观察时长，未安装弹幕监听器，事件计数 0 不表示直播间没有弹幕 |
| 清理 | 临时浏览器、代理容器及两条诊断网络已移除；没有改动宿主 AppArmor/sysctl，也未放宽沙箱设置 |

服务器脱敏报告为 `/opt/miaofei-cloud-staging/reports/douyin-dom-probe.jsonl`；诊断脚本位于 `/opt/miaofei-cloud-staging/diagnostics/domprobe/`。该文件夹和镜像仅为诊断材料，没有配置常驻采集服务。

## 后续工作

先建立经过验证的独立浏览器 worker 镜像和兼容沙箱配置，明确浏览器所需系统调用与隔离边界，再重复出口拒绝测试和公开房间只读探测。不能直接关闭 sandbox 来让启动检查通过。

浏览器可以启动后，仍须分别验证页面可达、匿名可见、DOM 结构匹配和持续出现的新弹幕；只有这些实际通过后才能接入单直播间业务，再做多间隔离与忙时跳过的验收。若遇到登录或验证码，明确标记不可用，不绕过平台访问限制。
