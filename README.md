# seppia-proxy

**中文：[README_CN.md](README_CN.md)**

A proxy that sits in front of the [seppia](https://github.com/sfumato-ai/seppia) AI engine.

**What it does:** the seppia engine has no unload option — the only way is to kill the process. When your workflow (for example a ComfyUI LLM node) needs to free the GPU for image generation first and keep using seppia afterwards, this proxy takes over both sides:

- When you (or your workflow) send `POST /models/unload`, the proxy stops seppia and the video memory is free again in under a second.
- On the next request, the proxy restarts seppia automatically and forwards the response. The first request after an unload simply takes a few seconds longer.
- Everything else — chat, streaming, images — passes through unchanged.
- While the engine is down (killed, crashed or not yet started), `GET /v1/models` answers with the model entry derived from `--model-id` / `--ctx` / `--vision` in `serveArgs`, so clients can keep listing the model. Inside the unload grace window it still returns an empty list — that is the unload-confirmation signal.

## What you need

- **Node.js 18 or newer** — free download from [nodejs.org](https://nodejs.org). This is the only extra program you install.
- **seppia** — grab a release from the [seppia releases page](https://github.com/sfumato-ai/seppia/releases) and follow its install instructions.
- **A model file** — any model seppia can run (`.gguf` files and more).

## Setup — three steps

1. **Install seppia** and download a model, as described in seppia's own README.
2. **Copy `seppia-proxy.example.json` to `seppia-proxy.json`** and open the new file in any text editor. Fill in where your seppia program and your model file live (see the table below).
3. **Start the proxy**:
   - Windows: double-click `seppia-proxy-start.bat`.
   - Anywhere: run `node src/seppia-proxy.mjs --config seppia-proxy.json` in a terminal.

Then point your app at `http://127.0.0.1:8080/v1` — exactly as if it were talking to seppia directly.

## What is where

```text
seppia-proxy/
├── seppia-proxy-start.bat     launcher (visible console = live log)
├── seppia-proxy.json          your settings
├── seppia-proxy.example.json  template
├── README.md / README_CN.md   documentation
├── src/
│   └── seppia-proxy.mjs       the proxy
└── logs/                      created at runtime (proxy.log)
```

## The configuration file

Everything you can change lives in `seppia-proxy.json`. The script itself has no settings baked in.

| Setting | Default | What it means, in plain terms |
|---|---|---|
| `listenPort` | `8080` | The port your apps connect to. Change it if 8080 is already taken. |
| `listenHost` | `0.0.0.0` | Who may connect: `127.0.0.1` = only this PC; `0.0.0.0` = other devices on your network too. |
| `backendPort` | `18080` | The internal port seppia uses behind the scenes. Leave it alone unless it clashes with something. |
| `unloadedGraceMs` | `0` | Cool-down after an unload during which requests are refused (`503`) instead of restarting the engine. 0 = the next request restarts it immediately. Raise it only if you want a deliberate pause. |
| `healthTimeoutMs` | `120000` | How long to wait for seppia to finish starting up, in milliseconds. |
| `seppiaExe` | — | Where the seppia program file is, written out in full. Windows example: `C:\\seppia\\bin\\seppia.exe`. Linux example: `/home/you/seppia/seppia`. |
| `apiKey` | `""` | Optional password. Fill it in if you started seppia with a password and some of your apps don't send one. |
| `serveArgs` | — | The list of options handed to seppia when it starts — which model to load, speed-up settings, and so on. Edit this to match your setup; see the example below. |
| `logFile` | `logs/proxy.log` | Where the console output is also saved. Relative to the project folder. |
| `quietPaths` | `["/health","/v1/stats","/v1/models"]` | Request paths that are never written to the log (they are polled every second by the web UI and health checks). Errors on every other path are still logged. |

### Example: a Qwen4 model with the DFlash2 speed-up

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

Good to know:

- `{port}` is a placeholder — the proxy fills it with `backendPort` automatically. Don't delete it.
- `--drafter-path` must point at a folder containing `config.json` and `model.safetensors` — for example the [RadixArk/Qwen4-35B-A3B-Dflash2](https://huggingface.co/RadixArk/Qwen4-35B-A3B-Dflash2) download. Draft files in `.gguf` form (made for llama.cpp) will not work.
- `--model-id` is the model name the service reports. Set it to whatever name you prefer.
- Unsure about an option? Omit it — seppia's README documents every option.

## Common questions

- **ComfyUI LLM nodes**: nodes that auto-detect the server and unload it via `POST /models/unload` work with no changes at all — just point them at the proxy's address.
- **Already running seppia yourself?** Stop it before starting the proxy — both want the same port.
- **The first request after an unload is slower**: seppia is reloading the model. If your app times out, configure a single retry.

## License

MIT. seppia, the models, and the draft files you use keep their own licenses.
