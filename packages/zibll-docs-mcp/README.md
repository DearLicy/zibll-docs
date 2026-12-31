# zibll-docs-mcp

子比主题开发文档的本地只读 MCP 服务器。网站页面由静态 Fumadocs 承载；MCP 是独立 npm 包，不提供在线 MCP、登录、数据库或 AI 对话接口。

## 使用

```bash
npx -y zibll-docs-mcp
```

包发布前由仓库的 `prepack` 脚本从 `content/docs` 生成随包携带的文档数据。直接在源码仓库测试时运行：

```bash
npm run mcp:prepare
node packages/zibll-docs-mcp/bin/zibll-docs-mcp.mjs
```

Codex 配置：

```toml
[mcp_servers.zibll-docs]
command = "npx"
args = ["-y", "zibll-docs-mcp"]
```

## 工具

- `list_docs`
- `read_doc`
- `search_docs`
- `read_docs_bundle`
- `doc_outline`
- `find_code_examples`
- `list_source_files`
- `read_source_file`
- `search_source`：在挂载的源码中按文本或正则搜索并返回文件与行号。
- `analyze_plugin`：提取插件入口、插件头、Hook、Ajax、主题依赖、设置项、数据库和安全信号。
- `validate_plugin`：按照子比主题插件制作指南输出规范问题和证据位置，默认返回紧凑结果，可用 `include_analysis` 请求完整分析。
- `plugin_context`：把插件分析、规范问题和相关文档摘要组合成 Agent 的开发上下文。
- `rea_handoff`：为本机 REA 生成压缩包、PHAR、WASM、原生库和应用包的只读分析交接清单。

最后七个工具只有在本地存在 `主题插件子主题` 目录，或显式传入 `--source-dir /path/to/source` 时才会读取源码。建议把包含 `zibll` 主题和 `子比主题插件合集` 的共同父目录挂载给 MCP，这样 Agent 能同时核对主题实现和插件样本。源码读取限制为只读、单文件不超过 256 KiB，并自动跳过 `.git`、`node_modules`、缓存和常见凭据文件。

`validate_plugin` 是静态检查器，结果中的 warning 和 error 都需要结合实际业务确认。它不能替代 WordPress 运行时、PHP 静态分析、插件冲突测试或 REA 对二进制/应用包的证据分析。

REA 由本机独立 MCP 提供。先调用 `rea_handoff` 获取交接清单，再用其中的 `absolutePath` 调用 REA `open_binary`，随后使用 `inspect_artifact`、`binary_overview` 或对应的 REA 只读工具。MCP 负责 WordPress/PHP/子比规范，REA 负责压缩包、PHAR、WASM、原生库和应用包。

MCP 进程由客户端按需启动，未使用时不会占用网站服务器内存。

## 发布

维护者修改 package version 后创建 `mcp-v<version>` 标签。GitHub Actions 会运行静态文档生成和协议检查，再使用仓库的 `NPM_TOKEN` 发布公开包。包元数据中的仓库、问题反馈和文档主页均指向 `DearLicy/zibll-docs`。
