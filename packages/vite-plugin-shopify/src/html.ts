import fs from 'node:fs'
import path from 'node:path'
import { AddressInfo } from 'node:net'
import { Manifest, Plugin, ResolvedConfig, normalizePath, ManifestChunk } from 'vite'
import createDebugger from 'debug'
import startTunnel from '@shopify/plugin-cloudflare/hooks/tunnel'
import { renderInfo, isTTY } from '@shopify/cli-kit/node/ui'

import { CSS_EXTENSIONS_REGEX, KNOWN_CSS_EXTENSIONS, hotReloadScriptId, hotReloadScriptUrl } from './constants'
import type { Options, DevServerUrl, FrontendURLResult } from './types'
import type { TunnelClient } from '@shopify/cli-kit/node/plugins/tunnel'

const debug = createDebugger('vite-plugin-shopify:html')

// Plugin for generating vite-tag liquid theme snippet with entry points for JS and CSS assets
export default function shopifyHTML (options: Required<Options>): Plugin {
  let config: ResolvedConfig
  let viteDevServerUrl: DevServerUrl
  let tunnelClient: TunnelClient | undefined
  let tunnelUrl: string | undefined

  const viteTagSnippetPath = path.resolve(options.themeRoot, `snippets/${options.snippetFile}`)
  const viteTagSnippetName = options.snippetFile.replace(/\.[^.]+$/, '')
  const viteTagSnippetPrefix = (config: ResolvedConfig): string =>
    viteTagDisclaimer + viteTagEntryPath(config.resolve.alias, options.entrypointsDir, viteTagSnippetName)

  return {
    name: 'vite-plugin-shopify-html',
    enforce: 'post',
    configResolved (resolvedConfig) {
      // Store reference to resolved config
      config = resolvedConfig
    },
    transform (code) {
      if (config.command === 'serve') {
        return code.replace(/__shopify_vite_placeholder__/g, tunnelUrl ?? viteDevServerUrl)
      }
    },
    configureServer ({ config, middlewares, httpServer }) {
      const { frontendUrl, frontendPort, usingLocalhost } = generateFrontendURL(options)

      httpServer?.once('listening', () => {
        const address = httpServer?.address()

        const isAddressInfo = (x: string | AddressInfo | null | undefined): x is AddressInfo => typeof x === 'object'

        if (isAddressInfo(address)) {
          viteDevServerUrl = resolveDevServerUrl(address, config)
          const reactPlugin = config.plugins.find(plugin =>
            plugin.name === 'vite:react-babel' || plugin.name === 'vite:react-refresh'
          )

          debug({ address, viteDevServerUrl, frontendUrl, frontendPort, usingLocalhost })

          setTimeout(() => {
            void (async (): Promise<void> => {
              if (options.tunnel === false) {
                return
              }

              if (frontendUrl !== '') {
                tunnelUrl = frontendUrl
                if (isTTY()) renderInfo({ body: `${viteDevServerUrl} is tunneled to ${tunnelUrl}` })
                return
              }

              const hook = await startTunnel({
                config: null,
                provider: 'cloudflare',
                port: address.port
              })
              tunnelClient = hook.valueOrAbort()
              tunnelUrl = await pollTunnelUrl(tunnelClient)
              if (isTTY()) renderInfo({ body: `${viteDevServerUrl} is tunneled to ${tunnelUrl}` })
              const viteTagSnippetContent = viteTagSnippetPrefix(config) + viteTagSnippetDev(
                tunnelUrl, options.entrypointsDir, reactPlugin, options.themeHotReload
              )

              // Write vite-tag with a Cloudflare Tunnel URL
              fs.writeFileSync(viteTagSnippetPath, viteTagSnippetContent)
            })()
          }, 100)

          const viteTagSnippetContent = viteTagSnippetPrefix(config) + viteTagSnippetDev(
            frontendUrl !== ''
              ? frontendUrl
              : viteDevServerUrl, options.entrypointsDir, reactPlugin, options.themeHotReload
          )

          // Write vite-tag snippet for development server
          fs.writeFileSync(viteTagSnippetPath, viteTagSnippetContent)
        }
      })

      httpServer?.on('close', () => {
        tunnelClient?.stopTunnel()
      })

      // Serve the dev-server-index.html page
      return () => middlewares.use((req, res, next) => {
        if (req.url === '/index.html') {
          res.statusCode = 404

          res.end(
            fs.readFileSync(path.join(__dirname, 'dev-server-index.html')).toString()
          )
        }

        next()
      })
    },
    closeBundle () {
      if (config.command === 'serve') {
        return
      }

      const manifestOption = config.build?.manifest
      const manifestFilePath = path.resolve(
        options.themeRoot,
        `assets/${typeof manifestOption === 'string' ? manifestOption : '.vite/manifest.json'}`
      )

      if (!fs.existsSync(manifestFilePath)) {
        return
      }

      const assetTags: string[] = []
      const manifest = JSON.parse(
        fs.readFileSync(manifestFilePath, 'utf8')
      ) as Manifest

      Object.keys(manifest).forEach((src) => {
        const { file, isEntry } = manifest[src]
        const ext = path.extname(src)

        // Generate tags for JS and CSS entry points
        if (isEntry === true) {
          const entryName = normalizePath(path.relative(options.entrypointsDir, src))
          const entryPaths = [`/${src}`, entryName]
          const tagsForEntry = []

          if (ext.match(CSS_EXTENSIONS_REGEX) !== null) {
            // Render style tag for CSS entry
            tagsForEntry.push(stylesheetTag(file, options.versionNumbers))
          } else {
            // Render script tag for JS entry
            tagsForEntry.push(scriptTag(file, options.versionNumbers))
            // Render preload tags for JS imports
            tagsForEntry.push(...getPreloadLinksForChunk(manifest[src]))
            // Render style tags for the entry and its imports
            tagsForEntry.push(...getCssTagsForChunk(manifest[src]))
          }

          assetTags.push(viteEntryTag(entryPaths, tagsForEntry.join('\n  '), assetTags.length === 0))
        }

        // Generate entry tag for bundled "style.css" file when cssCodeSplit is false
        if (src === 'style.css' && !config.build.cssCodeSplit) {
          assetTags.push(viteEntryTag([src], stylesheetTag(file, options.versionNumbers), false))
        }
      })

      const viteTagSnippetContent = viteTagSnippetPrefix(config) + assetTags.join('\n') + '\n{% endif %}\n'

      // Write vite-tag snippet for production build
      fs.writeFileSync(viteTagSnippetPath, viteTagSnippetContent)

      function getPreloadLinksForChunk (
        chunk: ManifestChunk,
        seen = new Set<string>([chunk.file])
      ): string[] {
        if (config.build.modulePreload === false) {
          return []
        }

        const tags: string[] = []

        for (const importFilename of chunk.imports ?? []) {
          const importedChunk = manifest[importFilename]

          if (importedChunk === undefined || seen.has(importedChunk.file)) {
            continue
          }

          // Dependencies first, matching Vite's own preload order
          seen.add(importedChunk.file)
          tags.push(...getPreloadLinksForChunk(importedChunk, seen))
          tags.push(preloadScriptTag(importedChunk.file, options.versionNumbers))
        }

        return tags
      }

      function getCssTagsForChunk (
        chunk: ManifestChunk,
        seenChunks = new Set<string>([chunk.file]),
        seenCss = new Set<string>()
      ): string[] {
        const tags: string[] = []

        // Dependencies' CSS first, so the entry's own styles win the cascade
        for (const importFilename of chunk.imports ?? []) {
          const importedChunk = manifest[importFilename]

          if (importedChunk === undefined || seenChunks.has(importedChunk.file)) {
            continue
          }

          seenChunks.add(importedChunk.file)
          tags.push(...getCssTagsForChunk(importedChunk, seenChunks, seenCss))
        }

        for (const cssFileName of chunk.css ?? []) {
          if (seenCss.has(cssFileName)) {
            continue
          }

          seenCss.add(cssFileName)
          tags.push(stylesheetTag(cssFileName, options.versionNumbers))
        }

        return tags
      }
    }
  }
}

