import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fitsSocketPath, startAskPassServer, type AskPassServer } from '../src/main/askpass/server'
import { askPassEnv, writeTrampoline } from '../src/main/askpass/trampoline'
import { runGit } from '../src/main/git/runGit'
import { isolateGit } from './helpers'

// The helper must be the built single-file script, exactly as git runs it in the app.
const helper = path.resolve(import.meta.dirname, '../out/main/askpass.js')

describe('fitsSocketPath', () => {
  it('takes paths up to 103 bytes, the most a macOS socket path can be', () => {
    expect(fitsSocketPath(`/${'a'.repeat(102)}`)).toBe(true)
    expect(fitsSocketPath(`/${'a'.repeat(103)}`)).toBe(false)
    // Counted in bytes, not characters.
    expect(fitsSocketPath(`/${'é'.repeat(52)}`)).toBe(false)
  })
})

// Over a socket (a named pipe on Windows), and over one whose path is too long to listen on or connect to,
// as deep in the Mac App Store build's container. Named pipes have no folder, so that's not on Windows.
const cases: [string, boolean][] = [['a socket', false]]
if (process.platform !== 'win32') cases.push(['a socket too deep for its whole path', true])

describe.skipIf(!fs.existsSync(helper)).each(cases)('askpass round trip over %s (needs `npm run build`)', (_name, deep) => {
  let server: AskPassServer
  const prompts: string[] = []
  let env: Record<string, string>

  beforeAll(async () => {
    isolateGit()
    const tempDir = deep ? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gl-deep-')), 'x'.repeat(100)) : undefined
    if (tempDir) fs.mkdirSync(tempDir)
    server = await startAskPassServer({
      tempDir,
      onPrompt: async (prompt) => {
        prompts.push(prompt)
        if (prompt.startsWith('Username')) return 'alice'
        if (prompt.startsWith('Password')) return 's3cret'
        return null
      }
    })
    expect(fitsSocketPath(server.address)).toBe(!deep)
    // A folder with a space, like "Application Support" on macOS or a Windows profile "John Smith".
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git lantern-'))
    env = askPassEnv({
      trampoline: writeTrampoline(dir),
      nodePath: process.execPath,
      scriptPath: helper,
      address: server.address,
      token: server.token
    })
  })

  afterAll(async () => {
    await server.close()
  })

  async function credentialFill(extraEnv: Record<string, string>): Promise<string> {
    const { stdout } = await runGit(['-c', 'credential.helper=', 'credential', 'fill'], {
      cwd: os.tmpdir(),
      env: extraEnv,
      stdin: 'protocol=https\nhost=example.com\n\n'
    })
    return stdout
  }

  it('answers git credential prompts through the app', async () => {
    const stdout = await credentialFill(env)
    expect(stdout).toContain('username=alice')
    expect(stdout).toContain('password=s3cret')
    expect(prompts).toEqual(["Username for 'https://example.com': ", "Password for 'https://alice@example.com': "])
  })

  it('is told which repository a prompt is for, when git is asked to say', async () => {
    prompts.length = 0
    // What credentialArgs adds for a server with an account: how one of several accounts there is chosen.
    await runGit(['-c', 'credential.helper=', '-c', 'credential.https://example.com.useHttpPath=true', 'credential', 'fill'], {
      cwd: os.tmpdir(),
      env,
      stdin: 'protocol=https\nhost=example.com\npath=acme/web.git\n\n'
    })
    expect(prompts).toEqual(["Username for 'https://example.com/acme/web.git': ", "Password for 'https://alice@example.com/acme/web.git': "])
  })

  it('rejects a helper that presents the wrong token', async () => {
    prompts.length = 0
    await expect(credentialFill({ ...env, GITLANTERN_ASKPASS_TOKEN: 'wrong' })).rejects.toThrow()
    expect(prompts).toEqual([])
  })
})
