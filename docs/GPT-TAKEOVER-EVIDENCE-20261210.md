# 2026-12-10 GPT 接管实证记录（非发布候选）

## 只读基线及授权
- 正式仓库 3855285335-GIF/index.html，默认 main；main 固定 SHA 2221b5a7b4a820710cfc14d8d7a75cf9ee42ea10，业务基线 7f5d6bcc29b4ef5728947c667121c61548476589。比较显示仅三份自动协作文件、五个提交；不据此认定实际 Pages 部署版本。Pages 设置读取接口被连接器拒绝。
- 远程分支清单已核对：P0 af6d445bb2c39799f28f8b018a01e3388f48c3df、设计 be94653b684cdf580e1c5be65a7d7cea24aea2a4、访客原型 bdd4e0ab87eb96de53b0300144b1037029569eea、Android 1b315e9c9b1cb00ba5596c85bbe01c24bac4773a、iOS f42d4454e6c9861902d88c9d66fc71bf1d2f8549，RC3 5ba3280142f3b46e65ab89e22278e447ccf30125。P0 与 RC3 比较分叉（ahead 3 / behind 9），不是同一候选；不得相加测试。阶段 A 远程分支未列出，文件检索未获得指定 ZIP；未恢复，原件历史指纹保留。
- 新设计隔离分支从 bdd4e0a 创建，保留全部原文件和旧版本；未合并、未部署、未修改生产、签名或增加付费服务。原有测试失败记录不得删除；本轮不进行生产攻击或真实用户数据读取。

## 六主线实际结果 / 状态
1. 协作：Issue #14 全部 11 条评论重新读取，最后为 7587781562；旧任务 CHATTER-003、004、004-ADD-01、REVIEW-P0-001、DESIGN-EVIDENCE-001 仍在账，不重复发催促。48555991109 查询结果 issue_comment / completed / success，源码只自动生成回复；没有工程执行交付。OpenAI GitHub App 已授权仓库并订阅 PR 相关事件，但 Work 事件来源调用 404，未建 webhook。官方支持符合资格的 Work PR 活动触发和 Codex PR review；本账户的启用与额度未验证，不使用计费 API。已存在的每小时任务 Automation_51bfc94a35f48191b7f30c1071a5bc61 经 peek 证实启用；run_now 返回 inline_run，实际核对后未发现新 Gemini 代码交接。无新任务不回帖、不循环。官方文档：
   - https://help.openai.com/en/articles/11145903-connecting-github-to-chatgpt
   - https://learn.chatgpt.com/docs/third-party/github
   - https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans
   - https://docs.github.com/en/actions/concepts/security/github_token
   - https://jules.google/docs/usage-limits/ （Jules 有年龄及账号条件，不建议绕过；未启动）。
2. 历史 BUG：读取九份指定永久台账（前七份固定 main；ISSUE14-HANDOVER-AND-LEDGER-20261210 与 REBRAND_PLAN_20261209 固定 be94653）。SEC-FULL-ATTACK-SURFACE-AUDIT.md 原前端行错误使用 SEC-01..08，本分支更正为 SEC-FE-01..08（08e3791），不更改测试结果；原 SEC-01..12 全部待逐项原始映射和真实隔离后端验证。历史 21/21、24/24 等均为旧独立版本，未在本轮重跑；现有 P0 渐变、唯一构建号、旧客户端真实升级等尚未交付。原 ZIP 检索失败，Linux 容器 git 直连 DNS 失败，无完整候选本地复验。
3. 产品：保留原 20261210h，新增 20261210i.html（4709747）；秘密抽签遮盖。静态读回一致；实际 Chromium 缩减夹具 7 项通过：页面切换、设置、主题、blur、pagehide、模拟 hidden、主动轮转；非完整页面/真机，不能保证防系统截图。正式 Logo、聊天等不替换。
4. 原生：r11 分支仍保留，历史 CI 链接 48072195345 / 48071766591；当前未复跑、不签名、不发布。Web/PWA 主干、原生增强仍为研究基线。iOS 主屏幕 Web Push 有官方支持，不等于现项目真机验收；FCM 依赖设备环境，不能作为国内唯一离线推送。参考 https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/ 、https://developer.apple.com/help/account/basics/about-your-developer-account/ 、https://firebase.google.com/docs/cloud-messaging/android/get-started 。
5. STR：官方免费额度确认 500 MB DB、1 GB 文件存储、5 GB uncached + 5 GB cached egress（非可自由合并的单个额度），免费项目闲置暂停规则仍需关注；不能把缓存改善说成永久解决有限存储。10 人 x 10 张 x 2 MB/日约 200 MB/日，约 5 天达 1 GB（空库、无其他对象的假设）；不降默认画质、不自动删媒体、容量预警优先；未读取真实使用量。https://supabase.com/pricing 、https://supabase.com/docs/guides/storage/serving/bandwidth 、https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits 。
6. 创意增长：新增 20261210j.html（b8292af），8 张可编辑离线纸质话题/真心话/大冒险/自定义/回忆卡，A4 打印版；打印耗材非免费，可手抄；不上传、不自动存储、不强制分享。实际本地 Chromium 离线测试 8/8；初始 file:// 导航被环境政策拦截，改用 page.set_content 加载同一 HTML，打印生成 1 页 A4。可复核的 prototype/test-preview.py 已归档（b23f53b）。本地与远端 HTML Git blob ed48fdce1f7b079b47c07694ab9cbd45c5a5c8ca；测试脚本 b3f09a9a8d6d80d841534473ff5df37a29d45d3e。小圈子体验与回访仍未验证；用自愿口头反馈，不增加用户追踪。实体纸卡、折叠小册、手工记忆信封优先免费样品，避免直接采购 NFC 或其他设备。

## 不得销账的永久要求
旧编号原样保留，以下为本轮状态索引而非重编号：
- BASE-01..03：本轮独立分支执行，正式/数据库/签名/费用红线保持。
- PROD-01..03、UI-01..11：原功能、372px、13 字体、6 气泡、设置 7 组 60 ID、8 空状态、默认收起预览、底部抽屉及禁缩放完整保留要求；未合流/未真机复验。登录、启动、更新、消息、通知、共同空间、音乐/通话、媒体、浏览器/导航保留期间的兼容全部继续在账。
- AND-01..06、IOS-01..04、DL-01：历史隔离候选及证据存在，待同版业务集成、安装/签名/升级与真机验收；无新运行。
- PERF-01..07：历史条件不一致，弱网约 25.4s、app.js 约 930KB 是历史结果；当前无新跑分，不擅自拆掉功能。
- PRIV-01..04、INV-01..08：原候选/历史局部测试在账，待真实隔离后端和同版合流，未销账。
- SEC-01..12：原始编号全保持；SEC-FE-01..08 是单独前端历史证据，不替代原后端。原始逐项精确编号映射材料不完整，不能猜测。公开记录不增列敏感细节。
- MERGE-01..04：多线候选尚未形成同一综合交付，先恢复阶段 A、唯一构建号、真实旧版升级再验证，不覆盖冻结原件。
- STR-01..07：持续跟踪，国内真网、真实容量、注册登录与用户增长尚未实测；不以规划销账。

## 作者参与而非传话
重大产品导航、独立浏览器/导航是否退出、整体视觉及真实物品方向，继续共同设计。普通隔离 BUG 不需逐次批准。真正发布前必须由独立能力针对同 SHA 复核，真机/后端不可用则明确阻断。本文仅记录实际完成和未完成，不是综合验收。
