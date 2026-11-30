/**
 * 插件安装：把 dsh-quchenai 以 junction 链接进 DSH profile，并登记到 bundles。
 * 不调用包管理器，避免离线/镜像问题；纯文件级操作 + 备份。
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { paths } from './core.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

function expand(p) { return p.replace(/^~(?=$|[\\/])/, homedir()) }

export function resolveProfile(profile = 'desktop') {
  const dsh = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? resolve(expand(process.env.DSH_HOME)) : join(homedir(), '.dsh')
  return join(dsh, 'profiles', profile)
}

function backupFile(file) {
  if (!existsSync(file)) return null
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = join(paths.backup, `${file.split(/[\\/]/).pop()}.${stamp}.bak`)
  try { copyFileSync(file, target); return target } catch { return null }
}

/** 仓库内插件目录：与本包同级的 dsh-quchenai。 */
export function pluginSourceDir() {
  return resolve(join(HERE, '..', '..', 'dsh-quchenai'))
}

/**
 * 安装/更新插件链接。
 * @returns 结果清单（links、package.json 变更、是否需要重启）
 */
export function installPlugin({ profile = 'desktop', source } = {}) {
  const profileDir = resolveProfile(profile)
  if (!existsSync(profileDir)) throw new Error(`profile 目录不存在：${profileDir}`)
  const src = source ? resolve(expand(source)) : pluginSourceDir()
  if (!existsSync(join(src, 'index.js'))) throw new Error(`插件源码不完整（缺 index.js）：${src}`)
  const modulesDir = join(profileDir, 'node_modules')
  if (!existsSync(modulesDir)) mkdirSync(modulesDir, { recursive: true })
  const linkPath = join(modulesDir, 'dsh-quchenai')

  let linkAction = 'created'
  if (existsSync(linkPath) || isDangling(linkPath)) {
    try {
      const st = lstatSync(linkPath)
      if (st.isSymbolicLink()) { unlinkSync(linkPath); linkAction = 'relinked' }
      else { rmSync(linkPath, { recursive: true, force: true }); linkAction = 'replaced' }
    } catch { try { rmSync(linkPath, { recursive: true, force: true }) } catch { /* 忽略 */ } }
  }
  symlinkSync(src, linkPath, 'junction')

  const pkgFile = join(profileDir, 'package.json')
  const pkgBackup = backupFile(pkgFile)
  const pkg = existsSync(pkgFile) ? JSON.parse(readFileSync(pkgFile, 'utf8')) : { name: 'dsh-profile', private: true }
  pkg.dependencies = { ...(pkg.dependencies ?? {}), 'dsh-quchenai': `link:${src.replace(/\\/g, '/')}` }
  pkg.dsh = pkg.dsh ?? {}
  pkg.dsh.profile = pkg.dsh.profile ?? {}
  const bundles = pkg.dsh.profile.bundles ?? []
  if (!bundles.includes('dsh-quchenai')) bundles.push('dsh-quchenai')
  pkg.dsh.profile.bundles = bundles
  writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

  return {
    ok: true,
    profile: profileDir,
    link: linkPath,
    linkAction,
    source: src,
    packageBackup: pkgBackup,
    bundles,
    restartRequired: true,
  }
}

function isDangling(linkPath) {
  try { lstatSync(linkPath); return true } catch { return false }
}
