/** Parsing and converting Git remote addresses (HTTPS, SSH, scp-style and local paths). */

export type RemoteProtocol = 'https' | 'http' | 'ssh' | 'git' | 'file'

export interface ParsedRemote {
  protocol: RemoteProtocol
  /** Lower-cased host, including a port if the URL has one. Empty for local paths. */
  host: string
  /** Path after the host, without a leading slash. */
  path: string
  user?: string
}

const URL_FORM = /^(https?|ssh|git):\/\/(?:([^@/]+)@)?([^/]+)(\/.*)?$/i
// git@github.com:owner/repo.git (but not a Windows drive like C:\code)
const SCP_FORM = /^(?:([^@/\s]+)@)?([^:/\s]{2,}):(?!\/\/)(.+)$/

export function parseRemoteUrl(input: string): ParsedRemote | null {
  const url = input.trim()
  if (!url || url.startsWith('-')) return null
  if (/^[A-Za-z]:[\\/]/.test(url) || url.startsWith('/') || url.startsWith('\\\\') || url.startsWith('file://')) {
    return { protocol: 'file', host: '', path: url }
  }
  const full = URL_FORM.exec(url)
  if (full) {
    const [, scheme = '', user, host = '', rest = '/'] = full
    return {
      protocol: scheme.toLowerCase() as RemoteProtocol,
      host: host.toLowerCase(),
      path: rest.replace(/^\/+/, ''),
      ...(user ? { user: decodeURIComponent(user) } : {})
    }
  }
  const scp = SCP_FORM.exec(url)
  if (scp) {
    const [, user, host = '', rest = ''] = scp
    return { protocol: 'ssh', host: host.toLowerCase(), path: rest.replace(/^\/+/, ''), ...(user ? { user } : {}) }
  }
  return null
}

/** Host without a port, for display and SSH. */
export function hostName(host: string): string {
  return host.replace(/:\d+$/, '')
}

/** Folder name git clone would create: the last path segment without `.git`. */
export function repoNameFromUrl(input: string): string {
  const parsed = parseRemoteUrl(input)
  const path = (parsed?.path ?? input).replace(/[\\/]+$/, '')
  const last = path.split(/[\\/:]/).pop() ?? ''
  return last.replace(/\.git$/i, '') || 'repository'
}

/** `https://host` for credential config, or null when the URL isn't HTTP(S). */
export function credentialOrigin(input: string): string | null {
  const parsed = parseRemoteUrl(input)
  if (!parsed || (parsed.protocol !== 'https' && parsed.protocol !== 'http')) return null
  return `${parsed.protocol}://${parsed.host}`
}

/** Which repository an address means, for choosing between several accounts on its server. */
export interface RepoAddress {
  /** Lower-cased host, with its port if the address has one. */
  host: string
  /** `owner/repo` in lower case: no `.git`, and nothing after it. Empty when the address names only the server. */
  path: string
  /** The user the address names (`https://user@host/…`), if any. */
  user?: string
}

/** `Acme/Web.git/info/lfs` → `acme/web`: the same for every address git and Git LFS use for one repository. */
export function repoPath(path: string): string {
  const segments = path.split('/').filter(Boolean)
  const end = segments.findIndex((segment) => /\.git$/i.test(segment))
  return (end === -1 ? segments : segments.slice(0, end + 1))
    .map((segment) => {
      const name = segment.replace(/\.git$/i, '')
      // git percent-encodes the path in its prompts ("My%20Project"); a remote may be written either way.
      try {
        return decodeURIComponent(name)
      } catch {
        return name
      }
    })
    .join('/')
    .toLowerCase()
}

/**
 * The repository a remote address means. An SSH address gives the same answer as its HTTPS form, so
 * a repository is known by one name however it's reached. Null for a local folder.
 */
export function repoAddress(input: string): RepoAddress | null {
  const given = parseRemoteUrl(input)
  const parsed = given?.protocol === 'ssh' ? parseRemoteUrl(toHttpsUrl(input) ?? '') : given
  if (!given || !parsed || parsed.protocol === 'file') return null
  // Over SSH the user is the server's own (`git@`), not an account.
  const user = given.protocol === 'ssh' ? undefined : given.user
  return { host: parsed.host, path: repoPath(parsed.path), ...(user ? { user } : {}) }
}

const AZURE_HTTPS_PATH = /^([^/]+)\/([^/]+)\/_git\/([^/]+)$/
const AZURE_SSH_PATH = /^v3\/([^/]+)\/([^/]+)\/([^/]+)$/

/** https://host/owner/repo.git → git@host:owner/repo.git (Azure DevOps has its own SSH form). */
export function toSshUrl(input: string): string | null {
  const parsed = parseRemoteUrl(input)
  if (!parsed || (parsed.protocol !== 'https' && parsed.protocol !== 'http')) return null
  const host = hostName(parsed.host)
  if (host === 'dev.azure.com') {
    const azure = AZURE_HTTPS_PATH.exec(parsed.path)
    return azure ? `git@ssh.dev.azure.com:v3/${azure[1]}/${azure[2]}/${azure[3]}` : null
  }
  return `git@${host}:${parsed.path}`
}

/** git@host:owner/repo.git → https://host/owner/repo.git (and back from Azure DevOps' SSH form). */
export function toHttpsUrl(input: string): string | null {
  const parsed = parseRemoteUrl(input)
  if (!parsed || parsed.protocol !== 'ssh') return null
  const host = hostName(parsed.host)
  if (host === 'ssh.dev.azure.com') {
    const azure = AZURE_SSH_PATH.exec(parsed.path)
    return azure ? `https://dev.azure.com/${azure[1]}/${azure[2]}/_git/${azure[3]}` : null
  }
  return `https://${host}/${parsed.path}`
}

const KNOWN_SERVICES: [RegExp, string][] = [
  [/^github\.com$/, 'GitHub'],
  [/^gitlab\.com$/, 'GitLab'],
  [/^bitbucket\.org$/, 'Bitbucket'],
  [/^(ssh\.)?dev\.azure\.com$|\.visualstudio\.com$/, 'Azure DevOps'],
  [/^codeberg\.org$/, 'Codeberg']
]

/** Friendly name for a remote's host: a known service, else the host itself. */
export function serviceName(input: string): string {
  const parsed = parseRemoteUrl(input)
  if (!parsed) return 'Unknown'
  if (parsed.protocol === 'file') return 'Local folder'
  const host = hostName(parsed.host)
  return KNOWN_SERVICES.find(([pattern]) => pattern.test(host))?.[1] ?? host
}
