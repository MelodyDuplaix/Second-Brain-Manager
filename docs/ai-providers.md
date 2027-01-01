# Connecting an AI provider

The plugin works with seven providers. Four are online services that need an API key; three run on your own hardware, on this computer or on another device of your network.

| Provider | Runs | API key | Default address |
| --- | --- | --- | --- |
| [Google Gemini](#google-gemini) | Online | Yes | – |
| [OpenAI](#openai) | Online | Yes | – |
| [OpenRouter](#openrouter) | Online, many models behind one key | Yes | – |
| [Infomaniak AI Services](#infomaniak-ai-services) | Online, hosted in Switzerland | Yes, plus a product ID | – |
| [Unsloth](#unsloth) | Your hardware | Yes, created in Unsloth | `http://localhost:8888` |
| [Ollama](#ollama) | Your hardware | No | `http://localhost:11434` |
| [LM Studio](#lm-studio) | Your hardware | No | `http://localhost:1234` |

**On this page:** [the three steps](#the-three-steps) · [online providers](#online-providers) · [local providers](#local-providers) · [a model on another device](#a-model-on-another-device) · [several computers](#several-computers-at-home) · [changing model](#changing-model) · [when it does not work](#when-it-does-not-work)

## The three steps

Everything is in *Settings → Second Brain Manager → Artificial intelligence*.

1. **Save the key**, if the provider needs one: *Manage API keys…*, pick the provider, paste the key, *Save and link the key*. Keys are kept in Obsidian's secret storage, not in the plugin's settings file.
2. **Choose the provider** in *LLM provider*.
3. **Choose the model** in *Default model*. *Detect via API* asks the provider for its current list. *Enter a custom model…* takes any model name the provider accepts.

Then open the chat and send a short message to check that it answers.

## Online providers

Your request, and the parts of your vault needed to answer it, are sent to the provider. Usage may be billed by the provider, depending on your plan with them.

### Google Gemini

1. Create a key in [Google AI Studio](https://aistudio.google.com/apikey).
2. Save it under **Gemini**, then choose **Gemini** as the provider.

### OpenAI

1. Create a key on the [OpenAI platform](https://platform.openai.com/api-keys). A ChatGPT subscription does not include API usage: the API has its own billing.
2. Save it under **OpenAI**, then choose **OpenAI** as the provider.

### OpenRouter

1. Create a key in your [OpenRouter settings](https://openrouter.ai/settings/keys).
2. Save it under **OpenRouter**, then choose **OpenRouter** as the provider.
3. Model names include their publisher, as in `publisher/model-name`. The list is long: type a few letters in the chat's model window to narrow it down.

### Infomaniak AI Services

1. In the [Infomaniak manager](https://manager.infomaniak.com), open the AI Services product, then create an API token that has access to it.
2. Save the token under **Infomaniak**. The plugin tests it and looks up your **product ID**. If it cannot find it, copy the ID from the manager into the product ID field.
3. Choose **Infomaniak AI Services** as the provider.

## Local providers

The model runs on your hardware, and your notes stay on your computer or your network.

Set the **context length** when you load the model. The assistant sends its instructions, the conversation and the notes it reads, so 16,000 tokens is a comfortable minimum. Then check that *Context window (tokens)* in the plugin is not larger than the length the model was loaded with.

### Unsloth

1. Start Unsloth Studio and load a chat model.
2. In Unsloth, open *Settings → API*, type a name for the key and create it. It starts with `sk-unsloth-` and is shown only once: copy it right away.
3. In the plugin, save it under **Unsloth**, then choose **Unsloth** as the provider.
4. Keep the model **default** to use whichever model is loaded in Unsloth. You can also pick one by name; one that is not loaded may be refused, unless Unsloth is set to switch models by itself.

If you connected a remote model to Unsloth yourself, choosing it sends your request to that remote service.

### Ollama

1. Install [Ollama](https://ollama.com) and download a model, for example `ollama pull qwen3`.
2. Choose **Ollama** as the provider, then *Detect via API* to list the models you downloaded.

### LM Studio

1. In [LM Studio](https://lmstudio.ai), download a model and load it.
2. Open the *Developer* tab, start the server and turn on **Enable CORS** in the server settings. Without it, LM Studio refuses requests coming from Obsidian.
3. Choose **LM Studio** as the provider, then *Detect via API*.

## A model on another device

A model can run on a powerful computer and be used from a laptop or a phone on the same network.

**1. On the device that runs the model**, let the server accept connections from the network:

| Server | What to change |
| --- | --- |
| Unsloth | *Settings → API → Remote & LAN → LAN access → Start*, or start it with `unsloth studio -H 0.0.0.0 -p 8888` |
| Ollama | Set the environment variable `OLLAMA_HOST` to `0.0.0.0`, then restart Ollama |
| LM Studio | Turn on **Serve on Local Network** in the server settings |

Allow the program through the firewall if the system asks, for **private networks** only. Then note the IP address of that device (`ipconfig` on Windows, the network settings on macOS and Linux). It looks like `192.168.1.20`.

**2. In Obsidian**, choose the provider, then type that address:

- in the settings, under *Local server URL*;
- or in the chat: open the model window, pick the provider, and click the address with the pencil.

The IP address is enough: `192.168.1.20` becomes `http://192.168.1.20:8888` for Unsloth, with the usual port of each provider. Add the port if you changed it.

Good to know:

- **Unsloth** needs a key created on the device that runs it, not on this one.
- **On a phone**, `localhost` means the phone itself. If your settings are synced between devices, use the IP address everywhere, the computer running the model included.
- The address of each server is remembered when you switch to another provider.
- Some routers give a device a new IP address from time to time. Reserve one in the router's settings to avoid changing it here.
- Only do this on a network you trust. Ollama and LM Studio answer anyone on the network by default.

## Several computers at home

Two computers can each run their own model, with Unsloth or any other local provider, and you can go from one to the other whenever you like.

1. In the chat, open the model window and pick **Unsloth**.
2. Click *Add another Unsloth*, give it a name ("Living room PC") and its IP address, then *Save*.
3. Add the API key created **on that computer**: *Set up the key* appears under its name, and each server has its own line in *Manage API keys…*.
4. Click the pencil of the first one to give it a name too.

Each computer now has its own button at the top of the model window, with its own models, address and key. The one you used before stays first in *Recent*: open the window and press `Enter` to go back to it. The name of the computer is shown on the button under the chat.

The same can be done in the settings, under *Server name*. A briefing, a review or an AI action uses the computer that is active at that moment.

*Context window (tokens)* applies to every provider. If the two models were loaded with different lengths, enter the smaller one.

## Changing model

In the chat, the briefing and the evening review, the button under the input shows the model in use. Click it, choose a provider, then a model. The change applies to the next messages.

An [AI action](../GUIDE.md#ai-actions-on-notes) can have its own model, for example a small local one for spell-checking.

## When it does not work

| What you see | What to check |
| --- | --- |
| The key is missing or refused | Save it again under the right provider. For Unsloth, it must come from the Unsloth that answers at that address |
| The local server is not responding | It is started, the address and the port are right, and the firewall lets it through. Opening the address in a browser on the same device is a quick test |
| It works on the computer, not on the phone | The address is an IP and not `localhost`, and both devices are on the same Wi-Fi (not a guest network) |
| Ollama answers *403* | Set `OLLAMA_ORIGINS` to `app://obsidian.md,capacitor://localhost,http://localhost` and restart Ollama |
| LM Studio is running but cannot be reached | **Enable CORS** is on |
| The answer stops in the middle | Raise *Maximum answer length*, or load the model with a longer context |
| The first answer is slow | A local model first reads the instructions and your notes. Fewer attached notes and a smaller model both help |
