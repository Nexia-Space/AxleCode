<div align="center">
  <img src="axle-desktop/source/apps/desktop/resources/icon.png" alt="Axle" width="96" />
  <h1>Axle</h1>
  <p><strong>An AI engineer that lives on your computer.</strong><br/>
  Chat with it and it reads your code, edits files, runs commands, and shows you every change.</p>

  [![Build Axle Desktop](https://img.shields.io/github/actions/workflow/status/Nexia-Space/AxleCode/build-macos.yml?branch=main&label=build&style=flat-square&logo=githubactions&logoColor=white)](https://github.com/Nexia-Space/AxleCode/actions/workflows/build-macos.yml)
  [![Latest release](https://img.shields.io/github/v/release/Nexia-Space/AxleCode?display_name=tag&sort=semver&style=flat-square&logo=github&label=release)](https://github.com/Nexia-Space/AxleCode/releases/latest)
  [![Downloads](https://img.shields.io/github/downloads/Nexia-Space/AxleCode/total?style=flat-square&logo=github&label=downloads)](https://github.com/Nexia-Space/AxleCode/releases)
  [![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/Nexia-Space/AxleCode/blob/main/axle-desktop/source/LICENSE)
  [![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-111111?style=flat-square)](https://github.com/Nexia-Space/AxleCode/releases/latest)
  [![Stars](https://img.shields.io/github/stars/Nexia-Space/AxleCode?style=flat-square&logo=github&label=stars)](https://github.com/Nexia-Space/AxleCode/stargazers)
</div>

<div align="center">
  <img src="docs/images/app-screenshot.png" alt="Axle desktop app running a coding task" width="100%" />
  <sub>Axle working inside a project, with live edits, tool output, and model choice in one window.</sub>
</div>

## What is Axle?

Axle is a desktop app for Windows, macOS, and Linux that turns a conversation into working code. Point it at a project, describe what you need in plain English, and let it open the right files, make edits, run tests and terminal commands, and show you a diff before anything important changes.

It runs locally on your computer and works with the models you already use. Your files, your terminal, your Git history, and your API keys stay yours.

## Features

<table>
<tr>
<td width="50%" valign="top">

### 🤖 Agentic coding
Reads across files, searches the codebase, edits code, runs commands, and iterates until the task is done.

</td>
<td width="50%" valign="top">

### 🔑 Bring your own models
Connect OpenAI, Anthropic, Google Gemini, OpenRouter, xAI, Mistral, DeepSeek, Groq, Fireworks, Cerebras, Ollama, or any OpenAI-compatible endpoint.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🗺️ Plan first, then act
Use a read-only Plan mode to think through the approach before making changes.

</td>
<td width="50%" valign="top">

### 🛡️ Approvals you control
Choose when Axle may run commands or edit files, with Full access available when you want it.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 📁 Projects and threads
Keep conversations organized by project, saved locally, searchable, and ready to resume.

</td>
<td width="50%" valign="top">

### 🔀 Pull requests and reviews
Browse pull requests, follow diffs, and leave model-assisted reviews without leaving the app.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### ☁️ Cloud jobs and schedules
Hand off long-running work to Axle Cloud, run installs and builds on cloud run machines, and schedule recurring tasks.

</td>
<td width="50%" valign="top">

### 🧩 Plugins and MCP
Extend Axle with plugins and MCP servers to connect tools like GitHub, issues, docs, and more.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 📱 Remote access
Reach your projects from another device over your local network, Tailscale, or mobile.

</td>
<td width="50%" valign="top">

### 🌗 Light and dark themes
A focused workspace that fits your setup.

</td>
</tr>
</table>

## Example prompts

- "Fix the failing checkout test." — runs the test, reads the failure, follows the code, patches it, and re-runs until green.
- "Add a dark mode toggle." — finds the theme files, writes the styles, wires up the toggle, and runs the build.
- "Why is the dashboard slow on first load?" — searches the codebase, follows the data flow, and explains with file references.
- "Rename Customer to Account across the repo." — greps, edits every call site, and typechecks.
- "Summarize what changed on this branch." — reads the Git history and diffs, then writes the summary.

## Install

1. Open the [Releases page](https://github.com/Nexia-Space/AxleCode/releases/latest).
2. Download the build for your system:
   - **Windows:** `Axle-x64.exe`
   - **macOS:** `Axle-arm64.dmg` for Apple silicon or `Axle-x64.dmg` for Intel
   - **Linux:** `Axle-x64.AppImage` or `Axle-amd64.deb`
3. Install and open Axle.
4. Open **Settings → Models**, add a provider key (or connect a local model), and pick a model.
5. Add a project folder and start chatting.

No project is required to start. Add folders whenever you want Axle to work inside a specific codebase.

## Releases

```bash
./scripts/release.sh          # next patch, e.g. 1.2.3 -> 1.2.4
./scripts/release.sh minor    # 1.2.3 -> 1.3.0
./scripts/release.sh major    # 1.2.3 -> 2.0.0
```

The script reads the highest existing tag and increments from it, so the version is never chosen by hand. It refuses to tag a dirty tree, a branch other than `main`, or commits that are not pushed yet. Add `--dry-run` to see the next version without tagging.

Pushing a `v*` tag runs the **Build Axle Desktop** workflow, which builds the Windows, macOS, and Linux installers and publishes them to a GitHub Release. See the [release process](axle-desktop/source/docs/operations/release.md) for maintainer details.

## Documentation

- [Getting started](axle-desktop/source/docs/getting-started/quick-start.md)
- [Configuration](docs/axle-configuration.md)
- [Remote access](axle-desktop/source/docs/user/remote-access.md)
- [Cloud execution](axle-desktop/source/docs/cloud-execution.md)
- [Providers](axle-desktop/source/docs/providers/codex.md)
- [Integrations](axle-desktop/source/docs/integrations/source-control-providers.md)

## License

MIT — see [axle-desktop/source/LICENSE](axle-desktop/source/LICENSE).
