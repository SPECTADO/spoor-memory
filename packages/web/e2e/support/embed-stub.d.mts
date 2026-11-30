// Types of embed-stub.mjs for the TypeScript specs.
export declare const STUB_MODELS: Record<string, number>
export declare function stubVector(text: string, dims: number): number[]
export declare function startEmbedStub(opts?: { port?: number; host?: string }): Promise<{
  url: string
  port: number
  requests: { model: string; inputs: number }[]
  close: () => Promise<void>
}>
