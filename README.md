# JLPT 新闻阅读服务（`jlpt-news`）

从 `jlpt-web` 独立抽离的 Safari 日语新闻阅读服务，专注在日语新闻网页（Yahoo! ニュース、47NEWS / 47リポーターズ、朝日新闻含会员版 `digital.asahi.com` 及「窓」等连载）上提供形态素分词、音调标注、点词查释义、长按拖选放大镜、句子级 AI 流式解析与多轮追问。

## 功能特性

- **Safari Userscripts 油猴接入**：通过 `/api/news/loader.user.js` 一次安装加载器，每次打开文章页自动在线加载最新主脚本 `/api/news/client.js`。
- **高精度形态素分词与音调**：后端基于 `fugashi` + `unidic-lite`（UniDic 词典）切句分词，输出平假名读音、词典原形、词性与音调数字（如 `せいりょく[1]`）。
- **AI 查词与句子精读**：支持 CodeBuddy OpenAI 兼容网关，带 30 天 SQLite 释义缓存、思考强度切换与可续传 SSE 任务队列（避免反向代理短超时中断流式回答）。
- **适配移动端与多主题**：支持 iPhone / iPad Safari 手势（点击查词、双击选整句、长按拖选片段 + 放大镜 + 拖离取消）及跟随页面 / 浅色 / 深色主题切换。

## 目录结构

- `server/`：Python HTTP 服务（会话登录、新闻分词、LLM 网关流式代理、可续传 SSE 任务板、油猴加载器生成）。
- `news-client/`：注入新闻页面的前端脚本源码（`esbuild` 打包为单文件 IIFE）。
- `web/`：服务登录页与安装/状态首页。
- `scripts/`：构建脚本、加载器生成、服务器配置、真站巡检脚本。
- `deploy/`：Caddyfile、systemd unit 与 Linux 安装脚本。
- `tests/`：Python 服务端单测、客户端单测、Playwright 浏览器测试与真实模型测试。

## 本地构建与测试

需要 Node.js 22–24 与 Python 3.12+（完整分词单测需安装 `requirements.txt`）。

```bash
npm install
npm run build
npm run test:client
npm run test:server
```

安装分词依赖（Linux / 虚拟环境）：

```bash
pip install -r requirements.txt
```

浏览器端到端测试（需要安装 Playwright 及 WebKit）：

```bash
npm install --no-save playwright
npx playwright install webkit
npm run test:browser
```

生成离线加载器文件（放入 Safari Userscripts 目录）：

```bash
python scripts/make_news_loader.py --config /srv/jlpt-news/state/config.json
```

## 服务器部署（Ubuntu 24.04）

将仓库放到 `/srv/jlpt-news/app` 后执行：

```bash
cd /srv/jlpt-news/app
bash deploy/install.sh https://你的HTTPS域名
```

服务密码保存在 `/srv/jlpt-news/state/website-password`，配置文件保存在 `/srv/jlpt-news/state/config.json`。
可通过 `scripts/configure_server.py` 配置 `--codebuddy-base-url` / `--codebuddy-api-key`（或 `JLPT_CODEBUDDY_API_KEY`），以及背词 PWA 联动参数 `--vocab-base-url` / `--vocab-passcode`（或 `JLPT_VOCAB_PASSCODE`）。
