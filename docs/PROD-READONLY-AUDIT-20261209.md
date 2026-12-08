# Chatter 生产库只读盘点与 SEC-01..12 元数据核查报告（2026-12-09）

安全红线声明：本次核查对生产 Supabase 项目 `uaoiqbxptnbrvkzjwguc` 仅执行 **100% 只读 `SELECT` 与只读 `GET` 元数据查询**，零写入、零 DDL、零数据修改。另一项目 `bjpagltblvejqrvefdur` 经只读确认属于用户的其他游戏项目（含 `skate_scores` 等表），**严禁作为 Chatter 测试库触碰**。

## 一、生产真实容量盘点（STR-02 真实基线，替代假设参数）
- **数据库总大小**：`24 MB` / `500 MB`（占用率 **4.8%**）
- **注册用户数（`public.profiles`）**：`20` 人
- **历史消息总数（`public.messages`）**：`1,920` 条
- **Storage 真实占用（`storage.objects`）**：`83.95 MB` / `1,024 MB`（占用率 **8.2%**），共 `177` 个对象，实测平均单文件大小约 **`485 KB`**。
- **结论**：当前 20 人真实使用下，数据库与存储均低于免费层上限的 10%，短期内完全安全；但仍维持 `STR-02` 永久在账，持续跟踪长期增长且绝不未经批准自动删用户媒体。

## 二、生产只读 SEC-01..12 元数据核查结果
| 核查项 | 生产只读实测值 | 结论 |
| :--- | :--- | :--- |
| `anon`/`authenticated` 对 `public.*` 的 `TRUNCATE` 授权 | `0` | 已收口 |
| `public.*` 未开启 RLS 的表 | `none`（全部开启 RLS） | 已收口 |
| `SECURITY DEFINER` 函数缺失 `search_path` | `none`（全部锁定） | 已收口 |
| Storage 桶状态 | `chat-media:public=true` | 私有媒体 8.7.1（`chat-media-private`）尚未部署生产，等待用户批准 |
| 已部署 Edge Functions | `chatter-push`、`chatter-search`、`chatter-account`、`chatter-backup`（均 `ACTIVE`，`verify_jwt=false`，由函数内自主鉴权） | `chatter-media-sign` 尚未部署生产 |

## 三、既有隔离 CI 绿标证据汇总
- **Android r11 隔离模拟器矩阵**：`staging/gpt-android-r11-20261208`（Run `48072195345`，API 30/31/33/35 全绿）。
- **iOS r11 隔离模拟器**：`staging/gpt-ios-r11-20261208`（Run `48071766591`，全绿）。
- **私有媒体 8.7.1 本地全栈**：`staging/private-media-ci`（Run `47930320228`，全绿）。
- **安全邀请 8.7.0 r6 + 私有媒体双迁移（PG15/PG17）**：`staging/safe-invite-pg-ci`（Run `47930728676`，全绿）。
