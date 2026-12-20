# cf-docker-worker

基于 [dannyge/cf-docker-worker](https://github.com/dannyge/cf-docker-worker)（Apache-2.0）的私有 Docker Hub 镜像源，部署在 Cloudflare Workers，GitHub Actions 自动部署。

只代理 Docker Hub（`registry-mirrors` 免改名拉取）。GHCR / GCR / quay 等不在范围内：它们的镜像层不在国内可直连的 CDN 上，Worker 只代理元数据解决不了层下载。

## 与上游的差异（已修正）

1. **未设置 `SECRET_TOKEN` 时全部 404**。上游默认开放，等于公开代理，容易被盗刷、触发 Cloudflare 滥用处置。
2. **镜像层 307 直连 CloudFront**（`redirect: 'manual'`）。上游用 `redirect: 'follow'`，所有层字节都经 Worker 转发，慢且吃额度，与其 README 声称的“直连 CDN”不符。
3. **鉴权 realm 指回本 Worker**，Docker Hub 只读凭据注入才会真正执行、避免匿名 429。上游 realm 直指 `auth.docker.io`，注入代码永远跑不到。
4. 只允许 GET/HEAD、只代理 `/v2/`、token 只发 `repository:*:pull` scope。

## 部署（GitHub Actions）

在仓库 **Settings → Secrets and variables → Actions** 添加：

| Secret | 说明 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API 令牌，模板选 **Edit Cloudflare Workers**（绑自定义域名时账号/区域资源选对应域名） |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账号 ID |
| `SECRET_TOKEN` | 镜像源私有密钥，自己生成：`openssl rand -hex 24` |
| `DOCKERHUB_USER` / `DOCKERHUB_TOKEN` | 可选，Docker Hub 只读 PAT，防匿名拉取 429 |

然后到 **Actions → Deploy Docker Proxy Worker → Run workflow** 手动跑一次；之后每次 push 到 `main` 自动测试、部署并同步 Worker 密钥。Fork 仓库默认禁用 Actions，第一次需在 Actions 页点 **I understand my workflows, enable them**。

绑定自定义域名（推荐，`workers.dev` 在国内常被 DNS 污染）：把 `wrangler.toml` 里 `routes` 改成你的域名并取消注释后 push；或在 Cloudflare Dashboard → Workers → `cf-docker-worker` → Settings → Domains & Routes → Add Custom Domain 手动绑定 `docker.<你的域名>`（域名需已托管在同一 Cloudflare 账号）。

本地部署也可以：`npm install && npx wrangler deploy`，再用 `npx wrangler secret put SECRET_TOKEN` 设置密钥。

## 客户端配置

`/etc/docker/daemon.json`（Docker Desktop / OrbStack 在设置里填 Registry mirrors）：

```json
{
  "registry-mirrors": ["https://docker.<你的域名>/v2/<SECRET_TOKEN>/"]
}
```

重启 Docker 后验证：

```bash
docker pull hello-world
docker pull nginx:alpine
```

注意：`registry-mirrors` 只对 Docker Hub 生效；拉 GHCR 等镜像仍需代理或改名走其它加速。分流规则里把 `+.cloudfront.docker.com` 设为 DIRECT，避免层下载走代理流量。

## 测试

```bash
npm test
```
