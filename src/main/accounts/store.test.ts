import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { repoAddress } from '../../shared/remoteUrl'
import type { SecretStore } from '../secrets'
import { AccountStore } from './store'

/** The SecretStore without the keychain: tokens in memory. */
function memorySecrets(): SecretStore {
  const data = new Map<string, string>()
  const secrets = {
    available: () => true,
    get: (key: string) => data.get(key) ?? null,
    set: (key: string, value: string) => {
      data.set(key, value)
      return true
    },
    delete: (key: string) => void data.delete(key)
  }
  return secrets as unknown as SecretStore
}

function newStore(): AccountStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlantern-accounts-'))
  return new AccountStore(path.join(dir, 'accounts.json'), memorySecrets())
}

/**
 * GitHub's API, as far as accounts need it. A token `tok-<login>` belongs to that login; `repos` says
 * what each token may do with a repository, and a token not listed for one can't see it.
 */
function mockGitHub(repos: Record<string, Record<string, 'write' | 'read'>> = {}): string[] {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      calls.push(url)
      const token = (init.headers.Authorization ?? '').replace('Bearer ', '')
      if (url === 'https://api.github.com/user') return new Response(JSON.stringify({ login: token.replace('tok-', '') }))
      const access = repos[url.replace('https://api.github.com/repos/', '')]?.[token]
      if (!access) return new Response('{}', { status: 404, statusText: 'Not Found' })
      return new Response(JSON.stringify({ permissions: { pull: true, push: access === 'write' } }))
    })
  )
  return calls
}

