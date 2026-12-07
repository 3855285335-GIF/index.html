# Chatter 测试证据索引（独立分支）
每条证据必须注明对应版本和验证层级；禁止用低层测试冒充完整业务或真机。日期2026-12-07。
| ID | 对象/结果 | 证据与限制 |
|---|---|---|
| E01 | main基线1541aba92bb9035075efd08a6c629ac3d24be86c | 本轮通过GitHub只读核对；生产Pages来源和可恢复备份仍待最终核验。 |
| E02 | 8.6.8 RC2 20261206r，146项自动化及12项Chromium设置通过 | 历史候选结果，冻结原包；非最新合流或真机。 |
| E03 | 2026-11-19历史全项目审计与旧候选 | 历史问题保留，准确生产仓库随后更正为index.html；必须重新核实，不把旧告警当当前事故。 |
| E04 | Android r2 API30/31/33/35 12/12 | https://github.com/3855285335-GIF/index.html/actions/runs/47829424772 ，原生/fixture非完整业务。 |
| E05 | iOS r2 XCTest5/5及unsigned IPA | https://github.com/3855285335-GIF/index.html/actions/runs/47818657226 ，归档16059808416，未签名未真机。 |
| E06 | 私有媒体原始PG15/17与官方PG15全栈 | https://github.com/3855285335-GIF/index.html/actions/runs/47802733700 及 https://github.com/3855285335-GIF/index.html/actions/runs/47802601197 ，尚未验证最新Edge补丁及PG17官方全栈。 |
| E07 | GPT Edge候选原10/10、新回归2/2 | https://github.com/3855285335-GIF/index.html/tree/staging/private-media-ci/ci-isolated/self-review ，本地测试；容量饱和、请求体期限、分布式限流未结。 |
| E08 | r4默认六组强化竞争12/12；RR旧缺陷 | https://github.com/3855285335-GIF/index.html/actions/runs/47838941552 ，整体失败保留；前端仍待真实合流。 |
| E09 | Debug APK实际构建、v2签名验证及归档成功 | https://github.com/3855285335-GIF/index.html/actions/runs/47844204156/artifacts/16070713711 ，1.1.0，约1.3MB；同r2原生源码、CI加固，回环fixture专用，非生产可联网升级版。 |
| E10 | 20261207h本地8/8及JS语法通过 | 原包509432字节，SHA-256 152f2ecba6e87d26059603408b19979c53ed9fb9949e742de453b3c73fba2c47；真实源码账号字段、握手时机、原生权限、会话跳转、ACK、manifest及CI归档路径仍有问题。下载页原型未合流。 |
| E11 | r5 20261207g原始生命周期及独立D01/D02/E01/RR测试通过 | https://github.com/3855285335-GIF/index.html/actions/runs/47845013579 ，PG15/17原始03/03b/02/重迁均通过；独立成员键UPDATE不变量失败，真实普通客户端越权未证实，整个CI失败。 |
| E12 | r3与r5双迁移顺序及独立回滚 | r3 https://github.com/3855285335-GIF/index.html/actions/runs/47835138023 ；r5 https://github.com/3855285335-GIF/index.html/actions/runs/47845367006 ，PG15/17各两顺序通过，原始SQL与合成基线，不含最新Edge全栈。 |

