# seppia-proxy（中文）

**English: [README.md](README.md)**

[seppia](https://github.com/sfumato-ai/seppia) AI 引擎的前置代理。

**它解决什么问题：** seppia 引擎没有卸载模型的接口——唯一的办法是把进程杀掉。当你的工作流（比如 ComfyUI 的 LLM 节点）需要先把显存让给图像生成、之后再继续用 seppia 时，这个代理把「卸载」和「恢复」两步都接管了：

- 你（或你的工作流）发一个 `POST /models/unload`，代理就停掉 seppia，显存一秒之内还回来。
- 下一次请求到来时，代理自动重新启动 seppia 并返回结果。卸载之后的第一次请求会多等几秒。
- 其余一切——聊天、流式输出、图片——原样通过，不做任何改动。
- 引擎被杀掉、崩溃或还没拉起时，`GET /v1/models` 会用 `serveArgs` 里的 `--model-id` / `--ctx` / `--vision` 拼出模型条目来应答，客户端照样能列出这个模型；只有卸载后的宽限期内才回空列表（那是卸载确认信号）。

## 你需要什么

- **Node.js 18 或更新** —— 去 [nodejs.org](https://nodejs.org) 免费下载。这是除了 seppia 之外唯一要装的东西。
- **seppia** —— 到 [seppia 的 release 页面](https://github.com/sfumato-ai/seppia/releases) 下载，按它的说明装好。
- **一个模型文件** —— seppia 能跑的都行（`.gguf` 等）。

## 安装——三步

1. **装好 seppia**、下载好模型（看 seppia 自己的 README）。
2. **把 `seppia-proxy.example.json` 复制一份改名为 `seppia-proxy.json`**，用任意文本编辑器打开，填入你的 seppia 程序位置和模型文件位置（对照下表）。
3. **启动代理**：
   - Windows：双击 `seppia-proxy-start.bat`。
   - 通用方式：在终端里运行 `node src/seppia-proxy.mjs --config seppia-proxy.json`。

然后让你的软件连 `http://127.0.0.1:8080/v1` —— 与直接连接 seppia 完全相同。

## 目录里有什么

```text
seppia-proxy/
├── seppia-proxy-start.bat     启动器（控制台窗口 = 实时日志）
├── seppia-proxy.json          你的配置
├── seppia-proxy.example.json  配置模板
├── README.md / README_CN.md   文档
├── src/
│   └── seppia-proxy.mjs       代理本体
└── logs/                      运行后自动生成（proxy.log）
```

## 配置文件说明

所有能改的东西都在 `seppia-proxy.json` 里，脚本本身不藏任何设置。

| 配置项 | 默认值 | 大白话解释 |
|---|---|---|
| `listenPort` | `8080` | 你的软件连的端口。8080 被占了就换一个。 |
| `listenHost` | `0.0.0.0` | 谁能连：`127.0.0.1` = 只有本机；`0.0.0.0` = 局域网里其他设备也能连。 |
| `backendPort` | `18080` | seppia 在背后用的内部端口。不冲突就别动。 |
| `unloadedGraceMs` | `0` | 卸载后的冷却时间：这段时间内请求直接回 `503`，不触发重启。0 = 下一个请求立即重新拉起引擎。只有想刻意留一段静默期时才调大。 |
| `healthTimeoutMs` | `120000` | 等 seppia 启动完成的最长时间（毫秒）。 |
| `seppiaExe` | — | seppia 程序文件放在哪，写全路径。Windows 例子：`C:\\seppia\\bin\\seppia.exe`；Linux 例子：`/home/你/seppia/seppia`。 |
| `apiKey` | `""` | 可选的密码。如果你启动 seppia 时设了密码、而有些软件不带密码，就填这里。 |
| `serveArgs` | — | 启动 seppia 时递给它的那串参数——加载哪个模型、加速怎么开等等。照着下面例子改就行。 |
| `logFile` | `logs/proxy.log` | 控制台内容同时写入哪里。相对项目文件夹。 |
| `quietPaths` | `["/health","/v1/stats","/v1/models"]` | 不写进日志的路径（网页 UI 和存活检查每秒都会轮询它们）。其余路径的错误仍会记录。 |

### 例子：Qwen4 模型 + DFlash2 加速

```json
"serveArgs": [
  "serve", "models/Qwen4-35B-A3B-UD-IQ4_XS.gguf",
  "--host", "127.0.0.1", "--port", "{port}",
  "--model-id", "qwen4-35b-a3b",
  "--drafter", "dflash2",
  "--drafter-path", "models/DFlash2",
  "--draft-tokens", "6",
  "--quant", "kv=seal2",
  "--embed-host",
  "--ctx", "524288"
]
```

要知道的几件事：

- `{port}` 是占位符——代理会自动填成 `backendPort`，别删。
- `--drafter-path` 必须指向一个装着 `config.json` 和 `model.safetensors` 的文件夹——比如 [RadixArk/Qwen4-35B-A3B-Dflash2](https://huggingface.co/RadixArk/Qwen4-35B-A3B-Dflash2) 的下载内容。`.gguf` 形式的草稿文件（给 llama.cpp 用的）不行。
- `--model-id` 是服务对外报告的模型名，可自定义。
- 不确定的参数可以省略——完整选项见 seppia 的 README。

## 常见问题

- **ComfyUI 的 LLM 节点**：凡是自动探测服务器、用 `POST /models/unload` 卸载的节点，都不用改——把地址指向代理即可。
- **自己已经在跑 seppia？** 先停掉再开代理——两个都要抢同一个端口。
- **卸载之后的第一次请求较慢**：seppia 需要重新加载模型。软件超时放弃的话，配置一次重试即可。

## 许可

MIT。seppia、模型、草稿文件各自保留原有的许可。