const connect = (store: AccountStore, login: string) => store.connect({ provider: 'github', host: 'github.com', token: `tok-${login}` })
const address = (url: string) => {
  const found = repoAddress(url)
  if (!found) throw new Error(`Not a repository address: ${url}`)
  return found
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('AccountStore with several accounts on one server', () => {
  it('adds another login beside the first, and renews one that’s connected again', async () => {
    mockGitHub()
    const store = newStore()
    const priya = await connect(store, 'priya')
    const work = await connect(store, 'priya-work')
    expect(store.forHost('github.com').map((a) => a.login)).toEqual(['priya', 'priya-work'])
    expect(store.findByHost('github.com')?.id).toBe(priya.id)
    expect(store.token(work.id)).toBe('tok-priya-work')

    // The same login again: one account still, under the id its repositories know it by.
    const again = await store.connect({ provider: 'github', host: 'github.com', token: ' tok-Priya ' })
    expect(again.id).toBe(priya.id)
    expect(store.list()).toHaveLength(2)
    expect(store.token(priya.id)).toBe('tok-Priya')
  })

  it('uses a server’s only account for everything, without asking the service', async () => {
    const calls = mockGitHub()
    const store = newStore()
    const priya = await connect(store, 'priya')
    calls.length = 0
    expect(await store.resolveUrl('https://github.com/acme/web.git')).toEqual({ account: priya, how: 'only' })
    expect(await store.resolveUrl('git@github.com:acme/web.git')).toEqual({ account: priya, how: 'only' })
    expect(await store.resolveUrl('https://gitlab.com/acme/web.git')).toBeUndefined()
    expect(calls).toEqual([])
  })

  it('picks the account a repository belongs to, or the one its address names', async () => {
    mockGitHub()
    const store = newStore()
    const priya = await connect(store, 'priya')
    const work = await connect(store, 'priya-work')
    expect(store.pickUrl('https://github.com/Priya-Work/api.git')).toEqual({ account: work, how: 'owner' })
    expect(store.pickUrl('https://github.com/priya/dotfiles')).toEqual({ account: priya, how: 'owner' })
    expect(store.pickUrl('https://priya-work@github.com/acme/web.git')).toEqual({ account: work, how: 'named' })
    // Nothing settles it: the default, which is the first connected until another is made the default.
    expect(store.pickUrl('https://github.com/acme/web.git')).toEqual({ account: priya, how: 'default' })
    store.setDefault(work.id)
    expect(store.pickUrl('https://github.com/acme/web.git')).toEqual({ account: work, how: 'default' })
    // Git's second prompt names the user its first one was answered with.
    expect(store.pick({ host: 'github.com', path: 'acme/web', user: 'priya' })).toEqual({ account: priya, how: 'named' })
  })

  it('asks the service who can use a repository: one that may push wins, and the answer is kept', async () => {
    const calls = mockGitHub({
      'acme/web': { 'tok-priya': 'read', 'tok-priya-work': 'write' },
      'acme/site': { 'tok-priya-work': 'read' },
      'oss/lib': { 'tok-priya': 'read', 'tok-priya-work': 'read' }
    })
    const store = newStore()
    const priya = await connect(store, 'priya')
    const work = await connect(store, 'priya-work')
    const learned = vi.fn()
    store.onLearned = learned
    calls.length = 0

    // Both of git's prompts at once share one question to the service.
    const web = address('https://github.com/acme/web.git')
    const [username, password] = await Promise.all([store.resolve(web), store.resolve({ ...web, user: 'x-access-token' })])
    expect(username).toEqual({ account: work, how: 'access' })
    expect(password).toEqual(username)
    expect(calls).toEqual(['https://api.github.com/repos/acme/web', 'https://api.github.com/repos/acme/web'])
    expect(learned).toHaveBeenCalledTimes(1)

    // Kept: nothing more is asked, for Git LFS inside the repository either.
    calls.length = 0
    expect(store.pick(web)).toEqual({ account: work, how: 'access' })
    expect((await store.resolveUrl('https://github.com/acme/web.git/info/lfs'))?.account).toEqual(work)
    expect(calls).toEqual([])

    // Only one account can see it; then both can, and neither may push, so the default stays.
    expect(await store.resolveUrl('https://github.com/acme/site')).toEqual({ account: work, how: 'access' })
    expect(await store.resolveUrl('https://github.com/oss/lib')).toEqual({ account: priya, how: 'access' })
  })

  it('falls back to the default when no account can see a repository, and doesn’t ask again straight away', async () => {
    const calls = mockGitHub()
    const store = newStore()
    const priya = await connect(store, 'priya')
    await connect(store, 'priya-work')
    vi.useFakeTimers({ toFake: ['Date'] })
    calls.length = 0
    expect(await store.resolveUrl('https://github.com/acme/secret')).toEqual({ account: priya, how: 'default' })
    expect(await store.resolveUrl('https://github.com/acme/secret')).toEqual({ account: priya, how: 'default' })
    expect(calls).toHaveLength(2)
    // A server's address alone names no repository to ask about.
    expect(await store.resolveUrl('https://github.com')).toEqual({ account: priya, how: 'default' })
    expect(calls).toHaveLength(2)
    vi.advanceTimersByTime(61_000)
    await store.resolveUrl('https://github.com/acme/secret')
    expect(calls).toHaveLength(4)
  })

  it('keeps to the account the user picks, and offers it for the owner’s other repositories', async () => {
    const calls = mockGitHub({ 'acme/web': { 'tok-priya': 'write' } })
    const store = newStore()
    const priya = await connect(store, 'priya')
    const work = await connect(store, 'priya-work')
    calls.length = 0

    store.choose('git@github.com:acme/web.git', work.id)
    expect(await store.resolveUrl('https://github.com/acme/web.git')).toEqual({ account: work, how: 'chosen' })
    expect(calls).toEqual([])
    // Another of acme's: the same account unless the service says otherwise.
    expect(store.pickUrl('https://github.com/acme/api.git')).toEqual({ account: work, how: 'usual' })
    expect(await store.resolveUrl('https://github.com/acme/api.git')).toEqual({ account: work, how: 'usual' })

    // Back to automatic: the service is asked, and says only priya may push.
    store.choose('https://github.com/acme/web.git', null)
    expect(await store.resolveUrl('https://github.com/acme/web.git')).toEqual({ account: priya, how: 'access' })

    expect(() => store.choose('https://github.com/acme/web.git', 'no-such-account')).toThrow(/isn’t connected to github.com/)
    expect(() => store.choose('C:\\repos\\web', work.id)).toThrow(/Can’t tell which repository/)
  })

  it('forgets an account’s repositories with it, and what services said when accounts change', async () => {
    mockGitHub({ 'acme/web': { 'tok-priya': 'read', 'tok-priya-work': 'write' }, 'acme/api': { 'tok-priya': 'write' } })
    const store = newStore()
    const priya = await connect(store, 'priya')
    const work = await connect(store, 'priya-work')
    store.choose('https://github.com/acme/docs', work.id)
    expect((await store.resolveUrl('https://github.com/acme/web'))?.how).toBe('access')
    expect((await store.resolveUrl('https://github.com/acme/api'))?.account).toEqual(priya)

    // A third account: the service's answers are asked for again, the user's pick stands.
    const third = await connect(store, 'acme-bot')
    expect(store.pickUrl('https://github.com/acme/api')?.how).toBe('usual')
    expect(store.pickUrl('https://github.com/acme/docs')).toEqual({ account: work, how: 'chosen' })

    store.remove(work.id)
    expect(store.token(work.id)).toBeNull()
    expect(store.pickUrl('https://github.com/acme/docs')).toEqual({ account: priya, how: 'default' })
    store.remove(third.id)
    expect(store.pickUrl('https://github.com/acme/docs')).toEqual({ account: priya, how: 'only' })
  })
})
