# DEPLOY.md —— ResearchGap v2 部署指引（三件套：GitHub + Render + Neon + Pages）

> 面向不熟悉部署的同学，按顺序做完每一步即可。全程免费层。
> 整体架构：前端静态页面托管在 **GitHub Pages**；后端 API 托管在 **Render 免费层**；数据库用 **Neon 免费 PostgreSQL**。

## 0. 需要提前准备的账号（全部免费）

| 账号 | 用途 | 注册地址 |
| --- | --- | --- |
| GitHub | 存代码 + 托管前端 + 保活定时任务 | github.com |
| Render | 托管 Node 后端 | render.com（可直接用 GitHub 登录） |
| Neon | 免费 PostgreSQL 数据库 | neon.tech（可直接用 GitHub 登录） |

## 1. 创建 GitHub 仓库并推送代码

1. 登录 GitHub → 右上角 `+` → **New repository** → 填名字（如 `researchgap`）→ 选 **Private** → Create。
2. 在本地项目目录执行（把 `<你的用户名>/<仓库名>` 换成自己的）：
   ```bash
   git init
   git add .
   git commit -m "ResearchGap v2：服务端化第一批交付"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/<仓库名>.git
   git push -u origin main
   ```

## 2. Neon 建库（约 3 分钟）

1. 登录 neon.tech → 控制台会自动创建一个默认 **Project**（没有就点 New Project）。
2. 在项目首页找到 **Connection string**，选 **Pooled connection**（免费层务必选带 `-pooler` 的连接串），形如：
   ```
   postgresql://用户名:密码@ep-xxxx-pooler.区域.aws.neon.tech/neondb?sslmode=require
   ```
3. **完整复制这串**（稍后填入 Render）。表结构不用手动建：服务端首次启动会自动建表。

## 3. Render 连接后端

1. 登录 render.com → **New +** → **Web Service** → 选择你在第 1 步的 GitHub 仓库（首次需授权）。
2. 按下表填写（若仓库有 render.yaml，点 Blueprint 创建可自动带出大部分配置）：

   | 配置项 | 值 |
   | --- | --- |
   | Runtime | Node |
   | Root Directory | `server` |
   | Build Command | `npm install` |
   | Start Command | `node index.js` |
   | Health Check Path | `/api/health` |
   | Instance Type | Free |

3. 在 **Environment** 页添加三个环境变量（密钥绝不写进代码/配置文件）：
   - `DATABASE_URL` = 第 2 步复制的 Neon 连接串
   - `MASTER_KEY` = 一个高熵随机串（自己编一段 32 位以上字母数字即可，**保存好，换掉它会使已存的用户 Key 无法解密**）
   - `CORS_ORIGIN` = 你的前端地址，如 `https://<你的用户名>.github.io`（多个用英文逗号分隔）
4. 点 **Create Web Service**，等构建完成。日志出现 `ResearchGap server listening on :xxxx` 即成功。
5. 浏览器访问 `https://<你的服务名>.onrender.com/api/health`，看到 `{"ok":true,"mock":false}` 即通过。

## 4. GitHub Pages 设置（前端）

1. 把前端静态页（index.html / 07-MVP.html 服务端化改造版）放入仓库根目录（或 `docs/` 目录）。
2. 仓库 → **Settings** → **Pages** → Source 选 `Deploy from a branch` → 选 `main` 分支 `/ (root)`（用 docs 目录就选 `/docs`）→ Save。
3. 等 1–2 分钟，地址为 `https://<你的用户名>.github.io/<仓库名>/`。
4. 回到 Render，把 `CORS_ORIGIN` 更新为这个地址（未配置时默认已放行 `*.github.io`，显式配置更稳）。

## 5. 验收自检清单

- [ ] `/api/health` 返回 ok
- [ ] 注册/登录后能创建项目、导入题录、上传 PDF
- [ ] 配置页保存 Key 后「测试连接」成功
- [ ] 启动分析后**关闭浏览器**，数分钟后重开能看到进度继续推进（核心验收 F1）
- [ ] 数据库中查不到 Key 明文：`SELECT key_enc FROM api_keys;` 只有乱码密文

## 6. 保活 ping（免费层 15 分钟无流量会休眠）

在仓库新建文件 `.github/workflows/keep-alive.yml`：

```yaml
name: keep-alive
# 每 10 分钟 ping 一次后端，防止 Render 免费实例休眠
on:
  schedule:
    - cron: "*/10 * * * *"
  workflow_dispatch:          # 允许手动触发
jobs:
  ping:
    runs-on: ubuntu-latest
    steps:
      - name: Ping health endpoint
        run: |
          curl -fsS -m 30 "https://<你的服务名>.onrender.com/api/health" \
            && echo "ping ok" || echo "ping failed"
```

把 `<你的服务名>` 换成 Render 服务名后提交推送即可。注意：GitHub 免费版对默认分支的 schedule 生效可能有几分钟到一小时的延迟，属正常现象。

## 7. 本地开发（可选）

```bash
cd server
npm install
# .env 文件（不要提交到仓库）：
# DATABASE_URL=postgresql://localhost:5432/researchgap
# MASTER_KEY=本地测试用随机串
# MOCK=1              # 可选：开启内置剧本，跑通全管线不消耗真实 token
npm start
```

## 8. 已知限制（免费层）

1. Render 免费实例休眠时，**正在运行的分析任务会被中断并标记失败**（可重新发起）；保活 ping 可显著降低概率。
2. Neon 免费层连接数有限，服务端已把连接池上限设为 5；并发 20 用户压测（NF1）需在付费层复验。
3. 免费额度计次（每自然月 5 次）、邮箱验证码注册、30 天硬删定时任务均属后续批次。
