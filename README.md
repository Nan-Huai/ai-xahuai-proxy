# ai.xahuai.icu 反向代理

把 `ai.xahuai.icu` 的所有请求转发到 InstaBox 机器 nanhuai 上跑的 Local Dream 生图网页（7860 端口）。打开 `ai.xahuai.icu` 就能直接生图，不用记 `https://7860-….instabox.tech` 那串长地址，也不用带 token 参数。

## 为什么不是直接 CNAME 到 InstaBox

2026-11-30 已实测死掉：InstaBox 网关证书是 `*.instabox.tech`，对不上自定义域名，跳过证书也回 404 route not found。所以必须经过 Vercel 中转（和 `stats.xahuai.icu` 同一个路子）。

## 工作原理

- `vercel.json` 把所有路径 rewrite 到 `api/proxy.js`，原始路径放在 `__p` 查询参数里。
- `api/proxy.js`（Node Serverless Function，无依赖）把请求原样转发到上游，并在服务端拼上 InstaBox 私有端口的 token。**token 只存在 Vercel 环境变量 `INSTA_TOKEN` 里，仓库里没有任何密钥。**
- 生图是异步的：`POST /generate` 立刻返回 job_id，前端每 5 秒轮询 `GET /job/<id>`，100 多秒的生成跑在 InstaBox 上，不在 Vercel 函数里跑。所以函数超时不是问题——`maxDuration` 设 60 秒（vercel.json），Hobby 新项目 Fluid Compute 上限是 300 秒、旧的非 Fluid 上限是 60 秒，取 60 秒两者都兼容。唯一可能慢的是 InstaBox 机器休眠后首次唤醒（几秒到几十秒），超时会返回 502，刷新重试即可。

代理的路径（上游 Flask 应用原样提供）：

| 路径 | 用途 |
|---|---|
| `/` | 生图主页 |
| `/health` | 健康检查 |
| `/history` | 历史列表 |
| `/outputs/<图片>` | 生成的图片 |
| `POST /generate` | 提交生成（立刻返回 job_id） |
| `GET /job/<id>` | 轮询生成进度 |
| `/admin`、`/admin/login`、`/admin/save`、`/admin/logout` | 拦截词管理页（有密码，cookie 经代理透传） |

## 上线步骤（Vercel + DNS）

### 1. 在 Vercel 建项目

1. 打开 Vercel 控制台，`Add New → Project`，选 GitHub 仓库 `Nan-Huai/ai-xahuai-proxy`，团队选 `xahuai`。
2. Framework Preset 选 `Other`，不需要 Build Command（没有构建步骤），不需要 Output Directory。
3. 先不要点 Deploy。

### 2. 设置环境变量（关键）

在项目 `Settings → Environment Variables` 里加两个（都选 Production + Preview + Development，或者至少 Production）：

| 变量名 | 值 |
|---|---|
| `INSTA_TOKEN` | InstaBox 7860 私有端口的当前 token（见下文“token 怎么拿”） |
| `UPSTREAM_BASE_URL` | `https://7860-agq7tpf5tpitw2i2cthhyg4asm.instabox.tech`（不带结尾斜杠、不带 `?_token=`） |

`INSTA_TOKEN` 只填 token 本身（以 `ibp_` 开头的那串），不要填整个 URL。

### 3. 加域名

项目 `Settings → Domains` 里加 `ai.xahuai.icu`。Vercel 会给出一条 CNAME 记录值（形如 `cname.vercel-dns.com` 之类，以页面显示的为准）。

### 4. 阿里云 DNS

到阿里云域名 `xahuai.icu` 的解析里加一条：

| 类型 | 主机记录 | 记录值 |
|---|---|---|
| CNAME | `ai` | 上一步 Vercel 给的记录值 |

等 DNS 生效（一般几分钟到半小时），打开 `https://ai.xahuai.icu` 应该直接看到生图页。

### 5. 验证

- `https://ai.xahuai.icu/health` 应返回 `{"ok": true, ...}`。
- 首页能打开、历史能加载；点一次生成，状态栏应显示“生成中，已用 X 秒…”，约 2 分钟出图。
- 如果首页报 `代理未配置：Vercel 里缺少 INSTA_TOKEN 环境变量`，说明第 2 步没设好，设好后要重新 Deploy。
- 如果报 `上游服务暂时连不上`，一般是 nanhuai 机器休眠了，等十几秒再刷新；机器单次运行最长 120–480 分钟，到期后要在 InstaBox 里 resume 机器并跑 `bash /data/home/sd-web/start.sh`。

## token 怎么拿（重要）

- 2026-12-09 聊天里发过的那串 token **已经失效**（2026-12-10 实测网关回 403 `This link's token is not valid`），不要再用。
- InstaBox 的 API 也不返回 token（`GET /v1/machines/<id>/ports` 只给网关地址，不给 token；重新发布同端口也是幂等的，不产生新 token）。
- **唯一的办法是去 InstaBox 控制台看**：打开 `https://dashboard.instabox.sh` → Machines → `nanhuai` → Ports，找到 7860（名字 `sd-web`，private）那条，复制它的私有链接，把里面 `?_token=` 后面的值贴到 Vercel 的 `INSTA_TOKEN` 里。
- token 如果以后又失效（疑似机器休眠/恢复后会轮换，未完全确认），就按上面再去控制台复制一次新的，更新 Vercel 环境变量后重新 Deploy。

## 备选方案（不推荐，先别用）

把 InstaBox 7860 端口从 private 改成 public：代理就不需要 token 了，但任何人拿到 `ai.xahuai.icu` 就能无限制生图、占满那台 8GB 机器的 CPU。先保持 private + token，真的嫌麻烦再考虑。

## 限制

- nanhuai 是 InstaBox 免费机：30 分钟没人用自动暂停，首次访问要等唤醒；单次运行有最长时限，到期需手动恢复。
- 生图是纯 CPU，一张 512×512 / 20 步约 105 秒；不要同时提交多个生成，应用内有锁，会排队。
- Vercel Hobby 套餐：函数单次请求 60 秒上限（本项目够用，见上文）、请求体 4.5MB 上限（本项目提交的只是表单，远小于这个数）。
- 拦截词：`/admin` 管理页能改，但未成年相关的 10 个词（child、kid、teen、schoolgirl、loli、shota、minor、未成年、萝莉、正太）是服务器端锁死的，删了保存时也会自动补回来。
