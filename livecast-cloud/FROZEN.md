# 冻结：这是 reference server 的源码

**不要在这个目录里改任何东西。**

- 这里对应的是 `livecast.miaofei.cc`（reference server），线上运行镜像 `20261123-playback-scope-v66`。
- 目标站点 `zhibo.miaofei.cc` 的源码在仓库根目录的 **`zhibo-cloud/`**，所有新改动都在那边。
- 两份源码自 2026-11-30 起物理分离，互不影响。

## 为什么冻结

reference server 上跑的是别的客户的真实业务。任何"顺手改一下"都可能在某次重新构建时被带上去，而它不需要这些改动。

## 如果确实要动它

先确认三件事：

1. 改动是否只服务 `zhibo`？如果是，去 `zhibo-cloud/`。
2. 是否已经有一个 `zhibo-cloud/` 里的等价实现？
3. 改动是否会改变 reference server 的行为？如果会，需要单独评审、单独构建、单独部署。

## 部署提醒

向 livecast 部署 = 用这个目录构建镜像 → 上传 → 切换 `LIVECAST_IMAGE`。这三步默认不做。

---

冻结日期：2026-11-30
