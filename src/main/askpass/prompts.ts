import { parseRemoteUrl, repoPath, type RepoAddress } from '../../shared/remoteUrl'

/** One of git's HTTPS sign-in prompts, and the repository it's for. */
export interface CredentialPrompt extends RepoAddress {
  kind: 'username' | 'password'
}

/**
 * Recognise git's HTTPS prompts: `Username for 'https://host': ` and `Password for 'https://user@host': `.
 * For servers with a connected account git is told to name the repository as well
 * (`https://host/owner/repo.git`), which is how one of several accounts on a server is chosen.
 */
export function parseCredentialPrompt(prompt: string): CredentialPrompt | null {
  const match = /^(Username|Password) for '([^']+)'/.exec(prompt.trim())
  if (!match) return null
  const parsed = parseRemoteUrl(match[2] ?? '')
  if (!parsed || (parsed.protocol !== 'https' && parsed.protocol !== 'http')) return null
  return {
    kind: match[1] === 'Username' ? 'username' : 'password',
    host: parsed.host,
    path: repoPath(parsed.path),
    ...(parsed.user ? { user: parsed.user } : {})
  }
}
