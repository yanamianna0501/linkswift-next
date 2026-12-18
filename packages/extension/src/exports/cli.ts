import { Destinations } from '../worker/destination'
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
  if (argv.some((arg) => arg.includes('\0'))) throw new RangeError('Invalid CLI argument')
  if (shell === 'bash') return argv.map(quoteBash).join(' ')
  const [program, ...args] = argv
  if (program === undefined) return ''
  const commandLine = args.map(quoteWindowsArgument).join(' ')
  // Pass one pre-encoded command line to CreateProcess in both PowerShell 5.1 and 7+.
  // Direct native invocation in 5.1 can strip embedded quotes and drop empty arguments.
  return `$LASTEXITCODE = (Start-Process -FilePath ${quotePowerShell(program)}` +
    (commandLine ? ` -ArgumentList ${quotePowerShell(commandLine)}` : '') +
    ' -WorkingDirectory $PWD.ProviderPath -NoNewWindow -Wait -PassThru -ErrorAction Stop).ExitCode'
}

function quoteBash(arg: string): string {
  return /^[A-Za-z0-9._/-]+$/u.test(arg) ? arg : "'" + arg.replaceAll("'", "'\"'\"'") + "'"
}

function quotePowerShell(arg: string): string {
  // PowerShell also recognizes typographic apostrophes as string delimiters.
  return "'" + arg.replace(/['‘’‚‛]/gu, '$&$&') + "'"
}

function quoteWindowsArgument(arg: string): string {
  if (arg && !/[\s"]/u.test(arg)) return arg
  // Double backslashes before literal quotes and before the closing delimiter.
  return '"' + arg.replace(/(\\*)"/gu, '$1$1\\"').replace(/\\+$/u, '$&$&') + '"'
}

export function buildCliCommand(file: ExportFile, tool: CliTool, shell: CliShell): string {
  const command = serializeCli(buildCliArgv(file, tool, shell), shell)
  const dir = tool === 'curl' ? joinSaveDirectory(file.saveDir, file.relativePath) : undefined
  if (!dir) return command
  // An explicit relative path also avoids shell shortcuts such as "cd -".
  const directory = file.saveDir ? dir : './' + dir
  if (shell === 'bash') {
    const path = quoteBash(directory)
    return `mkdir -p -- ${path} && (cd -- ${path} && ${command})`
  }
  const path = quotePowerShell(directory)
  return `[void][System.IO.Directory]::CreateDirectory($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath(${path})); ` +
    `if ($?) { Push-Location -LiteralPath ${path} -ErrorAction Stop; try { ${command} } finally { Pop-Location } }`
}

export type BatchFormat = 'aria2c' | 'bash' | 'powershell'

export function buildCliBatch(inputs: readonly ExportFile[], format: BatchFormat, tool: CliTool = 'curl',
  destinations = new Destinations()): string {
  if (!inputs.length) throw new RangeError('Empty CLI batch')
  const files = inputs.map(file => {
    if (!validFile(file) || joinSaveDirectory(file.saveDir, file.relativePath) === null) throw new RangeError('Invalid CLI input')
    const destination = destinations.allocate(file)
    if (!destination) throw new RangeError('Invalid CLI destination')
    return destination
  })
  if (format === 'aria2c') {
    return files.map(file => {
      const dir = joinSaveDirectory(file.saveDir, file.relativePath)
      if (!validFile(file) || dir === null) throw new RangeError('Invalid aria2 input')
      const options = ['out=' + file.name, ...(dir ? ['dir=' + dir] : []),
        ...headerLines(file).map(line => 'header=' + line)]
      if (options.some(line => /[\p{Cc}\u2028\u2029]/u.test(line))) throw new RangeError('Invalid aria2 option')
      return [file.url, ...options.map(line => '  ' + line)].join('\n')
    }).join('\n') + '\n'
  }
  if (format !== 'bash' && format !== 'powershell') throw new RangeError('Unknown CLI format')
  const commands = files.map(file => buildCliCommand(file, tool, format))
  if (format === 'bash') return '#!/usr/bin/env bash\nset -e\n' + commands.join('\n') + '\n'
  return "$ErrorActionPreference = 'Stop'\r\n" + commands.map(command =>
    command + '\r\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\r\n').join('')
}
