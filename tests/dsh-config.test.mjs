/** 校验 cordis.patch.yml 里 QuchenAI 写入的 provider 段是否符合官方 schema。 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const APP_DIR = process.env.DSH_APP_DIR || 'D:\\DEEPSEEK\\resources\\app\\dsh'
const piAiUrl = pathToFileURL(join(APP_DIR, 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js')).href

const yamlModule = await import(pathToFileURL(join(APP_DIR, 'node_modules', 'yaml', 'dist', 'index.js')).href)
const YAML = yamlModule.default ?? yamlModule
const file = join(homedir(), '.dsh', 'profiles', (process.argv[2] || 'desktop'), 'cordis.patch.yml')
const doc = YAML.parse(readFileSync(file, 'utf8'))

const pi = doc.find((e) => e?.id === 'llm-pi-ai')
if (!pi) { console.log('FAIL: 没有 llm-pi-ai 条目'); process.exit(1) }

const mod = await import(piAiUrl)
const parsedRaw = mod.Config(pi.config)
const parsed = { providers: typeof parsedRaw.providers?.get === 'function' ? parsedRaw.providers.get() : parsedRaw.providers }
console.log('YAML 解析 OK，顶层条目', doc.length)
console.log('schema 校验 OK')
console.log('quchenai.api      =', parsed.providers.quchenai.api)
console.log('quchenai.baseURL  =', parsed.providers.quchenai.baseURL)
console.log('quchenai.apiKeyEnv=', parsed.providers.quchenai.apiKeyEnv)
console.log('quchenai.models   =', parsed.providers.quchenai.models.length)
console.log('gateway 段保留    =', !!parsed.providers.gateway, parsed.providers.gateway?.models?.length ?? 0, 'models')

const bad = parsed.providers.quchenai.models.filter((m) => !m.id || !m.name)
console.log(bad.length ? `FAIL: ${bad.length} 个模型缺字段` : '模型条目字段完整')
process.exit(bad.length ? 1 : 0)