## 2026-12-08 r6 / mobile r3 evidence (append-only)
| ID | Object/result | Evidence and limits |
|---|---|---|
| E13 | r6 safety invite exact-source PG15/17 both success | https://github.com/3855285335-GIF/index.html/actions/runs/47929676516 ; 03/03b/02/re-migration, D01/D02/E01, RR cap, privileged membership key UPDATE rejected, actual=100 counter=100. Historical migration initialization concurrency and old production RPC full behavior still open. |
| E14 | Mobile r3 original new 2/2, original old 7/8, independent 0/5 | Package SHA-256 332ab2c744305659c81513bbabc6e94fb1eb39ea6f2d8fc48a56a865a639d9a7; https://github.com/3855285335-GIF/index.html/tree/staging/android-shell-ci/ci-isolated/mobile-review-r3 ; actual function bodies with synthetic dependencies, not whole app/browser/device; old static assertion expects inline shell, new uses external script. Native sources unchanged from previous h archive; no new simulator run. |
| E15 | Edge hardening official local fullstack SUCCESS | https://github.com/3855285335-GIF/index.html/actions/runs/47930320228 ; candidate capacity/upstream response body regressions 2/2, original official Auth/Storage/PostgREST/Edge/rollback E2E 1/1, cleanup success. Original local tests 10/10 using r3 app. Client body timeout, saturation and distributed limits remain open. |
| E16 | PERF-02 renderList outbox indexing local candidate | https://github.com/3855285335-GIF/index.html/tree/staging/project-ledger/ci-isolated/performance-review ; actual renderList function, synthetic dependencies, HTML row outputs byte-equal, 100 conversations/50 outbox: 5000 -> 50 visits, median 0.73 -> 0.48ms; 1000/500: 500000 -> 500 visits, 14.40 -> 4.80ms; 15 measured repetitions after 4 warmups. Not browser DOM or device benchmark, not integrated. |
| E17 | r6 dual migration initial run failed because two new synthetic groups lacked required owner_acc | https://github.com/3855285335-GIF/index.html/actions/runs/47929966623 ; fixture-only correction, rerun https://github.com/3855285335-GIF/index.html/actions/runs/47930728676 ; at last check still running. No change to business SQL. |

E17 final follow-up: rerun 47930728676 completed SUCCESS on PG15 and PG17; both migration orders, independent invite rollback preserving media/RLS, and media data-preserving rollback with invitation tests passed (4/4). Initial owner_acc fixture failure retained. This is SQL-only combined testing, not the Edge-inclusive combined fullstack.

## E18 用户线上实机反馈（2026-12-08 06:10–06:11）
用户提交三张iPhone截图：消息通知行处于记录与存储组顶部；展开详情出现在组底部；动态滑动后内容区纯白。源代码只读核对 main 1541aba92bb9035075efd08a6c629ac3d24be86c，index.html引用20261206g。确认通知详情位置及toggle行为；确认普通tab未纳入history且动态返回硬编码消息页。用户截图与源码结合支持问题记录，但没有现场iOS日志，不能断言白屏精确根因或当前部署资源与main完全一致。截图不上传公开仓库。

E19: notification layout candidate `ci-isolated/ui-feedback/notify-inline.py`, applied to local copy of mobile r3 (not original). Chromium actual HTML/CSS with scripts stripped, extracted click handler and mocked paintPush/checkSchema, widths 375/390/430/1280. Gap between trigger and detail 168px -> 0px, state visible, controls retained, aria-expanded=true; programmatic second click collapses. Initial full force-click collapse check failed in isolated fixture; real touch/ordinary click repeat, full app, theme/device testing and manifest regeneration remain open. Not merged or published.

## E20 2026-12-08 mobile r4 actual attachment review
50 files, actual 514579 bytes, SHA-256 ef2ff96f139ab3bd907697307f7ecb9b794db6b8540b3c4557b645749cf8d30c (delivery claimed different). Raw Node tests 9/10, failure ctx.pushOn is not a function. Independent harness-only correction vm evaluation of lexical const, 2/2 r4 tests. Separate actual function body regression 5 prior cases pass, three additional fail (native clearing, test button, timeout state). Chromium actual HTML/CSS with scripts stripped, isolated extracted handlers/mock dependencies/no network: notification normal click expand/collapse gap0 at 375/390/430/1280. Store adjacent but aria false; no complete backend test. Native callback returned tab-me with main scroll 500→0; synthetic popstate left tab-moments; explicit back tab-convs; native back traversed under active veil and invoked mocked form closer despite locked flag. No true iOS gesture or latest native simulator run. Actual r3/r4 renderList functions: 100/50 visits 5000→50, median 0.56→0.42ms; 1000/500 visits 500000→500, 13.55→4.36ms, identical HTML rows, 4 warmups/15 measurements; no full DOM performance claim. 7 present manifest file hashes match, 3 vendor missing, bridge unversioned script. r3→r4 changed 7 files, native Kotlin/Swift unchanged, no new Android/iOS build. Prior SQL r6 and Edge evidence retained.
