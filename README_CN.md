# picgo-plugin-notion-migrator

[English](./README.md)

把存放在 Notion 里的图片搬到你在 [PicGo](https://picgo.app) 里配置的图床，释放 Notion 的文件存储空间。

Notion 免费版每个工作区最多存 512 MB 上传文件。用链接嵌入的图片不占空间，按 [Notion 帮助文档](https://www.notion.com/help/file-storage-limits-in-notion) 的说法，被替换掉的文件和只留在版本历史里的文件也不算。插件会找出文件存放在 Notion 的图片块，逐张下载，通过 PicGo 上传，再把同一个块改成新链接。块的 id、位置、说明文字和评论都不变，指向这个块的链接照常可用。

## 要求

- PicGo 3.0.0 及以上，或 PicGo-Core 3.0.0 及以上，Node.js 20.19 及以上。
- 一个在 PicGo 里能正常上传的图床。你的上传器、压缩或水印插件、重命名和链接改写规则都照常生效。
- 一个对要迁移的页面有读取和更新权限的 Notion 令牌。

## 获取 Notion 令牌

- 个人访问令牌（推荐）：在 [Personal access tokens](https://www.notion.so/developers/tokens) 新建，勾选 Notion API 能力，选好工作区和有效期，创建后复制令牌（只显示一次）。它以你的身份访问，能看到你能看到的所有页面，不需要额外分享。
- 内部连接：在 [开发者后台](https://app.notion.com/developers/connections) 新建连接，认证方式选 API token，在 Configuration 里复制令牌并确认有读取和更新内容的能力。然后在 Content access 里选择页面，或在页面右上角 ••• → Connections → Add connection 里把页面分享给它。需要工作区所有者权限。

## 配置

GUI：插件设置 → notion-migrator → 配置插件。CLI：`picgo set plugin notion-migrator` 会逐项询问，[`picgo notion config set`](#不经交互配置) 不需要交互。

| 字段 | 说明 |
| --- | --- |
| Notion 令牌 | 上面拿到的令牌。CLI 下也可以用环境变量 `NOTION_TOKEN`，优先于配置。 |
| 页面 | 可选。页面或数据库的链接或 id，用逗号、空格或换行分隔，会连同下面的所有内容一起扫描。留空表示 Notion 搜索能返回的所有页面。 |
| 包含 | 可选，匹配文件名的正则表达式，只迁移匹配的图片。 |
| 排除 | 可选，匹配文件名的正则表达式，跳过匹配的图片。 |

### 不经交互配置

适合脚本和 AI 智能体，交互式提问在这些环境里会卡住。

不想在命令里输入令牌时，先用任意编辑器把它写进一个文件，比如 `~/.picgo/notion.env`：

```bash
NOTION_TOKEN=ntn_xxx
```

然后保存令牌和其他配置：

```bash
picgo notion config set --token-file ~/.picgo/notion.env
picgo notion config set --pages "<链接或id>, <链接或id>" --exclude "\.gif$"
picgo notion config set --include ""   # 传空值清空这一项

picgo notion config            # 查看配置，令牌只显示末 4 位
picgo notion config --json     # 输出一个 JSON 对象
picgo notion config --check    # 向 Notion 发一个请求检查令牌
```

`config set` 的选项：`--token-file <路径>`、`--token-stdin`、`--token <令牌>`、`--pages <列表>`、`--include <正则>`、`--exclude <正则>`。只保存传入的项，存放位置和交互式配置、GUI 相同。校验规则和插件运行时一样，有一项不合法就什么都不保存，并以退出码 1 结束。

`--token-file` 支持带 `NOTION_TOKEN=` 这一行的 dotenv 格式文件（可以有空行、`#` 注释、`export ` 前缀和引号），也支持只写了令牌本身的文件；开头的 `~` 表示用户主目录。`--token-stdin` 读取管道传入的全部内容，比如 macOS 上的 `pbpaste | picgo notion config set --token-stdin`，在终端里直接运行时改为隐藏输入。设置令牌请用这两种方式、交互式配置或 GUI，不要用 `--token <令牌>`，它会把令牌留在 shell 历史和进程列表里。每次只能用一种令牌选项。环境变量里设置了 `NOTION_TOKEN` 时它优先于保存的令牌，`config set` 会给出提醒。

`config` 显示令牌末 4 位（如 `ntn_…ab12`）和来源、页面 id、包含和排除规则。`--check` 调用 `GET /v1/users/me`，显示集成和工作区名称，或者错误原因（比如令牌无效时的 401）；检查失败或没有令牌时退出码为 1。

## 使用

```bash
picgo notion scan                      # 只读，列出存放在 Notion 的图片
picgo notion scan --page <链接或id> --size
picgo notion scan --scan-mode blocks   # 改用逐块读取
picgo notion migrate --dry-run         # 演练，不做任何改动
picgo notion migrate --limit 5         # 先迁几张看看
picgo notion migrate                   # 全部迁移，开始前会确认
```

GUI 菜单里有「扫描」「全部迁移」「迁移一个页面」「停止」。进度每 10% 通知一次。如果 PicGo 设置里开着「上传前重命名」，插件会先提醒，因为每张图都会弹一次重命名窗口。

## 扫描方式

`scan` 和 `migrate` 都支持 `--scan-mode <markdown|blocks>`：

- `markdown`（默认）：每个页面只发一个请求 `GET /v1/pages/{id}/markdown`，嵌套的块都在里面，每张存放在 Notion 的图片链接里带着它的块 id。超过约 20,000 个块的页面会被截断，缺的部分按 id 补读，每部分一个请求。某个页面被 Notion 拒绝（400 或 403）时，这个页面改为逐块读取；连续三次被拒且一次都没成功，剩下的扫描全部改用 `blocks`。
- `blocks`：逐层调用 `GET /v1/blocks/{id}/children`，每个页面和每个有子块的块（折叠块、分栏、标注……）各一个请求，每 100 个子块再加一个。

两种方式找到的图片相同。模板按钮这类 Markdown 显示不了的块，两种方式都会用块接口去读。

## 请求数

| 步骤 | 请求数 |
| --- | --- |
| 每个配置的页面 | 1，读取标题 |
| 每个页面，`markdown` | 1，超过约 20,000 个块时每个截断部分再加 1 |
| 每个页面，`blocks` | 每个有子块的块 1，每 100 个子块再加 1 |
| 每个数据库 | 1，每 100 行再加 1 |
| 没配置页面时的搜索 | 每 100 条结果 1 |
| 每张迁移的图片 | 2：先读块，再更新 |
| `scan --size` | 每张图 1，发往 Notion 文件存储，不算 API 请求 |

报告里的页面标题来自扫描时已经拿到的数据：搜索结果、数据库行和子页面链接。迁移时更新前重新读一次块，是为了拿到新的下载链接，并确认它还是同一张存放在 Notion 的图片，扫描之后被替换或删除的图片会跟随或跳过，不会被覆盖。所有请求共用一个约每秒 2.5 次的限速器，低于 Notion 每分钟 180 次的限制。

## 续跑

中断后重新运行同一条命令即可续跑：已完成的块会跳过，已上传但还没改 Notion 的块只补做更新，不会重复上传。日志和报告在 PicGo 配置目录下的 `notion-migrator/`。

## 隐私

Notion 里的文件是私有的，只能通过会过期的签名链接访问。大多数图床返回的是公开链接，任何拿到链接的人都能打开。迁移前确认这些图片可以公开，或者使用支持私有访问的图床；敏感页面可以用「排除」或 `--page` 避开。

## 限制

- 目前只迁移图片块。文件、PDF、视频、音频块，页面封面和图标，以及数据库文件属性还不支持。
- 不配置页面时依赖 Notion 搜索，搜索不保证返回全部页面；缺了就把父页面加到「页面」里。
- Notion API 列出的外链图片格式是 bmp、gif、heic、jpeg、jpg、png、svg、tif、tiff。WebP 等未列出的格式会迁移但在报告里给出警告；AVIF 会跳过。
- 外链超过 2000 个字符会被 Notion 拒绝，记为失败。
- 上传的文件名是 `<块 id>.<扩展名>`，避免重名；重命名插件和 PicGo 自己的重命名设置仍然生效。

更多细节见 [English README](./README.md)。
