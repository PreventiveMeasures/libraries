import { isRepo } from './args.js'

// `user:token@` is skipped, never returned, and held to RFC 3986's characters: a `#`, `?` or `\` before the `@`
// ends the authority early (`https://evil.example#@github.com/a/b` goes to evil.example). URL parsing has to
// agree the host is github.com.
const gitUrlRegex = /^(?i:(?:git\+)?(?:https?|git|ssh)):\/\/(?:[\w.~%!$&'()*+,;=:-]*@)?(?i:github\.com)(?::\d{1,5})?\/(?<repo>[\w-]+\/[\w.-]+?)(?:\.git)?\/?$/u
const scpRegex = /^(?i:git\+ssh:\/\/)?git@(?i:github\.com):(?<repo>[\w-]+\/[\w.-]+?)(?:\.git)?$/u

// In a loop, as a regex would backtrack over a long run of `.git` in a crafted URL.
export function withoutDotGit(repo) {
  while (repo?.endsWith('.git')) repo = repo.slice(0, -4)
  return repo
}

export function githubRepoOfUrl(url) {
  if (typeof url !== 'string') return undefined
  const onGitHub = URL.parse(url.replace(/^git\+/iu, ''))?.hostname.toLowerCase() === 'github.com'
  const repo = withoutDotGit(scpRegex.exec(url)?.groups.repo ?? (onGitHub ? gitUrlRegex.exec(url)?.groups.repo : undefined))
  return isRepo(repo) ? repo : undefined
}

// Rails' gems and many crates link a page in the repo's tree, and a pod's
// :http source a tag's archive or a release's asset.
const REPO_PAGE = /^(?<repo>(?i:https?:\/\/github\.com)\/[\w-]+\/[\w.-]+)\/(?:tree|blob|archive|releases\/download)\//u
export const githubRepoOfLink = (url) => githubRepoOfUrl(url) ?? githubRepoOfUrl(REPO_PAGE.exec(typeof url === 'string' ? url : '')?.groups.repo)
