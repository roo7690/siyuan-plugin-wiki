# 思源笔记维基

将思源笔记变成维基。

用于创建和浏览命名文档版本的思源笔记插件，并区分所有版本共享的属性与当前版本独有的属性。

插件将版本信息保存在思源文档的原生属性中。

## 功能

* 页面不会被自动版本化。首次版本化时，需要为当前版本和要创建的新版本命名。
* 删除已版本化的页面时，会询问要删除哪些版本，其余版本保持分组。
* 用于显示数据库的页面不会出现在文件树中，也不能被版本化。
* 顶部栏中的 **Version** 按钮打开当前文档的版本列表；打开其他版本不会关闭已有页签。
* 创建版本时，用户输入名称，插件基于当前活动文档创建一个独立的思源文档。新文档复制当前内容和版本独有属性；共享属性仍由整个版本组共同使用。
* 每个版本都可以有自己的名称，每个文档组同时只有一个活动版本。文件树只显示当前正在编辑的版本，但多个版本仍可同时打开。文档旁的下标小图标表示它属于一个版本组；悬停提示会显示该组中其他版本的名称。
* **Version** 菜单中的 **Version attributes** 会打开插件属性编辑器，用于修改共享属性和当前文档独有的属性。两组数据以 JSON 形式保存在思源文档属性中，属性值必须是字符串。

每个版本都是独立的思源文档，并通过稳定的组标识关联。插件不会删除思源原生历史记录，创建新版本也不会替换源文档。文件树过滤和版本图标由插件修改思源界面实现。

## 开发

需要 Node.js 24+ 和 pnpm。

```sh
pnpm install
pnpm dev
pnpm test
pnpm build
```

生产构建会在 `dist/` 中生成插件文件和 `package.zip`。

## PDF 页面与 LaTeX 服务

PDF（LaTeX）页面需要一个 TeX Live 编译服务。它**随插件提供**，是一个独立的 docker-compose 文件 `wiki-latex.yml`（包含镜像构建与服务代码，无需仓库或镜像仓库）。服务由**思源内核**通过 `/api/network/forwardProxy` 调用，只需思源可达，无需暴露到公网。

获取文件：**设置 → 集市 → 插件 → Wiki → ⚙ → 安装 LaTeX 服务 → 下载 docker-compose**，或从 `<工作空间>/data/plugins/siyuan-plugin-wiki/wiki-latex.yml` 复制到 Docker 主机。

**思源运行在 Docker 中：**

```sh
docker inspect <思源容器> --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'
export LATEX_TOKEN=$(openssl rand -hex 24); echo "$LATEX_TOKEN"
SIYUAN_NETWORK=<网络名> docker compose -f wiki-latex.yml up -d --build
docker exec <思源容器> wget -qO- http://latex:8080/health
```

在插件设置中填写服务地址 `http://latex:8080` 和令牌，然后点击“测试”。完整 TeX Live 镜像约 5 GB，可在命令前加 `TEXLIVE_TAG=latest-medium` 使用更小的镜像。

**思源为桌面版：** 在 `wiki-latex.yml` 中删除两个 `networks` 部分并取消 `ports` 的注释，运行 `docker compose -f wiki-latex.yml up -d --build`，服务地址填写 `http://127.0.0.1:8090`。
