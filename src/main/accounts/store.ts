import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeHost, providerInfo, type ProviderId } from '../../shared/providers'
import { repoAddress, type RepoAddress } from '../../shared/remoteUrl'
import type { Account, AccountInput, AccountReason, HostedRepo, SignInProgress } from '../../shared/types'
import type { SecretStore } from '../secrets'
import { REGISTERED_CLIENTS, refreshTokens, signInWithBrowser, type TokenSet } from './oauth'
import { listRepos, repoAccess, verifyAccount, type RepoAccess } from './providerApi'

const TOKEN_PREFIX = 'account:'
const REFRESH_PREFIX = 'account-refresh:'
/** Renew an OAuth token this long before it runs out, so a slow push doesn't outlive it. */
const REFRESH_MARGIN_MS = 2 * 60 * 1000
/** How long a service gets to say what an account may do with a repository: git is waiting meanwhile. */
const ASK_TIMEOUT_MS = 6000
/** An answer that wasn't certain enough to keep stands for this long before the service is asked again. */
const ASK_AGAIN_MS = 60 * 1000
const MAX_ROUTES = 2000

/** The account to use for a repository, and why it's that one. */
export interface AccountChoice {
  account: Account
  how: AccountReason
}

/** Which of a server's accounts each repository uses. Only servers with several accounts need it. */
interface Routes {
  /** `host/owner/repo` → the account for that repository; `chosen` when the user picked it, else the service's answer. */
  repos: Record<string, { account: string; chosen?: true }>
  /** `host/owner` → the account the user last picked for one of that owner's repositories. */
  owners: Record<string, string>
}

const sameName = (a: string | undefined, b: string): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase()
const rank = (access: RepoAccess | null | undefined): number => (access === 'write' ? 2 : access === 'read' ? 1 : 0)

/**
 * Connected accounts. Metadata (host, login) lives in accounts.json; each token is kept
 * in the SecretStore, encrypted with the OS keychain, and never sent to the renderer.
 *
 * A server may have several accounts, the default one first. Which one a repository uses is
 * worked out from its address (see {@link AccountStore.pick}) and, where the user chose or the
 * service had to be asked, kept in account-routes.json.
 */
export class AccountStore {
  /** Refreshes under way, so two prompts at once don't both spend the same refresh token. */
  private readonly refreshing = new Map<string, Promise<string | null>>()
  /** Questions to a service under way, by repository, so git's two prompts share one. */
  private readonly asking = new Map<string, Promise<AccountChoice>>()
  /** Answers not certain enough to keep, by repository: the account they came to, if any. */
  private readonly asked = new Map<string, { until: number; account?: string }>()
  private readonly routesFile: string
  /** Called when asking a service changed which account a repository uses, so what's on show can follow. */
  onLearned: () => void = () => {}

  constructor(
    private readonly file: string,
    private readonly secrets: SecretStore,
    /** OAuth client IDs the user added in settings.json, by host. */
    private readonly extraClients: () => Readonly<Record<string, string>> = () => ({})
  ) {
    this.routesFile = path.join(path.dirname(file), 'account-routes.json')
  }

