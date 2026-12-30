import { describe, expect, it } from 'vitest'
import { parseCredentialPrompt } from './prompts'

describe('parseCredentialPrompt', () => {
  it('recognises git HTTPS username and password prompts', () => {
    expect(parseCredentialPrompt("Username for 'https://github.com': ")).toEqual({ kind: 'username', host: 'github.com', path: '' })
    expect(parseCredentialPrompt("Password for 'https://priya@git.example.com:8443': ")).toEqual({
      kind: 'password',
      host: 'git.example.com:8443',
      path: '',
      user: 'priya'
    })
  })

  it('reads the repository a prompt is for, which git names for servers with an account', () => {
    expect(parseCredentialPrompt("Username for 'https://github.com/Acme/Web.git': ")).toEqual({
      kind: 'username',
      host: 'github.com',
      path: 'acme/web'
    })
    // Git LFS signs in to an address inside the repository.
    expect(parseCredentialPrompt("Password for 'https://priya@github.com/acme/web.git/info/lfs': ")).toEqual({
      kind: 'password',
      host: 'github.com',
      path: 'acme/web',
      user: 'priya'
    })
    expect(parseCredentialPrompt("Username for 'https://dev.azure.com/contoso/My%20Project/_git/api': ")?.path).toBe('contoso/my project/_git/api')
  })

  it('ignores SSH and other prompts', () => {
    expect(parseCredentialPrompt("Enter passphrase for key '/home/me/.ssh/id_ed25519': ")).toBeNull()
    expect(parseCredentialPrompt('Are you sure you want to continue connecting (yes/no/[fingerprint])?')).toBeNull()
  })
})
