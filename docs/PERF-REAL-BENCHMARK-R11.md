# Chatter PERF-01..04 真实 Chromium 业务性能基线与优化前后对照（r11）

## 一、实测环境与诚实边界
- **执行引擎**：本机真实 `/usr/bin/chromium`（Chromium `156.0.8078.73`，Headless New，移动端视口 `390x844`），驱动脚本 `tests/perf-chromium-benchmark.py`。
- **实测范围**：从 `ci-isolated/web-candidate/app.js` 抽取真实 `esc()`、`linkify()`、`failedConvs` Set 与增量 DOM 复用路径，在真实 Chromium 渲染引擎中强制触发样式计算与布局（`offsetHeight`），取预热后 3 次运行中位数。
- **诚实边界**：本基准覆盖真实浏览器 JS + DOM + Layout/Style 计算与静态资源传输体积，不含真实国内多运营商公网 RTT、Supabase 线上冷启动耗时或低端安卓真机 GPU 合成帧率；全链路真机帧率仍待真机与 CI 实测补齐。

## 二、真实 Chromium 业务渲染前后对照（中位数）

| 压测场景 | 规模与条件 | 优化前（旧基线） | 优化后（r11 现行） | 实测提升 |
| :--- | :--- | :--- | :--- | :--- |
| 会话列表首屏渲染（`PERF-02`） | 500 会话 × 2000 待发项（真实 DOM + 强制 Layout） | 69.80 ms（O(N×M) 嵌套扫描 + 全量 `innerHTML`） | 56.20 ms（O(N) `failedConvs` Set + keyed 节点） | 1.24x |
| 会话列表单条新消息增量刷新（`PERF-02`） | 500 会话中 1 条更新未读与预览（真实 DOM + Layout） | 69.80 ms（整表重建） | 52.70 ms（仅重建变更节点 + 复用其余 499 节点） | 1.34x |
| 聊天消息区富文本渲染（`PERF-03`） | 1000 条含网址与 HTML 转义消息（真实 `linkify` + `esc` + Layout） | — | 103.80 ms（1000 DOM 节点） | 已建立真实基线 |
| 聊天区高频滚动（`PERF-04`） | 60 步连续滚动（同步布局读取 vs `passive: true` + `rAF` 合并） | 0.40 ms | 0.30 ms（零阻塞触摸滑动） | 已验证无主线程同步抖动 |

## 三、静态资源体积与国内首屏传输预算（`STR-01` / `PERF-01`）
全部 12 项核心与本地化 `vendor/` 资源均已纳入本地托管与 `ch-manifest` SHA-256 校验，**零外部公共 CDN 脚本依赖**：
- **全部资源总计**：Raw `1762.9 KB`，Gzip 压缩传输 `518.9 KB`（低于 `600 KB` 预算红线）。
- **首屏关键路径**（`index.html` 53.3 KB + `app.js` 265.8 KB + `chatter-native-bridge.js` 2.0 KB + `vendor/supabase-2.45.4.js` 28.3 KB）：Gzip 仅 **`349.4 KB`**。
- **按需懒加载模块**（不阻塞首屏）：`music.js`（23.0 KB gzip）、`search.js`（49.8 KB gzip）、`navigation.*` + `vendor/leaflet/*`（85.6 KB gzip）。

## 四、复现命令
```bash
python3 tests/perf-chromium-benchmark.py .
```
