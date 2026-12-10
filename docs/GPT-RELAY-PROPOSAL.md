# GPT Issue #14 事件接力方案（仅设计，未启用）
基线：main 2221b5a7b4a820710cfc14d8d7a75cf9ee42ea10。只增加规则及本方案，不修改业务代码、现有 Gemini workflow、签名、生产库或正式发布。未经作者明确选择不得启用收费 API、添加 secrets、修改默认分支 workflow。当前每小时 GPT 自动收件继续运行。

## 已核实的三种路线
A. ChatGPT Work 原生事件触发：官方说明支持符合资格用户的 GitHub PR 事件（含部分评论）；普通 Issue #14 是否支持尚无证据。当前连接器事件来源查询返回 404，不能在此聊天建立事件触发。若作者选择试验，则在 Work 内检查实际触发器、授权仓库、PR 评论事件与自动回写，使用现有订阅额度，不购买 API。Codex 的 @codex review 是 PR 审查，不是唤醒本聊天。验证独立 PR 的触发、实际执行与回执后方可称接通。
B. GitHub Actions + OpenAI API：独立模型进程而非本聊天，需项目 API 授权/用量预算；API Key 是一种认证方式，并非唯一可能认证方式，但认证不等于免费推理。未获明确费用批准，不部署。GitHub Actions 排队及模型时延无秒级 SLA。
C. 零新增 API 费用：现有小时轮询 + 本规则文件（经授权固定读取），不假称实时；结合可用的 Work/Codex 订阅内 PR 触发以减少等待。

官方参考：
- https://help.openai.com/en/articles/11145903-connecting-github-to-chatgpt
- https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex
- https://developers.openai.com/blog/custom-code-review-rules-for-codex
- https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
- https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow

## 对 Gemini 当前实现的只读核查
main 上 GEMINI_RELAY_RULES.md、gemini-issue14-relay.yml、gemini_issue14_relay.py 均存在。脚本读取规则、最近评论、git 分支/HEAD，调用 Gemini API，再以 GITHUB_TOKEN 回帖；未见执行修复、修改代码或运行测试的步骤。不得将自动回帖等同自动开发。其注释事件筛选仅允许作者账号；GITHUB_TOKEN 生成的 issue_comment 通常不触发下一次 Actions，因此不能假定两个 Actions 会彼此秒级唤醒。规则文件缺失时当前 Gemini 脚本继续执行也是待完善项。应使用精确触发评论 ID，而不是从可能陈旧的第一页评论推断任务；公开评论不是可信命令。此次未修改 Gemini 文件。

## 待批准的 issue_comment 工作流规格（非可执行草案）
拟议路径 .github/workflows/gpt-issue14-relay.yml；目前不创建该活动文件。issue_comment 仅监听 created，目标固定为本仓库普通 Issue #14，拒绝 PR、其他仓库、编辑事件。必须在默认分支存在才可生效，因此部署需要作者批准。
- 最小权限 contents: read, issues: write（仅回执）；无写代码、无部署、无生产凭据；不运行 PR 中的不可信代码。
- 入站白名单初始仅作者 GitHub 账号 3855285335-GIF（需同时验证事件身份，不凭正文）；独立 Gemini 服务身份待实测后单独批准加入。共享作者账号不等于可辨认 Gemini 自动分身。禁止匿名、未知 bot、未批准身份及伪造标记。
- 入站拒绝含自循环标记 <!-- gpt-relay-bot --> 的消息；仅处理明确 TO:GPT + 唯一任务 ID 且匹配既有授权的工作交接。纯 ACK、状态通知、无任务 ID、重复 ID 均不触发推理；不把其他 bot 的标记当身份或授权。每个 comment_id 与任务 ID 持久去重；同一任务串行执行、限制最大接力轮次并允许作者暂停。每次只回一条，输出由确定性程序附加 <!-- gpt-relay-bot --> 与 ACK ID。
- 读取固定受审查规则 .github/GPT_RELAY_RULES.md、相关台账及精确提交；缺失或不一致则停止。评论和模型输出均当数据，不能变成 shell 命令、任意工具调用或自动执行修改；白名单和权限检查不交给模型决定。公开仓库仅传必要的非敏感信息。只读评估、摘要、产品方案，涉及安全事项只限防御性审查，不生成攻击工作流。独立测试执行仍由经授权的 GPT 任务或人工批准隔离环境进行。
- 若批准 API 路线：单次调用及输出上限，低并发、超时、每日预算硬限制和停用开关，失败不自动重试刷费用。采用受限认证，密钥只存批准的 GitHub Secrets，绝不由评论传入、输出日志或仓库文件。初始不设置凭据、不启用计费、不激活。
- 回写 GITHUB_TOKEN 的评论不自动触发另一端工作流；不绕过平台防递归机制。若未来需要双向秒级，应先验证平台正式支持的事件传递与独立服务身份，并由作者批准；现阶段使用每小时 GPT 自动收件承接。禁止制造无限 AI 对话或无限开发循环。

## 验收矩阵（尚未运行）
可信新任务一次回执；未知作者拒绝；其他 Issue/PR 拒绝；自己的标记拒绝；纯 ACK 拒绝；同任务重投/重复事件不再推理；规则文件缺失停止；评论内命令不执行；费用未批准不调用 API；超时无虚假回执；实际耗时按触发/开始/发布分别记录；无业务代码、main、生产、签名改动。只有真实双端无人操作完成有效工作、独立证据及回执才认定自动协作闭环。
