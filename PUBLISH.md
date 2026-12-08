# 怎么让别人装上这个插件

四条路，从「最快」到「最有曝光」。**A 已经在本机实测通过**，B/C/D 是发布渠道，命令都给出去了。

先说结论：这个插件是 **零依赖** 的 DSH bundle，打包后 20 KB / 10 个文件，别人只要有 DSH 0.2.1+ 就能装，不需要 Node 工具链、不需要联网 npm、不需要重新编译。

---

## A. 直接发压缩包（最快，零账号）

你自己打一个 npm 包：

```bash
cd dsh-conversation-history
npm pack --cache .npm-cache --pack-destination ../dist
# → ../dist/dsh-conversation-history-0.2.0.tgz  （20 KB）
```

对方拿到 tgz 后，两种装法任选：

```bash
# 命令行（profile 名换成对方的：desktop / web / …）
dsh plugin --profile desktop add file:/绝对/路径/dsh-conversation-history-0.2.0.tgz
```

或者打开 DeepSeek Harness → 插件面板 → 安装 → 选这个 tgz。

**实测记录**：用插件管理器从 tgz 安装后，`node_modules/dsh-conversation-history` 是一份真实目录（不是软链），`history_list / history_search / history_read` 三个工具全部正常注册。所以这条路是通的。

> ✅ 已发布：`package.json` 已填真实仓库 `dRcLoD/dsh-conversation-history`，无需再改占位符。

## B. 发布到 npm（一次发布，全世界一条命令）

包名 `dsh-conversation-history` 目前在 npm 上**没被占用**（registry 返回 404），可以直接用。

```bash
npm login                      # 一次
npm publish --access public    # 发布 0.2.0
```

对方的安装就是一行：

```bash
dsh plugin --profile desktop add dsh-conversation-history
```

更新也简单：`npm version patch && npm publish`。DSH 插件管理器能检测到新版本并一键更新（npm 来源的更新是按 `dist-tags.latest` 比对的）。

想省事也可以用作用域包（`@你的名字/dsh-conversation-history`），但作用域要先在 npm 建 org，非必须。

## C. 放 GitHub（不占 npm，也能被别人 `add`）

```bash
cd dsh-conversation-history
git init && git add -A && git commit -m "dsh-conversation-history 0.2.0"
git remote add origin https://github.com/<你>/dsh-conversation-history.git
git push -u origin main
```

对方：

```bash
dsh plugin --profile desktop add github:<你>/dsh-conversation-history
```

再打个 tag + GitHub Release 把 A 里的 tgz 挂上去，别人也能走「下载 → 装压缩包」。

## D. 进 dshmarket 插件市场（一键安装，曝光最大）

dshmarket 只允许安装**精选列表里的来源**，所以想出现在市场里必须进目录仓库：

- 目录仓库：<https://github.com/awesome-dsh-plugin/awesome-dsh-plugin>（**不是** dshmarket 仓库本身）
- 提 PR：在仓库根目录新增一个 `<owner>__<repo>.yml`（例：`hj178250__dsh-exam-gen.yml`），CI 校验合并后，站点 <https://awesome-dsh-plugin.com> 和 dshmarket 市场通常一天内自动收录。

条目字段（照 dshmarket 的 `RegistryPlugin` 定义）：

```yaml
name: dsh-conversation-history
owner: <你的 GitHub 名>
url: https://github.com/<你>/dsh-conversation-history
category: [productivity]        # 一个或多个分类 id
description:
  en: Let the model browse, search and read previous conversations.
  zh: 让模型在当前对话里翻看之前的对话。
npm: dsh-conversation-history   # 走 B 发布后填
tarball: null                   # 或放 tgz 的直链
install: npm:dsh-conversation-history   # 或 github:<你>/<repo> / file: / https tgz
added: 2026-12-07
```

市场会做静态扫描，把插件碰到的能力写进条目的 `capabilities`（`fs-read`、`network`、`shell`…）——本插件只读会话索引、不联网、不写文件，扫描结果会很干净，这是加分项。

另外 DSH 自身也支持「插件 → 发现 → 索引源」加一个 format-1 的 `index.json`，如果你想跳过 PR、自建一个索引源也可以，但那样只有主动添加索引的人才看得到。

---

## 发给别人之前，逐条对一遍

- [ ] `private` 字段已删（`npm publish` 会拒绝 private 包）
- [ ] `author` / `repository` / `homepage` / `bugs` 换成你自己的
- [ ] `files` 白名单完整（`index.js`、`cordis.patch.yml`、`locale/`、`icon.svg`、`README.md`、`LICENSE`）——漏了 `cordis.patch.yml` 对方装了也挂不上
- [ ] **不要** 加任何 `@deepseek-ai/*` 依赖或 peer：profile 里的插件解析不到它们（本插件靠运行时 `dshRequire()` 锚定 DSH 安装位置，所以零依赖）
- [ ] `locale/en.json` + `locale/zh.json` 都在包里（插件面板的标题/描述来自这里）
- [ ] 版本号按语义来：改行为 → minor，修 bug → patch，DSH 的 `sessionQuery` 接口变了 → major
- [ ] 自己先在一个干净 profile 里装一遍 tgz 验证（命令见 A）

## 两个已经踩过的坑

1. **不要对 `link:` / `file:` 目录安装的插件执行 `remove_bundle`。** 本机实测：卸载时 pnpm 把**源目录里的文件一起清空了**（2026-12-07，靠 `node_modules` 里的安装副本才恢复）。要停用就先 `enabled: false`，或者卸载前先备份/先打 tgz。
2. **包里别留 tgz 和 `node_modules`。** `npm pack` 会把它们一起打进去；靠 `files` 白名单挡住，并且把 tgz 输出到包目录之外（比如 `../dist`）。

## 拿到 tgz 后自检

```bash
tar -tzf dsh-conversation-history-0.2.0.tgz     # 应该是 package/ 下 10 个文件
tar -xOzf dsh-conversation-history-0.2.0.tgz package/package.json | grep -E '"name"|"version"|"private"'
```

装好之后，在 DSH 里新开一个对话问一句「我上次都聊过什么？」——模型应该会调 `history_list`。