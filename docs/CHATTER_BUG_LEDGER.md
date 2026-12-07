# Chatter BUG 台账（初始导入，未发布）
不删除历史记录。按主总账子项补录所有历史反例；以下是近期重点状态，并非全部问题。详情/复现仅使用隔离数据，公开分支不得含生产密钥/真实用户数据。关闭需对应原回归、最终合流、真实适用环境及用户验收。
| ID | 当前问题/状态 | 证据或下一步 |
|---|---|---|
| INV-D01 | 身份依赖缺失错误放行；r5独立反例通过 | E11，保留 |
| INV-D02 | 撤销/接受及回滚后旧审批残留；r5反例通过 | E11，保留 |
| INV-E01 | 持锁撤销半完成；r5三事务retry_busy原子回滚及重试通过 | E11，保留 |
| INV-F01 | RR插入竞争超员；r5两个版本确定性反例通过 | E11，仍待全部入口和生命周期 |
| INV-G01 | 成员键UPDATE不经过计数器插入删除触发器；隔离不变量失败 | E11，限制身份键修改或完整原子维护；生产普通角色无UPDATE RLS policy，未证实线上可利用 |
| INV-G02 | 初始化计数与在线成员写入的同步风险、计数漂移、删除/删群/重迁边界 | 源码待确定性测试，不作已复现结论 |
| INV-G03 | 旧RPC模拟catch不代表生产返回契约，前端retry_busy/full/40001兼容 | INV-06/07，待真实函数与浏览器 |
| MOB-H01/02 | 错误S.me.acc账号字段、hydrate前置旧账号握手 | E10，需真实app.js反例 |
| MOB-H03 | 原生通知权限入口未接入 | E10 |
| MOB-H04/05 | 私聊m:标签及群会话参数/资格检查 | E10 |
| MOB-H06 | ACK与失败/超时处理 | E10 |
| MOB-H07 | app.js与旧RC2 manifest指纹不匹配 | E10，候选重新生成版本/指纹 |
| MOB-H08/09 | 多行Shell、错误APK文件名 | E10；GPT独立APK归档E09已补，不代表Gemini原工作流已修 |
| UI-01/02 | 黑白闪屏、iOS顶部模糊 | 真机/根因未完成 |
| UI-03/05 | 毛玻璃、返回/手势 | 完整业务未验 |
| PRIV-03 | GPT容量、超时修复待全栈；饱和、慢请求体、分布式 | E07 |
| CHAT/MEDIA/CALL/MOM/TOOL/UPD | 历史修复与完整回归 | 主总账逐子项追踪，不能因这里为索引而删除 |
| SEC-01..12 | 早期全站安全待最新只读核查 | E03 |
| PERF-01..07 | 性能基准和优化未完整实施 | 独立专项；不以删功能换性能 |

## 2026-12-08 append
- INV-G01: E13 original independent membership key update rejection passes both PG versions; keep regression, no final production close. INV-G02 initialization concurrency and INV-G03 real old RPC/frontend contracts remain open.
- MOB-R3-01: native permission enabled but pushOn() reads web Notification permission, reports false. E14 failure.
- MOB-R3-02: pushSync() clears native on state when browser permission absent. E14 failure.
- MOB-R3-03: pushDisable() sets on=0 but localNote() still posts through native bridge; ordinary message notifications need explicit local preference gate and system state handling. E14 failure; distinguish forced calls/requests and documented browser legacy semantics.
- MOB-R3-04: special r:/i: hook calls nonexistent switchTab instead of existing goRequests/goTab. E14 failure.
- MOB-R3-05: empty expected account binding accepted by web hook; native dispatch/ACK also lack strict matching/nonce. E14 direct web hook failure; no demonstrated external exploit.
- MOB-R3-06: native settings rendering/test/preview still depend on web push APIs, group conv_key vs actual convKey, readiness before friends/conversations hydration, four-second permission callback deadline and missing account binding in onShowLocalNotification require review. Source observations; no complete device reproduction.
- MOB-H07: app.js and other 5 supplied manifest assets hashes now match; bridge not included in manifest, other 3 vendor files not in overlay; final full candidate cache integrity still open.
- MOB-H08/H09: single script corrected, original old assertion stale; find|head selects first, not unique, sha file contains absolute path. Original APK archive E09 remains valid, new workflow not yet executed.
- PRIV-03: two Edge candidate fixes now official local fullstack validated E15. Other limits remain.
- PERF-02: E16 candidate removes repeated outbox traversal preserving rendered row output, full browser and device benchmarks pending.

## 2026-12-08 用户线上截图反馈
- LIVE-UI-01（UI-13）：消息通知行点击后详情远离入口，用户需继续向下滑动才可见。main 1541aba / 20261206g 源码 index.html btn-notify 位于1634附近设置组内，notify-box在整个组后1644；app.js约11503仅切换display。r3候选仍把详情放在整个通知组后。已确认结构性原因；局部候选需完整合流验证。
- LIVE-UI-02（UI-12）：动态左滑后白屏（用户真机截图）；源码 activateTab只切class、不为普通页面写入导航历史；旧popstate主要处理弹层、聊天、工具及lastChat，动态按钮硬编码返回convs，不记真实来源。确认导航覆盖不足，但白屏精确触发链尚未在真实iOS复现。禁止标记根治。用户要求所有页面记住上一层，滑动真实返回而不是全面禁用手势。
- LIVE-NOTIFY-01（AND-03/IOS-02）：截图显示已开启及关APP后仍可收到提醒的文案；用户明确原生APP应申请权限。main仍只用网页Notification/PushManager判断；原生权限、订阅与远程能力必须独立校验。截图本身不证明推送实际到达或失败。
