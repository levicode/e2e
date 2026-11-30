---
"@e2e-dev/web": patch
---

更新配套的原生引擎，修复 Chromium 中 Dedicated Worker 的网络初始化与清理。页面路由继续处理 Worker 请求，清理按会话实际启用的网络能力执行。
