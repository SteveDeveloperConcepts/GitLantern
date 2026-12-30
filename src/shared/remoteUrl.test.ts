import { describe, expect, it } from 'vitest'
import { credentialOrigin, parseRemoteUrl, repoAddress, repoNameFromUrl, repoPath, serviceName, toHttpsUrl, toSshUrl } from './remoteUrl'

describe('parseRemoteUrl', () => {
  it('reads HTTPS, SSH, scp-style and local addresses', () => {
    expect(parseRemoteUrl('https://github.com/acme/web.git')).toEqual({ protocol: 'https', host: 'github.com', path: 'acme/web.git' })
    expect(parseRemoteUrl('https://org@dev.azure.com/org/proj/_git/repo')).toEqual({
      protocol: 'https',
      host: 'dev.azure.com',
      path: 'org/proj/_git/repo',
      user: 'org'
    })
    expect(parseRemoteUrl('git@gitlab.com:acme/web.git')).toEqual({ protocol: 'ssh', host: 'gitlab.com', path: 'acme/web.git', user: 'git' })
    expect(parseRemoteUrl('ssh://git@git.example.com:2222/team/app.git')).toEqual({
      protocol: 'ssh',
      host: 'git.example.com:2222',
      path: 'team/app.git',
      user: 'git'
    })
    expect(parseRemoteUrl('C:\\repos\\app')?.protocol).toBe('file')
    expect(parseRemoteUrl('/srv/git/app.git')?.protocol).toBe('file')
  })

  it('rejects option-like and empty input', () => {
    expect(parseRemoteUrl('--upload-pack=evil')).toBeNull()
    expect(parseRemoteUrl('   ')).toBeNull()
  })
})

describe('conversions', () => {
  it('switches between HTTPS and SSH', () => {
    expect(toSshUrl('https://github.com/acme/web.git')).toBe('git@github.com:acme/web.git')
    expect(toHttpsUrl('git@github.com:acme/web.git')).toBe('https://github.com/acme/web.git')
    expect(toSshUrl('https://org@dev.azure.com/org/proj/_git/repo')).toBe('git@ssh.dev.azure.com:v3/org/proj/repo')
    expect(toHttpsUrl('git@ssh.dev.azure.com:v3/org/proj/repo')).toBe('https://dev.azure.com/org/proj/_git/repo')
    expect(toSshUrl('git@github.com:acme/web.git')).toBeNull()
  })

  it('derives folder names, credential origins and service names', () => {
    expect(repoNameFromUrl('https://github.com/acme/web.git')).toBe('web')
    expect(repoNameFromUrl('git@gitlab.com:acme/api')).toBe('api')
    expect(repoNameFromUrl('C:\\repos\\app\\')).toBe('app')
    expect(credentialOrigin('https://user@git.example.com:8443/a/b.git')).toBe('https://git.example.com:8443')
    expect(credentialOrigin('git@github.com:a/b.git')).toBeNull()
    expect(serviceName('git@ssh.dev.azure.com:v3/o/p/r')).toBe('Azure DevOps')
    expect(serviceName('https://git.example.com/a.git')).toBe('git.example.com')
  })

  it('names one repository the same way however it’s addressed', () => {
    const web = { host: 'github.com', path: 'acme/web' }
    expect(repoAddress('https://github.com/Acme/Web.git')).toEqual(web)
    expect(repoAddress('https://github.com/acme/web')).toEqual(web)
    expect(repoAddress('git@github.com:acme/web.git')).toEqual(web)
    expect(repoAddress('ssh://git@github.com:22/acme/web.git')).toEqual(web)
    // What Git LFS signs in to, and an address that names its user.
    expect(repoAddress('https://github.com/acme/web.git/info/lfs')).toEqual(web)
    expect(repoAddress('https://Priya@github.com/acme/web.git')).toEqual({ ...web, user: 'Priya' })
    expect(repoAddress('https://git.example.com:8443/team/sub/api.git')).toEqual({ host: 'git.example.com:8443', path: 'team/sub/api' })
    expect(repoAddress('git@ssh.dev.azure.com:v3/org/proj/repo')).toEqual({ host: 'dev.azure.com', path: 'org/proj/_git/repo' })
    expect(repoAddress('https://github.com')).toEqual({ host: 'github.com', path: '' })
    expect(repoAddress('C:\\repos\\app')).toBeNull()
    // git writes a space in its prompt as %20; a remote may have either.
    expect(repoPath('org/My%20Project/_git/repo')).toBe(repoPath('org/My Project/_git/repo'))
  })
})
