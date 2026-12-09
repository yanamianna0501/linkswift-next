import { headerLines, joinSaveDirectory, validFile } from './common'
import type { ExportFile } from './common'

export type CliTool = 'curl' | 'aria2c'
export type CliShell = 'bash' | 'powershell'

export function buildCliArgv(file: ExportFile, tool: CliTool, shell: CliShell = 'bash'): string[] {
  const dir = joinSaveDirectory(file.saveDir, file.relativePath)
  if (dir === null || !validFile(file)) throw new RangeError('Invalid CLI input')
  const headers = headerLines(file)
  if (tool === 'curl') {
    return [
      shell === 'powershell' ? 'curl.exe' : 'curl',
      '-L', '-C', '-', '--globoff', '-o', file.name,
      ...headers.flatMap((line) => ['-H', line]),
      '--', file.url,
    ]
  }
  return ['aria2c', ...(dir ? ['-d', dir] : []), '--out=' + file.name,
    ...headers.map((line) => '--header=' + line), '--', file.url]
}

export function serializeCli(argv: readonly string[], shell: CliShell): string {
  return argv.map((arg) => {
    if (arg.includes('\0')) throw new RangeError('Invalid CLI argument')
    if (/^[A-Za-z0-9._/-]+$/u.test(arg)) return arg
    if (shell === 'powershell') {
      // PowerShell treats typographic apostrophes as delimiters inside single-quoted strings.
      return "'" + arg.replace(/['‘’‚‛]/gu, '$&$&') + "'"
    }
    return "'" + arg.replaceAll("'", "'\"'\"'") + "'"
  }).join(' ')
}

export function buildCliCommand(file: ExportFile, tool: CliTool, shell: CliShell): string {
  const command = serializeCli(buildCliArgv(file, tool, shell), shell)
  const dir = tool === 'curl' ? joinSaveDirectory(file.saveDir, file.relativePath) : undefined
  if (!dir) return command
  const path = serializeCli([dir], shell)
  return shell === 'bash' ? `cd -- ${path} && ${command}` :
    `Set-Location -LiteralPath ${path}; if ($?) { ${command} }`
}