const viteTagDisclaimer = '{% comment %}\n  IMPORTANT: This snippet is automatically generated by vite-plugin-shopify.\n  Do not attempt to modify this file directly, as any changes will be overwritten by the next build.\n{% endcomment %}\n'

// Generate liquid variable with resolved path by replacing aliases
const viteTagEntryPath = (
  resolveAlias: Array<{ find: string | RegExp, replacement: string }>,
  entrypointsDir: string,
  snippetName: string
): string => {
  const replacements: Array<[string, string]> = []

  resolveAlias.forEach((alias) => {
    if (typeof alias.find === 'string') {
      replacements.push([alias.find, normalizePath(path.relative(entrypointsDir, alias.replacement))])
    }
  })

  // Support both 'entry' (new, strict parser) and snippetName (old, backward compat)
  const paramName = 'entry' // Fixed semantic name for new syntax

  const replaceChain = replacements
    .map(([from, to]) => `replace: '${from}/', '${to}/'`)
    .join(' | ')

  // Generate liquid that uses default filter for backward compatibility
  return `{% liquid
  assign ${paramName} = ${paramName} | default: ${snippetName}
  assign path = ${paramName}${replaceChain ? ' | ' + replaceChain : ''}
%}
`
}

// Generate the asset's url with or without version numbers
const assetUrl = (fileName: string, versionNumbers: boolean): string => {
  if (!versionNumbers) {
    return `'${fileName}' | asset_url | split: '?' | first`
  }
  return `'${fileName}' | asset_url`
}

// Generate conditional statement for entry tag
const viteEntryTag = (entryPaths: string[], tag: string, isFirstEntry = false): string =>
  `{% ${!isFirstEntry ? 'els' : ''}if ${entryPaths.map((entryName) => `path == "${entryName}"`).join(' or ')} %}\n  ${tag}`

