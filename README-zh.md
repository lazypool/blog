# 惰池的博客

<p align="center">
  LazyPool 的个人博客 · 记录代码、论文、工具与生活
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Hexo-8.x-0E83CD?style=flat-square&logo=hexo&logoColor=white" alt="Hexo 8">
  <img src="https://img.shields.io/badge/Theme-Tidepool-4C9AFF?style=flat-square" alt="Tidepool">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-5FA04E?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22">
  <img src="https://img.shields.io/badge/Swup-4-2C4F7C?style=flat-square" alt="Swup 4">
  <img src="https://img.shields.io/badge/KaTeX-0.16-329F5B?style=flat-square" alt="KaTeX">
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen?style=flat-square" alt="PRs Welcome">
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <img src="./docs/preview.png" alt="Tidepool 主题首页预览" width="100%">
</p>

站点基于 [Hexo](https://hexo.io/) 构建，使用自研的 **Tidepool** 主题。整体是低饱和潮池配色、卡片式布局和克制的微交互；旧版 Fluid 主题及相关配置、资源已经移除。

## 主要特性

- **无刷新导航**：Swup 4 局部替换页面内容，切换文章时保留导航和侧栏。
- **专属视觉**：OKLCH 单色相设计系统，内置 `tide / abyss / coral / kelp` 四套配色，支持明暗模式。
- **文章体验**：悬浮歌词式目录、阅读进度、标题锚点、代码复制、图片灯箱、上一篇 / 下一篇。
- **本地搜索**：构建时生成 `search.json`，支持 `Ctrl/⌘ + K` 或 `/` 唤起命令面板。
- **无限滚动**：首页、分类、标签文章列表分批加载，不再分页。
- **数学公式**：KaTeX 渲染，可选 CuteNote 手写体公式字体（`math.font`），适配移动端与带 `\tag` 公式的横向滚动。
- **响应式**：移动端隐藏侧栏、压缩首页信息，保留完整阅读体验。
- **关于页**：展示个人资料、写作分类和 GitHub contribution 热力图。

## 技术栈

- **静态站点**：[Hexo 8](https://hexo.io/)
- **主题**：Tidepool（`themes/tidepool/`）
- **模板**：EJS
- **样式**：原生 CSS + CSS Custom Properties
- **交互**：原生 JavaScript、Swup 4
- **数学**：KaTeX
- **搜索**：本地 JSON 索引 + 客户端搜索
- **字体**：LXGW WenKai、JetBrains Mono、CuteNote（可选公式字体）
- **Node.js**：>= 22

## 快速开始

```bash
git clone https://github.com/lazypool/blog.git
cd blog
npm install
npm run server
```

本地预览默认运行在 <http://localhost:4000/>。

常用命令：

- `npm run server` —— 启动本地开发服务器
- `npm run build` —— 生成静态文件到 `public/`
- `npm run clean` —— 清理生成文件
- `npm run lint` —— EJS、Markdown、公式、站点配置全部检查
- `npm run format` —— Markdown/公式规范化 + Prettier（JSON/YAML）
- `npm run fix` —— 自动修复可安全修复的问题
- `npm run deploy` —— 部署（需先在 `_config.yml` 配置 deploy）

内容质量脚本：

- `post-filters.js`：中文粗体、软换行、公式下划线处理
- `check-math.js`：KaTeX 语法与公式结构检查
- `format-md.js`：段落重排、公式规范化
- `check-site.js`：图片路径、日期目录、标签/分类卫生
- `images.js`：图床状态、同步与下载（`npm test` 覆盖其逻辑）
- `sync-source.js`：同步 `_pages` / `_assets`

提交前运行 `npm run lint` 和 `npm run format`。当前 `npm run lint` 结果为 **0 error / 0 warning**。

部署：

`npm run build` 会把站点生成到 `public/`。如需使用 `hexo deploy`，先在 `_config.yml` 的
`deploy` 字段配置目标仓库或平台；也可以直接把 `public/` 发布到 GitHub Pages、Cloudflare
Pages 等静态托管服务。

## 项目结构

```text
├── source/
│   ├── _assets/         # 共享图片资源，构建时镜像到 source/
│   ├── _pages/          # 独立页面（about / photo）
│   └── _posts/          # 文章
├── themes/
│   └── tidepool/        # 当前主题
│       ├── layout/      # EJS 布局与 partials
│       ├── scripts/     # helper / 搜索索引 / 404 路由
│       └── source/      # CSS、JS、Swup 依赖
├── scripts/             # Hexo 运行时脚本
├── tools/               # 独立 CLI 工具
├── docs/                # README 资源
├── _config.yml          # Hexo 主配置
├── _config.tidepool.yml # Tidepool 主题配置
└── public/              # 构建产物
```

## 主题与配色

主题配置集中在 `_config.tidepool.yml`：

- 导航菜单、作者信息、社交链接
- 首页 Hero、相册数量占位
- 搜索、目录、阅读进度、代码复制、图片灯箱等功能开关
- 公式字体：`math.font`（`katex` 或 `cutenote`）
- 默认配色：`tide`、`abyss`、`coral`、`kelp`

颜色 token 统一在 `themes/tidepool/source/css/tokens.css` 中维护。颜色和视觉修改必须通过
`themes/tidepool/` 完成，不要在项目根目录新增 `css/`、`js/`，也不要往 `source/_assets`
放 CSS/JS。

## 博客图床

文章图片不进入 Git，流程如下：

1. 图片放在文章的资源目录，Markdown 中使用本地相对路径：

   ```markdown
   ![alt](./figure.png)
   ```

2. 用 `npm run server` 预览，使用本地图片，不会上传。
3. 在开发机同步图片：

   ```bash
   npm run images:status   # 查看新增、修改、删除、缺失的图片
   npm run images:sync     # 上传新增和修改过的图片
   ```

   图片对应图床上的 `posts/<year>/<slug>/<file>`。`<slug>` 与本地文章文件夹同名，
   包含 `MM-DD-` 前缀（例如 `10-09-example`）。图床在 `posts/` 旁保存
   `.imgbed-manifest.json`（权限 0600），记录每张已上传图片的大小和 SHA-256。
   同步时只读取这一个文件，对本地图片计算哈希，只上传有变化的图片：未变化的图片不会
   产生任何远程请求，修改过的图片会覆盖远程副本（先传到临时文件名再重命名）。多台机器
   共用同一份清单。上传失败的图片会在清单中标记为内容未知，下次同步会重试。图床上还没有
   清单时，首次同步会扫描远程目录，并把本地图片全部重新上传一次，因为远程内容未知。

   同一时间只允许一个同步修改图床。同步在整个运行期间持有清单旁的 `.imgbed-lock`，
   其他机器持有锁时会立即失败；`status` 和 `--dry-run` 不需要锁。如果同步被强制终止
   而留下锁文件，请到图床上手动删除它。

   选项：`--dry-run` 只报告不修改；`--prune` 同时删除既不在本地、也没有文章引用的远程
   图片（仍被文章引用的图片会被报告为缺失，永远不会被删除）；`--force` 上传范围内全部图片；`--scan`
   用完整的远程目录列表校正清单（在图床上手动改过文件时使用）；`--year` / `--slug` /
   文件路径用于限制范围：

   ```bash
   npm run images:sync -- --prune --dry-run
   npm run images:sync -- source/_posts/2026/10-09-example/figure.png
   ```

   图床上还没有清单时会拒绝 `--prune`：首份清单来自远程目录列表，若本地是不完整的
   克隆，会误删只存在于远程的图片。请先不带 `--prune` 同步一次，检查
   `images:status`，再执行清理。同理，`--scan` 首次发现的远程图片不会在同一次运行中
   被删除。`--scan` 只比较文件大小，因为 SFTP 不提供远程校验和：在图床上手动修改且
   大小不变的图片无法被发现，请用 `--force` 重新上传。

   只有指向文章文件夹内文件的行内 `![alt](file.png)` 和 `<img src="file.png">`
   算作引用；代码块和 HTML 注释中的图片会被忽略，`{% asset_img %}` 标签和引用式图片
   不会被识别。

   新克隆的仓库先用 `npm run images:download` 恢复图片（走公网地址，不需要 SSH；
   `--overwrite` 覆盖已有文件）。每张图片先写入临时文件，完整写入后才重命名到目标
   位置，中断的下载不会留下残缺图片。命令行入口是 `tools/images.js`
   （`npm run images -- --help`）。脚本会输出公网 URL，但 Markdown 里仍保留本地路径；
   构建不会自动上传。
4. 不要把文章图片提交到 Git。`.gitignore` 已忽略文章图片，GitHub 只保留文本和代码。
5. 部署构建时如果没有本地图片，设置图床公开地址并开启重写：

   ```bash
   IMGHOST_ENABLED=true \
   IMGHOST_PUBLIC_BASE_URL=https://lazypool-blog.imgbed.ttsd.online \
   npm run build
   ```

   `hexo generate` 会在 Hexo 解析文章资源之前，把 Markdown 中的相对图片路径重写为
   `posts/<year>/<slug>/<file>`。默认 `IMGHOST_ENABLED=false`，保留本地路径。
6. 开发机凭证放在 `.env.imgbed.host`（已 gitignore），从 `.env.imgbed.example` 复制。
   其中包含主机、SSH 用户、私钥路径、远程根目录和公开基址。不要提交私钥或该文件。

文章封面由 DiceBear 根据标题生成，不属于这套图床流程。

## 致谢

- [Hexo](https://hexo.io/)：静态站点生成
- [Swup](https://swup.js.org/)：无刷新页面导航
- [KaTeX](https://katex.org/)：数学公式渲染
- [CuteNote](https://github.com/EmteeWhy/CuteNote)：可选的手写体数学公式字体
- [LXGW WenKai](https://github.com/lxgw/LxgwWenKai)：正文字体
- [JetBrains Mono](https://www.jetbrains.com/lp/mono/)：代码字体
- [Shields.io](https://shields.io/)：README badges

---

<p align="center">
  <sub>Made with <a href="https://hexo.io/">Hexo</a> · Theme <strong>Tidepool</strong> · 潮起潮落，文字留痕。</sub>
</p>
