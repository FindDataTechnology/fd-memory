# Plugin Development Guide

如何给永忆写一个自定义 `MemoryPlugin`。

## 1. 插件类型（闭集）

七类，缺一不可被预设引用：

`storage` · `retrieval` · `distillation` · `handoff` · `feed` · `visibility` · `domainSchema`

## 2. 最小接口

```typescript
import type { MemoryPlugin, PluginConfig, HealthStatus } from "@finddatatechnology/yongyi/dist/plugins.js";

export class MyRetrievalPlugin implements MemoryPlugin {
  readonly name = "retrieval:my-custom";   // 必须是 `<type>:<name>`
  readonly version = "1.0.0";
  readonly type = "retrieval" as const;

  private config: PluginConfig | null = null;

  async initialize(config: PluginConfig): Promise<void> {
    this.config = config;                   // 幂等：重复调用不得报错、不得泄漏
  }

  async shutdown(): Promise<void> {
    this.config = null;                     // 释放连接/句柄
  }

  async healthCheck(): Promise<HealthStatus> {
    // 失败返回 {healthy:false, details}，不要抛错
    return {healthy: this.config !== null};
  }
}
```

## 3. 注册与挂载

内置插件通过 `createBuiltinPluginRegistry()` 注册；外部插件在启动装配处调用：

```typescript
import { PluginRegistry } from "@finddatatechnology/yongyi/dist/plugins.js";
const registry = new PluginRegistry();
registry.register(new MyRetrievalPlugin());
```

预设通过 id 引用插件（如 `retrieval:my-custom`）；`PresetRuntime.activate()` 会按预设初始化七个插件，任一 `healthCheck` 失败则整次装配失败（已初始化的插件会被 shutdown 回滚）。

## 4. 契约纪律

- **initialize 幂等**，**shutdown 后可再次 initialize**（热切换依赖这一点）。
- **healthCheck 只读**：不得修改状态、不得写盘。
- 插件不得绕过 `PluginConfig.rootKey` 去开别的 root — 隔离靠构造，不靠自觉。
- 读面插件（retrieval）必须诚实上报预算裁剪：`truncated:true` 时给出 `remaining`。

## 5. 测试

```bash
cd fd-memory
npx tsc -p tsconfig.json
node --test dist/test/<your-plugin>.test.js
```

参考实现与测试：`src/plugins/storage.ts`、`src/plugins/retrieval.ts`、`src/test/storage-plugin.test.ts`。

## 6. 发布

1. `npm version patch|minor|major`
2. `npm run build`
3. 在 `src/plugins/presets.ts` 的内置别名表登记（若随包发布），或由宿主注册。
