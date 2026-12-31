/**
 * 工具注册表（对齐 Python 端 modules/tools/registry.py）。
 */
export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
  executor?: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler?: (...args: any[]) => unknown
  ack?: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prepare?: (args: Record<string, any>, userText: string) => unknown
  needsUserText?: boolean
  feedback?: boolean
}

export class ToolRegistry {
  private readonly specs = new Map<string, ToolSpec>()

  register(spec: ToolSpec): void {
    if (this.specs.has(spec.name)) {
      throw new Error(`工具重名：${spec.name} 已注册，不能重复注册`)
    }
    this.specs.set(spec.name, spec)
  }

  get(name: string): ToolSpec | null {
    return this.specs.get(name) ?? null
  }

  all(): ToolSpec[] {
    return Array.from(this.specs.values())
  }

  toOpenAiTools(): Array<Record<string, unknown>> {
    return this.all().map((spec) => ({
      type: 'function',
      function: {
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters
      }
    }))
  }
}
