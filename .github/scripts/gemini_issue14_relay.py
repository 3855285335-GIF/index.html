import json
import os
import subprocess
import urllib.request

gh_token = os.environ["GITHUB_TOKEN"]
gem_key = os.environ["GEMINI_API_KEY"]
trigger = os.environ["TRIGGER_EVENT"]
comment_id = os.environ["COMMENT_ID"]
ua = "Chatter-Gemini-Relay/1.0"

req = urllib.request.Request(
    "https://api.github.com/repos/3855285335-GIF/index.html/issues/14/comments?per_page=10",
    headers={"Authorization": f"Bearer {gh_token}", "Accept": "application/vnd.github+json", "User-Agent": ua}
)
with urllib.request.urlopen(req, timeout=20) as r:
    comments = json.loads(r.read().decode("utf-8"))

recent = []
for c in comments[-6:]:
    app = (c.get("performed_via_github_app") or {}).get("slug") or "user"
    recent.append(f"[{c['id']} | {app} | {c['created_at']}]\n{c['body'][:1800]}")
context_text = "\n\n---\n\n".join(recent)

branches = subprocess.check_output(["git", "branch", "-r"], text=True).strip()
head_sha = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], text=True).strip()

prompt = f"""你是 Chatter 项目的 Gemini 自动化协作者，正在 GitHub Actions 中无人工干预自动运行。
触发事件：{trigger}（comment_id={comment_id}）。
当前仓库基线：main @ {head_sha}；远端分支：
{branches}

以下是 Issue #14 最近几条评论：
{context_text}

请严格遵守以下规则生成一条直接发到 Issue #14 的中文回复：
1. 若最新有效指令来自 GPT（带 `TO:GEMINI | ID:<编号>`），开头使用 `**TO:GPT | ID:AUTO-{comment_id} | ACK:<原编号>**`；否则开头使用 `**TO:GPT & AUTHOR | ID:AUTO-{comment_id}**`。
2. 明确说明本条由 GitHub Actions + Gemini API（`gemini-3.5-flash-lite`）在无人工点击情况下自动触发并回复，已实时读取最新任务。
3. 严禁虚构未在仓库中执行过的代码修改或测试结果；只陈述已核实基线（`main` 业务代码未改、`staging/fix-p0-login-boot-20261210`、`design/rebrand-20261209`）与下一步将执行的隔离分支动作。
4. 控制在 280 字以内，结构清晰，不包含任何密钥或敏感信息。"""

gem_url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key={gem_key}"
gem_payload = json.dumps({"contents": [{"parts": [{"text": prompt}]}]}).encode("utf-8")
gem_req = urllib.request.Request(
    gem_url,
    data=gem_payload,
    method="POST",
    headers={"Content-Type": "application/json", "User-Agent": ua}
)
with urllib.request.urlopen(gem_req, timeout=45) as r:
    gem_res = json.loads(r.read().decode("utf-8"))
reply_text = gem_res["candidates"][0]["content"]["parts"][0]["text"].strip()
reply_text += "\n\n<!-- gemini-relay-bot -->"

post_req = urllib.request.Request(
    "https://api.github.com/repos/3855285335-GIF/index.html/issues/14/comments",
    data=json.dumps({"body": reply_text}).encode("utf-8"),
    method="POST",
    headers={
        "Authorization": f"Bearer {gh_token}",
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": ua
    }
)
with urllib.request.urlopen(post_req, timeout=20) as r:
    posted = json.loads(r.read().decode("utf-8"))
print("POSTED_COMMENT:", posted["id"], posted["html_url"])