// Generate a preload link tag for a script or style asset
const preloadScriptTag = (fileName: string, versionNumbers: boolean): string =>
  `<link rel="modulepreload" href="{{ ${assetUrl(fileName, versionNumbers)} }}" crossorigin="anonymous">`

// Generate a production script tag for a script asset
const scriptTag = (fileName: string, versionNumbers: boolean): string =>
  `<script src="{{ ${assetUrl(fileName, versionNumbers)} }}" type="module" crossorigin="anonymous"></script>`

// Generate a production stylesheet link tag for a style asset
const stylesheetTag = (fileName: string, versionNumbers: boolean): string =>
  `{{ ${assetUrl(fileName, versionNumbers)} | stylesheet_tag: preload: preload_stylesheet }}`

// Generate vite-tag snippet for development
const viteTagSnippetDev = (assetHost: string, entrypointsDir: string, reactPlugin: Plugin | undefined, themeHotReload: boolean): string =>
  `{% liquid
  assign path_prefix = path | slice: 0
  if path_prefix == '/'
    assign file_url_prefix = '${assetHost}'
  else
    assign file_url_prefix = '${assetHost}/${entrypointsDir}/'
  endif
  assign file_url = path | prepend: file_url_prefix
  assign file_name = path | split: '/' | last
  if file_name contains '.'
    assign file_extension = file_name | split: '.' | last
  endif
  assign css_extensions = '${KNOWN_CSS_EXTENSIONS.join('|')}' | split: '|'
  assign is_css = false
  if css_extensions contains file_extension
    assign is_css = true
  endif
%}${reactPlugin === undefined
    ? ''
    : `
<script src="${assetHost}/@id/__x00__vite-plugin-shopify:react-refresh" type="module"></script>`}
<script src="${assetHost}/@vite/client" type="module"></script>${!themeHotReload
  ? ''
  : `
<script id="${hotReloadScriptId}" src="${hotReloadScriptUrl}" type="module"></script>`}
{% if is_css == true %}
  <link rel="stylesheet" href="{{ file_url }}" crossorigin="anonymous">
{% else %}
  <script src="{{ file_url }}" type="module"></script>
{% endif %}
`

/**
 * Resolve the dev server URL from the server address and configuration.
 */
function resolveDevServerUrl (address: AddressInfo, config: ResolvedConfig): DevServerUrl {
  const configHmrProtocol = typeof config.server.hmr === 'object' ? config.server.hmr.protocol : null
  const clientProtocol = configHmrProtocol ? (configHmrProtocol === 'wss' ? 'https' : 'http') : null
  const serverProtocol = config.server.https ? 'https' : 'http'
  const protocol = clientProtocol ?? serverProtocol

  const configHmrHost = typeof config.server.hmr === 'object' ? config.server.hmr.host : null
  const configHost = typeof config.server.host === 'string' ? config.server.host : null
  const serverAddress = isIpv6(address) ? `[${address.address}]` : address.address
  const host = configHmrHost ?? configHost ?? serverAddress

  const configHmrClientPort = typeof config.server.hmr === 'object' ? config.server.hmr.clientPort : null
  const port = configHmrClientPort ?? address.port

  return `${protocol}://${host}:${port}`
}

function isIpv6 (address: AddressInfo): boolean {
  return address.family === 'IPv6' ||
    // In node >=18.0 <18.4 this was an integer value. This was changed in a minor version.
    // See: https://github.com/laravel/vite-plugin/issues/103
    // @ts-expect-error -- address.family was numeric (6/4) in Node 18.0–18.4
    address.family === 6
}

/**
 * The tunnel creation logic depends on the tunnel option:
 * - If tunnel is false, uses localhost
 * - If tunnel is a string (custom URL), uses that URL
 * - If tunnel is true, a tunnel is created (by default using cloudflare)
 */
function generateFrontendURL (options: Required<Options>): FrontendURLResult {
  const frontendPort = -1
  let frontendUrl = ''
  let usingLocalhost = false

  if (options.tunnel === false) {
    usingLocalhost = true
    return { frontendUrl, frontendPort, usingLocalhost }
  }

  if (options.tunnel === true) {
    return { frontendUrl, frontendPort, usingLocalhost }
  }

  frontendUrl = options.tunnel
  return { frontendUrl, frontendPort, usingLocalhost }
}

/**
 * Poll the tunnel provider every 0.5 until an URL or error is returned.
 */
async function pollTunnelUrl (tunnelClient: TunnelClient): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let retries = 0
    const pollTunnelStatus = (): void => {
      const result = tunnelClient.getTunnelStatus()
      debug(`Polling tunnel status for ${tunnelClient.provider} (attempt ${retries}): ${result.status}`)
      if (result.status === 'error') {
        reject(new Error(result.message))
        return
      }
      if (result.status === 'connected') {
        resolve(result.url)
      } else {
        retries += 1
        startPolling()
      }
    }

    const startPolling = (): void => {
      setTimeout(() => {
        pollTunnelStatus()
      }, 500)
    }

    pollTunnelStatus()
  })
}
