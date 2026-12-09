import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema, ListResourcesRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import Ajv from 'ajv'
import { defineTools } from '../src/tools.js'
import { fetchStockDetail } from '../src/detail.js'
import { fetchQuotes } from '../src/quote.js'
import { createStateStore, groupOf, moveStockToGroup, reorderStock, reorderGroup, reorderMark, type MutationResult } from '../src/state.js'

const uri = 'ui://leek-fund/market.html'
const server = new Server({ name: 'leek-fund', version: '0.1.0' }, { capabilities: { tools: {}, resources: {} } })
const store = createStateStore()
const timeoutMs = 8000
const tools = defineTools({ store, timeoutMs })
const ajv = new Ajv({ strict: false })
const validate = new Map(tools.map((tool) => [tool.name, ajv.compile(tool.parameters)]))
const extras = [
  { name: 'stock_state', description: '读取自选、分组和标记', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'stock_ticker_mark', description: '设置平铺条股票', inputSchema: { type: 'object', properties: { code: { type: 'string' }, value: { type: 'boolean' } }, required: ['code', 'value'], additionalProperties: false } },
  { name: 'stock_reorder', description: '调整股票、分组或标记列表的顺序', inputSchema: { type: 'object', properties: { kind: { enum: ['stock', 'group', 'mark'] }, code: { type: 'string' }, id: { type: 'string' }, mark: { enum: ['holding', 'watch', 'focus'] }, targetGroupId: { type: 'string' }, before: { type: 'string' } }, required: ['kind'], additionalProperties: false } },
] as const
const validateExtra = new Map(extras.map((item) => [item.name, ajv.compile(item.inputSchema)]))

const detailSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string' },
    name: { type: 'string' },
    price: { type: 'number' },
    open: { type: 'number' },
    high: { type: 'number' },
    low: { type: 'number' },
    yestclose: { type: 'number' },
    limitUp: { type: 'number' },
    limitDown: { type: 'number' },
    time: { type: 'string' },
    kline5: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          date: { type: 'string' },
          time: { type: 'string' },
          open: { type: 'number' },
          close: { type: 'number' },
          high: { type: 'number' },
          low: { type: 'number' },
          volume: { type: 'number' },
          completed: { type: 'boolean' },
        },
      },
    },
    klineWarmup: { type: 'array', items: { type: 'number' } },
    ma: {
      type: 'object',
      properties: { ma5: { type: ['number', 'null'] }, ma10: { type: ['number', 'null'] }, ma20: { type: ['number', 'null'] }, ma30: { type: ['number', 'null'] }, ma60: { type: ['number', 'null'] } },
    },
    dailyMA: {
      type: 'object',
      properties: { ma5: { type: ['number', 'null'] }, ma10: { type: ['number', 'null'] }, ma20: { type: ['number', 'null'] }, ma30: { type: ['number', 'null'] }, ma60: { type: ['number', 'null'] } },
    },
    circulatingMarketCap: { type: 'number' },
    volumeRatio: { type: 'number' },
    volume: { type: 'number' },
    volumeFromBars: { type: 'boolean' },
    amount: { type: 'number' },
    turnoverRate: { type: 'number' },
    yestHigh: { type: 'number' },
    yestLow: { type: 'number' },
    high60: { type: 'number' },
    low60: { type: 'number' },
    return5: { type: ['number', 'null'] },
    return20: { type: ['number', 'null'] },
  },
}
const detailTool = { name: 'stock_detail', description: '获取单只 A 股的分时详情：5 分钟 K 线（≤48 根，含 date/time/open/close/high/low/volume/completed）、5 分钟均线 MA5-MA60、日线均线、当日面板（量比/换手/成交额/流通市值）、60 日高低区间与近 5/20 日涨跌幅。', inputSchema: { type: 'object', properties: { code: { type: 'string', description: '股票代码，如 sh600000' } }, required: ['code'], additionalProperties: false } }
const validateDetail = ajv.compile(detailTool.inputSchema)

const listable = [
  { name: 'stock_market', title: '行情', description: '打开股票行情工作台', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, _meta: { ui: { resourceUri: uri }, 'openai/ui': { entrypoints: [{ type: 'thread' }] } } },
  ...extras,
  detailTool,
  ...tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters })),
]

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listable }))
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const name = request.params.name
  if (name === 'stock_market') return { content: [{ type: 'text', text: '股票行情工作台' }] }
  const args = request.params.arguments ?? {}
  if (name === 'stock_detail') {
    if (!validateDetail(args)) throw new Error(`Invalid arguments: ${ajv.errorsText(validateDetail.errors)}`)
    const code = String(args.code).toLowerCase().replace(/\$/g, '.')
    const quote = (await fetchQuotes([code], timeoutMs, extra.signal)).get(code)
    const detail = await fetchStockDetail(code, quote, timeoutMs)
    return { content: [{ type: 'text', text: JSON.stringify(detail) }], structuredContent: detail }
  }
  const extraValidator = validateExtra.get(name as typeof extras[number]['name'])
  if (extraValidator) {
    if (!extraValidator(args)) throw new Error(`Invalid arguments: ${ajv.errorsText(extraValidator.errors)}`)
    let value: unknown
    if (name === 'stock_state') value = await store.load()
    else {
      let outcome: MutationResult | undefined
      await store.mutate((state) => {
        if (name === 'stock_ticker_mark') {
          const code = String(args.code).toLowerCase()
          if (!state.stocks.includes(code)) return outcome = { ok: false, error: '股票不在自选列表中', state }
          state.statusBarStockCodes = state.statusBarStockCodes.filter((item) => item !== code)
          if (args.value) state.statusBarStockCodes.push(code)
          return outcome = { ok: true, state }
        }
        if (args.kind === 'stock' && typeof args.code === 'string') {
          if (!args.targetGroupId && groupOf(state, args.code)) {
            const moved = moveStockToGroup(state, args.code)
            if (!moved.ok) return outcome = moved
          }
          return outcome = reorderStock(state, args.code, args.targetGroupId as string | undefined, args.before as string | undefined)
        }
        if (args.kind === 'group' && typeof args.id === 'string') return outcome = reorderGroup(state, args.id, args.before as string | undefined)
        if (args.kind === 'mark' && typeof args.code === 'string' && (args.mark === 'holding' || args.mark === 'watch' || args.mark === 'focus')) return outcome = reorderMark(state, args.mark, args.code, args.before as string | undefined)
        return outcome = { ok: false, error: '缺少排序参数', state }
      })
      value = { ok: outcome!.ok, error: outcome!.error }
    }
    return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
  }
  const tool = tools.find((item) => item.name === name)
  if (!tool) throw new Error('Unknown tool')
  const validator = validate.get(tool.name)!
  if (!validator(args)) throw new Error(`Invalid arguments: ${ajv.errorsText(validator.errors)}`)
  const result = await tool.execute(args as never, { signal: extra.signal } as never)
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
})
server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri, name: '股票行情', mimeType: 'text/html;profile=mcp-app' }] }))
server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
  if (params.uri !== uri) throw new Error('Unknown resource')
  const html = await readFile(fileURLToPath(new URL('../market.html', import.meta.url)), 'utf8')
  return { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: html }] }
})
await server.connect(new StdioServerTransport())