  list(): Account[] {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      return Array.isArray(parsed) ? (parsed as Account[]) : []
    } catch {
      return []
    }
  }

  /** Hosts with an account, for routing git's credential prompts. */
  hosts(): Set<string> {
    return new Set(this.list().map((a) => a.host))
  }

  /** A server's accounts, its default one first. */
  forHost(host: string): Account[] {
    return this.list().filter((a) => a.host === host.toLowerCase())
  }

  /** A server's default account. */
  findByHost(host: string): Account | undefined {
    return this.forHost(host)[0]
  }

  /**
   * The account for a repository, without asking its service. With several accounts on the server,
   * in this order: the one the user picked for the repository, the one its address names
   * (`https://user@host/…`), the one it belongs to (its owner is the account's login or
   * organization), the one the service said can use it, the one last picked for another of the
   * owner's repositories, and at last the server's default.
   */
  pick(address: RepoAddress): AccountChoice | undefined {
    const candidates = this.forHost(address.host)
    const [first, second] = candidates
    if (!first) return undefined
    if (!second) return { account: first, how: 'only' }
    const byId = (id: string | undefined): Account | undefined => candidates.find((a) => a.id === id)
    const routes = this.routes()
    const key = `${address.host}/${address.path}`

    const route = this.route(routes, address)
    const routed = byId(route?.account)
    if (route?.chosen && routed) return { account: routed, how: 'chosen' }

    if (address.user) {
      const user = address.user
      // Some services give every account one git username (`oauth2`), which names none of them.
      const named = candidates.filter((a) => sameName(a.login, user) || sameName(a.gitUsername, user))
      if (named.length === 1 && named[0]) return { account: named[0], how: 'named' }
    }

    const owner = address.path.split('/')[0]
    const own = owner ? candidates.find((a) => sameName(a.login, owner) || sameName(a.organization, owner)) : undefined
    if (own) return { account: own, how: 'owner' }

    const recent = this.asked.get(key)
    const found = routed ?? (recent && recent.until > Date.now() ? byId(recent.account) : undefined)
    if (found) return { account: found, how: 'access' }

    const usual = owner ? byId(routes.owners[`${address.host}/${owner}`]) : undefined
    if (usual) return { account: usual, how: 'usual' }
    return { account: first, how: 'default' }
  }

  /**
   * The account for a repository. Where {@link pick} has only a guess to offer, the service is asked
   * what each of the server's accounts may do with the repository: one that may push wins over one that
   * may only read, and an account that can't see it at all is never used.
   */
  async resolve(address: RepoAddress): Promise<AccountChoice | undefined> {
    const choice = this.pick(address)
    if (!choice || (choice.how !== 'usual' && choice.how !== 'default')) return choice
    // A service is asked about a repository by its owner and name.
    if (address.path.split('/').length < 2) return choice
    const key = `${address.host}/${address.path}`
    const recent = this.asked.get(key)
    if (recent && recent.until > Date.now()) return choice
    const pending = this.asking.get(key) ?? this.ask(key, address, choice).finally(() => this.asking.delete(key))
    this.asking.set(key, pending)
    return pending
  }

  /** {@link pick} for a remote's address, over HTTPS or SSH (Azure DevOps' SSH server included). */
  pickUrl(url: string): AccountChoice | undefined {
    const address = repoAddress(url)
    return address ? this.pick(address) : undefined
  }

  /** {@link resolve} for a remote's address. */
  async resolveUrl(url: string): Promise<AccountChoice | undefined> {
    const address = repoAddress(url)
    return address ? this.resolve(address) : undefined
  }

  private async ask(key: string, address: RepoAddress, fallback: AccountChoice): Promise<AccountChoice> {
    const candidates = this.forHost(address.host)
    const url = `https://${address.host}/${address.path}`
    const answers = await Promise.all(candidates.map((account) => this.access(account, url)))
    const best = Math.max(...answers.map(rank))
    const able = best > 0 ? candidates.filter((_, index) => rank(answers[index]) === best) : []
    // Between accounts that may do the same, the one it would have been anyway stays.
    const account = able.find((a) => a.id === fallback.account.id) ?? able[0]
    // Kept for good once it's certain: an account that may push, or every account's answer in.
    if (account && (best === 2 || answers.every((answer) => answer !== null))) {
      const routes = this.routes()
      delete routes.repos[key]
      routes.repos[key] = { account: account.id }
      this.writeRoutes(routes)
      this.asked.delete(key)
    } else {
      this.asked.set(key, { until: Date.now() + ASK_AGAIN_MS, ...(account ? { account: account.id } : {}) })
    }
    if (!account) return fallback
    if (account.id !== fallback.account.id) this.onLearned()
    return { account, how: 'access' }
  }

  /** What the service says an account may do with a repository; null when it can't or doesn't say in time. */
  private async access(account: Account, url: string): Promise<RepoAccess | null> {
    const answer = (async () => {
      const token = await this.freshToken(account.id)
      return token ? repoAccess(account, token, url) : 'none'
    })().catch(() => null)
    let timer: NodeJS.Timeout | undefined
    const tooLate = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ASK_TIMEOUT_MS)
    })
    return Promise.race([answer, tooLate]).finally(() => clearTimeout(timer))
  }

  /**
   * Use this account for the repository at `url` from now on, whatever its address or the service
   * suggests; null goes back to working it out.
   */
  choose(url: string, id: string | null): void {
    const address = repoAddress(url)
    if (!address?.path) throw new Error(`Can’t tell which repository ${url} is`)
    const key = `${address.host}/${address.path}`
    const ownerKey = `${address.host}/${address.path.split('/')[0]}`
    const routes = this.routes()
    const previous = routes.repos[key]
    delete routes.repos[key]
    if (id === null) {
      if (previous?.chosen && routes.owners[ownerKey] === previous.account) delete routes.owners[ownerKey]
    } else {
      if (!this.forHost(address.host).some((a) => a.id === id)) throw new Error(`That account isn’t connected to ${address.host}`)
      routes.repos[key] = { account: id, chosen: true }
      delete routes.owners[ownerKey]
      routes.owners[ownerKey] = id
    }
    this.asked.delete(key)
    this.writeRoutes(routes)
  }

  /** Make an account its server's default: the one for repositories nothing else settles. */
  setDefault(id: string): void {
    const list = this.list()
    const account = list.find((a) => a.id === id)
    if (!account) throw new Error('This account is no longer connected')
    this.write([account, ...list.filter((a) => a.id !== id)])
    this.forget(account.host)
  }

  token(id: string): string | null {
    return this.secrets.get(TOKEN_PREFIX + id)
  }

  /** The account's token, renewed first when it's an OAuth token about to run out. */
  async freshToken(id: string): Promise<string | null> {
    const account = this.list().find((a) => a.id === id)
    if (!account?.expiresAt || account.expiresAt - Date.now() > REFRESH_MARGIN_MS) return this.token(id)
    const pending = this.refreshing.get(id) ?? this.refresh(account).finally(() => this.refreshing.delete(id))
    this.refreshing.set(id, pending)
    return pending
  }

  private async refresh(account: Account): Promise<string | null> {
    const refreshToken = this.secrets.get(REFRESH_PREFIX + account.id)
    const clientId = this.clientId(account.host)
    if (!refreshToken || !clientId) return this.token(account.id)
    let tokens: TokenSet
    try {
      tokens = await refreshTokens(account.provider, account.host, clientId, refreshToken)
    } catch (error) {
      throw new Error(`Your ${providerInfo(account.provider).name} sign-in has run out. Sign in again under Accounts.`, { cause: error })
    }
    this.saveTokens(account.id, tokens)
    const { expiresAt: _old, ...rest } = account
    this.write(this.list().map((a) => (a.id === account.id ? { ...rest, ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}) } : a)))
    return tokens.accessToken
  }

  private saveTokens(id: string, tokens: TokenSet): void {
    this.secrets.set(TOKEN_PREFIX + id, tokens.accessToken)
    if (tokens.refreshToken) this.secrets.set(REFRESH_PREFIX + id, tokens.refreshToken)
    else this.secrets.delete(REFRESH_PREFIX + id)
  }

  /**
   * Keep an account and its token. Connecting a login that's already there renews it in place, so the
   * repositories that use it still do; any other login is added beside the server's other accounts.
   */
  private save(account: Omit<Account, 'id'>, tokens: TokenSet): Account {
    const list = this.list()
    const previous = list.find((a) => a.host === account.host && sameName(a.login, account.login))
    const saved: Account = { ...account, id: previous?.id ?? randomUUID() }
    this.saveTokens(saved.id, tokens)
    this.write(previous ? list.map((a) => (a.id === previous.id ? saved : a)) : [...list, saved])
    this.forget(saved.host)
    return saved
  }

  private clientId(host: string): string | undefined {
    return { ...REGISTERED_CLIENTS, ...this.extraClients() }[host]
  }

  /** Servers with an OAuth application, where browser sign-in works. */
  browserSignInHosts(): string[] {
    return Object.keys({ ...REGISTERED_CLIENTS, ...this.extraClients() }).filter((host) => this.clientId(host))
  }

  /** Sign in through the browser instead of with a pasted token, then keep the token like any other. */
  async signIn(
    provider: ProviderId,
    hostInput: string,
    ui: { openUrl(url: string): void; onProgress(progress: SignInProgress): void; signal: AbortSignal }
  ): Promise<Account> {
    const info = providerInfo(provider)
    const host = normalizeHost(info.hostEditable ? hostInput : info.defaultHost)
    const clientId = this.clientId(host)
    if (!clientId || !info.browserSignIn) throw new Error(`Browser sign-in isn’t set up for ${host || info.name}. Paste a token instead.`)
    if (!this.secrets.available()) {
      throw new Error('Your system keychain isn’t available, so the sign-in can’t be stored securely.')
    }
    const tokens = await signInWithBrowser({ provider, host, clientId, ...ui })
    const verified = await verifyAccount({ provider, host, oauth: true }, tokens.accessToken)
    return this.save(
      {
        provider,
        host,
        login: verified.login,
        // GitLab takes OAuth tokens over HTTPS with this fixed username.
        gitUsername: provider === 'gitlab' ? 'oauth2' : verified.gitUsername,
        oauth: true,
        ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {})
      },
      tokens
    )
  }

  async connect(input: AccountInput): Promise<Account> {
    const info = providerInfo(input.provider)
    const host = normalizeHost(info.hostEditable ? input.host : info.defaultHost)
    const token = input.token.trim()
    if (!host) throw new Error('Enter the server address')
    if (!token) throw new Error(`Paste your ${info.tokenLabel.toLowerCase()}`)
    if (info.needs.organization && !input.organization?.trim()) throw new Error('Enter your Azure DevOps organization')
    if (info.needs.email && !input.email?.trim()) throw new Error('Enter the email address of your Atlassian account')
    if (!this.secrets.available()) {
      throw new Error('Your system keychain isn’t available, so the token can’t be stored securely.')
    }

    const details = {
      provider: input.provider,
      host,
      ...(input.organization?.trim() ? { organization: input.organization.trim() } : {}),
      ...(input.email?.trim() ? { email: input.email.trim() } : {}),
      ...(input.username?.trim() ? { username: input.username.trim() } : {})
    }
    const verified = await verifyAccount(details, token)
    const { username: _username, ...stored } = details
    return this.save({ ...stored, login: verified.login, gitUsername: verified.gitUsername }, { accessToken: token })
  }

  remove(id: string): void {
    const account = this.list().find((a) => a.id === id)
    this.secrets.delete(TOKEN_PREFIX + id)
    this.secrets.delete(REFRESH_PREFIX + id)
    this.write(this.list().filter((a) => a.id !== id))
    const routes = this.routes()
    const others = <T>(entries: Record<string, T>, used: (entry: T) => string): Record<string, T> =>
      Object.fromEntries(Object.entries(entries).filter(([, entry]) => used(entry) !== id))
    this.writeRoutes({ repos: others(routes.repos, (route) => route.account), owners: others(routes.owners, (owner) => owner) })
    if (account) this.forget(account.host)
  }

  async repos(id: string): Promise<HostedRepo[]> {
    const account = this.list().find((a) => a.id === id)
    const token = account ? await this.freshToken(account.id) : null
    if (!account || !token) throw new Error('This account is no longer connected')
    return listRepos(account, token)
  }

  /** The route for a repository, or for the repository an address inside it (`…/info/lfs`) belongs to. */
  private route(routes: Routes, address: RepoAddress): Routes['repos'][string] | undefined {
    const segments = address.path.split('/').filter(Boolean)
    for (let length = segments.length; length > 0; length--) {
      const found = routes.repos[`${address.host}/${segments.slice(0, length).join('/')}`]
      if (found) return found
    }
    return undefined
  }

  /**
   * Drop what services said about a server's repositories: its accounts changed, so they may say
   * something else now. What the user picked stays.
   */
  private forget(host: string): void {
    const prefix = `${host}/`
    for (const key of this.asked.keys()) if (key.startsWith(prefix)) this.asked.delete(key)
    const routes = this.routes()
    const kept = Object.entries(routes.repos).filter(([key, route]) => route.chosen || !key.startsWith(prefix))
    if (kept.length !== Object.keys(routes.repos).length) this.writeRoutes({ ...routes, repos: Object.fromEntries(kept) })
  }

  private routes(): Routes {
    const routes: Routes = { repos: {}, owners: {} }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.routesFile, 'utf8')) as Partial<Record<keyof Routes, Record<string, unknown>>> | null
      for (const [key, value] of Object.entries(parsed?.repos ?? {})) {
        const route = value as { account?: unknown; chosen?: unknown } | null
        if (typeof route?.account === 'string') routes.repos[key] = { account: route.account, ...(route.chosen === true ? { chosen: true } : {}) }
      }
      for (const [key, value] of Object.entries(parsed?.owners ?? {})) if (typeof value === 'string') routes.owners[key] = value
    } catch {
      // No routes yet, or a file that can't be read: every repository is worked out afresh.
    }
    return routes
  }

  private writeRoutes(routes: Routes): void {
    // The newest are last; the oldest go once there are too many.
    const recent = <T>(entries: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(entries).slice(-MAX_ROUTES))
    fs.mkdirSync(path.dirname(this.routesFile), { recursive: true })
    fs.writeFileSync(this.routesFile, JSON.stringify({ repos: recent(routes.repos), owners: recent(routes.owners) }, null, 2))
  }

  private write(accounts: Account[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.writeFileSync(this.file, JSON.stringify(accounts, null, 2))
  }
}
