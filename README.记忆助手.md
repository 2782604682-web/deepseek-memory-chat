# 小兰的 DeepSeek 记忆助手

在官方 `deepseek-ai/chat-demo`（v0.1.4, `cdf9617c`）源码上做增量改造。**没有重写，没有换框架**：前端设计、请求管道、消息渲染、设置面板结构全部沿用官方实现，新能力都以新增模块的方式挂进去。

## 一句话概览

原来的 demo 是「每次把全部历史原样重发」的一次性请求；现在多了四件事：

1. **上下文预算 + 摘要压缩** —— 长对话不再拖慢首字，也不会悄悄截断；
2. **长期记忆库 + 世界书** —— 模型能真的「记住你」，而且每条记忆你都能看见、改掉；
3. **Agent 工具循环** —— 模型可以分步执行、调用工具，每一步都在回复里可见；
4. **账号与云同步 + PWA** —— 手机和电脑登录同一个账号，对话/记忆互通，可添加到主屏幕。

## 目录导览（新增部分）

```
src/services/chat/
  contextBudget.ts      估算 token、按预算裁历史（原文不删）
  compaction.ts         生成 checkpoint 摘要的提示词与转录
  compactionStore.ts    摘要的本地存储
  contextPipeline.ts    管道：压缩投影 → 预算 → 记忆/世界书注入 → 最终 system + messages
  memory.ts             记忆文件的路径规范化、关键词匹配、渲染
  memoryStore.ts        记忆 CRUD + 云端推送
  worldBook.ts          世界书条目匹配（关键词 / 常驻 / 扫描深度 / 预算）
  worldStore.ts         世界书 CRUD + 云端推送
  tools.ts              10 个客户端工具的 JSON Schema 与执行体
  agent.ts              客户端 tool_use 循环
src/services/cloud/
  client.ts             云客户端单例（endpoint / publishableKey 随代码发布，不含密钥）
  auth.ts               手机号/邮箱 OTP + 微信 / WorkBuddy 登录 + 登录态订阅
  crypto.ts             API Key 端侧 AES-GCM 加密（密钥由登录身份派生）
  sync.ts               会话/记忆/世界书/摘要的双向同步（revision 乐观锁）
  bootstrap.ts          启动装配：本地加载 → 恢复登录 → 全量同步
src/components/settings/
  MemoryPanel.tsx       记忆文件编辑器 + 世界书编辑器
  ContextPanel.tsx      预算与压缩参数、立即压缩、查看/清除摘要
  AgentPanel.tsx        开关、允许的工具、最大步数
  AccountPanel.tsx      登录、验证码、第三方登录、同步状态、API Key 加密同步
public/                 manifest / service worker / 图标（由 scripts/gen-icons.mjs 生成）
```

## 关键设计取舍

**为什么不做向量 RAG。** 纯前端做 embedding 只有两条路：调外部 embedding 接口（额外费用 + 对话内容出境）或跑 wasm 模型（手机端首屏几百毫秒起，内存吃不消）。关键词世界书 + 显式记忆文件能覆盖绝大多数「你记得我说过」的场景，而且**可审计**——用户能直接看到注入了哪一条，删掉就真的不注入了。

**为什么原文不删。** 压缩只新增 checkpoint，`Session.messages` 一个字节都不动。请求时用摘要替代被覆盖的区间，界面上仍可展开原文。这样「压缩」永远不会造成数据丢失，用户随时能反悔。

**为什么记忆是 Markdown 文件而不是数据库行。** 可以直接读、直接改、直接导出；模型写入时用 `memory_str_replace` 做定点修改而不是整篇覆盖，减少误改。

## 开发与构建

```bash
npm install
npm run dev      # http://localhost:8090
npm run build    # 产物在 dist/
node scripts/gen-icons.mjs   # 重新生成 PWA 图标
```

## 已知边界

- 云同步的服务端表用 `owner_id + RLS` 做隔离，前端从不传 `owner_id`；**换账号不会串数据，但同一账号在两台设备同时改同一条记忆时按 revision 后者胜**。
- API Key 在浏览器端加密后上传，服务端只见密文；但加密强度取决于登录身份派生，**登录态丢失后无法解密，只能重新填 Key**。
- 离线只保证「打开界面 + 看历史 + 写记忆」；发消息必然要联网。
- Agent 模式默认开启，工具调用会在回复里逐条显示；如果觉得吵，设置里可以关掉或只留少数几个工具。
